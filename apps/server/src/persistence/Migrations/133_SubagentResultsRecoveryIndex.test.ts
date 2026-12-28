import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";
import { runMigrations } from "../Migrations.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const layer = it.layer(SqlitePersistenceMemory);

const makeSubagentPayload = (parentThreadId: string, forkedType = "node") =>
  encodeJson({
    lineage: {
      parentThreadId,
      relationshipToParent: "subagent",
      rootThreadId: parentThreadId,
    },
    forkedFrom: { type: forkedType, nodeId: "node:1" },
  });

const makeNormalPayload = () =>
  encodeJson({
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: null,
    },
    forkedFrom: null,
  });

layer("133_SubagentResultsRecoveryIndex", (it) => {
  it.effect(
    "backfills pending subagent results on migration and maintains them via triggers across all four projection tables",
    () =>
      Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: 132 });
        const sql = yield* SqlClient.SqlClient;
        const ts = "2026-12-01T00:00:00.000Z";

        const insertThread = (
          threadId: string,
          payloadJson: string,
          opts?: { readonly archivedAt?: string | null; readonly deletedAt?: string | null },
        ) => sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            payload_json, created_at, updated_at, archived_at, deleted_at
          ) VALUES (
            ${threadId}, 'proj:1', ${threadId}, 'codex', 'full-access', 'default',
            ${payloadJson}, ${ts}, ${ts}, ${opts?.archivedAt ?? null}, ${opts?.deletedAt ?? null}
          )
        `;

        const insertRun = (runId: string, threadId: string, ordinal: number, status: string) => sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, status, requested_at, payload_json, provider_instance_id
          ) VALUES (
            ${runId}, ${threadId}, ${ordinal}, 'codex', ${status}, ${ts}, '{}', 'codex'
          )
        `;

        const insertTransfer = (
          transferId: string,
          sourceThreadId: string,
          targetThreadId: string,
          type: string,
          payloadJson: string,
        ) => sql`
          INSERT INTO orchestration_v2_projection_context_transfers (
            context_transfer_id, source_thread_id, target_thread_id, type, status, payload_json, updated_at
          ) VALUES (
            ${transferId}, ${sourceThreadId}, ${targetThreadId}, ${type}, 'pending', ${payloadJson}, ${ts}
          )
        `;

        const insertMessage = (
          messageId: string,
          threadId: string,
          runId: string | null,
          payloadJson: string,
          opts?: { readonly role?: string; readonly streaming?: number },
        ) => sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, role, streaming, payload_json, created_at, updated_at
          ) VALUES (
            ${messageId}, ${threadId}, ${runId}, ${opts?.role ?? "user"}, ${opts?.streaming ?? 0}, ${payloadJson}, ${ts}, ${ts}
          )
        `;

        // Seed pre-migration rows covering every branch and malformed JSON.
        yield* insertThread("t:parent", makeNormalPayload());
        yield* insertThread("t:pending-initial", makeSubagentPayload("t:parent"));
        yield* insertRun("r:pending-initial:1", "t:pending-initial", 1, "completed");

        yield* insertThread("t:pending-archived", makeSubagentPayload("t:parent"), {
          archivedAt: ts,
        });
        yield* insertRun("r:pending-archived:1", "t:pending-archived", 1, "failed");

        yield* insertThread("t:pending-deleted", makeSubagentPayload("t:parent"), {
          deletedAt: ts,
        });
        yield* insertRun("r:pending-deleted:1", "t:pending-deleted", 1, "completed");

        yield* insertThread("t:running", makeSubagentPayload("t:parent"));
        yield* insertRun("r:running:1", "t:running", 1, "completed");
        yield* insertRun("r:running:2", "t:running", 2, "running");

        yield* insertThread("t:settled", makeSubagentPayload("t:parent"));
        yield* insertRun("r:settled:1", "t:settled", 1, "completed");
        yield* insertTransfer(
          "x:settled:1",
          "t:settled",
          "t:parent",
          "subagent_result",
          encodeJson({ sourcePoint: { threadId: "t:settled", runId: "r:settled:1" } }),
        );

        yield* insertThread("t:pending-followup", makeSubagentPayload("t:parent"));
        yield* insertRun("r:followup:1", "t:pending-followup", 1, "completed");
        yield* insertRun("r:followup:2", "t:pending-followup", 2, "completed");
        yield* insertTransfer(
          "x:followup:1",
          "t:pending-followup",
          "t:parent",
          "subagent_result",
          encodeJson({
            sourcePoint: { threadId: "t:pending-followup", runId: "r:followup:1" },
          }),
        );
        yield* insertMessage(
          "m:followup:2",
          "t:pending-followup",
          "r:followup:2",
          encodeJson({ delegatedFollowup: { senderThreadId: "t:parent" } }),
        );

        yield* insertThread("t:settled-followup", makeSubagentPayload("t:parent"));
        yield* insertRun("r:sfollowup:1", "t:settled-followup", 1, "completed");
        yield* insertRun("r:sfollowup:2", "t:settled-followup", 2, "completed");
        yield* insertTransfer(
          "x:sfollowup:1",
          "t:settled-followup",
          "t:parent",
          "subagent_result",
          encodeJson({
            sourcePoint: { threadId: "t:settled-followup", runId: "r:sfollowup:1" },
          }),
        );
        yield* insertTransfer(
          "x:sfollowup:2",
          "t:settled-followup",
          "t:parent",
          "subagent_result",
          encodeJson({
            sourcePoint: { threadId: "t:settled-followup", runId: "r:sfollowup:2" },
          }),
        );
        yield* insertMessage(
          "m:sfollowup:2",
          "t:settled-followup",
          "r:sfollowup:2",
          encodeJson({ delegatedFollowup: { senderThreadId: "t:parent" } }),
        );

        yield* insertThread("t:non-node-fork", makeSubagentPayload("t:parent", "branch"));
        yield* insertRun("r:non-node:1", "t:non-node-fork", 1, "completed");

        yield* insertThread("t:corrupt-thread", "{not-json", { deletedAt: ts });
        yield* insertRun("r:corrupt:1", "t:corrupt-thread", 1, "completed");
        yield* insertMessage("m:corrupt:1", "t:settled", "r:settled:1", "{not-json", {
          role: "system",
          streaming: 1,
        });
        yield* insertTransfer(
          "x:corrupt:1",
          "t:settled",
          "t:parent",
          "subagent_result",
          "{not-json",
        );

        yield* runMigrations();

        const pendingIds = () =>
          sql<{ readonly thread_id: string }>`
            SELECT thread_id
            FROM orchestration_v2_projection_pending_subagent_results
            ORDER BY thread_id ASC
          `.pipe(Effect.map((rows) => rows.map((row) => row.thread_id)));

        assert.deepStrictEqual(yield* pendingIds(), [
          "t:pending-archived",
          "t:pending-followup",
          "t:pending-initial",
        ]);

        // Malformed JSON inserts after migration must never fail triggers.
        yield* insertThread("t:corrupt-after", "{still-not-json", { deletedAt: ts });
        yield* insertMessage("m:corrupt-after", "t:settled", "r:settled:1", "{still-not-json", {
          role: "system",
          streaming: 1,
        });
        yield* insertTransfer(
          "x:corrupt-after",
          "t:settled",
          "t:parent",
          "subagent_result",
          "{still-not-json",
        );
        assert.deepStrictEqual(yield* pendingIds(), [
          "t:pending-archived",
          "t:pending-followup",
          "t:pending-initial",
        ]);

        // Soft-deleting removes from pending; restoring adds back.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET deleted_at = ${ts}
          WHERE thread_id = 't:pending-initial'
        `;
        assert.notInclude(yield* pendingIds(), "t:pending-initial");

        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET deleted_at = NULL
          WHERE thread_id = 't:pending-initial'
        `;
        assert.include(yield* pendingIds(), "t:pending-initial");

        // Unrelated metadata update preserves entry.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET title = 'Renamed', updated_at = '2026-12-02T00:00:00.000Z'
          WHERE thread_id = 't:pending-initial'
        `;
        assert.include(yield* pendingIds(), "t:pending-initial");

        // INSERT OR REPLACE must clear prior pending state even when recursive_triggers is off.
        yield* sql`
          INSERT OR REPLACE INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            payload_json, created_at, updated_at, archived_at, deleted_at
          ) VALUES (
            't:pending-archived', 'proj:1', 'Replaced', 'codex', 'full-access', 'default',
            ${makeNormalPayload()}, ${ts}, ${ts}, NULL, NULL
          )
        `;
        assert.notInclude(yield* pendingIds(), "t:pending-archived");

        // Completing a running run makes the subagent pending; starting a new running run removes it;
        // deleting that newer running run restores pending eligibility.
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET status = 'completed'
          WHERE run_id = 'r:running:2'
        `;
        assert.include(yield* pendingIds(), "t:running");

        yield* insertRun("r:running:3", "t:running", 3, "running");
        assert.notInclude(yield* pendingIds(), "t:running");

        yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'r:running:3'`;
        assert.include(yield* pendingIds(), "t:running");

        // Inserting the initial subagent_result transfer settles the thread; deleting it restores pending.
        yield* insertTransfer(
          "x:running:1",
          "t:running",
          "t:parent",
          "subagent_result",
          encodeJson({ sourcePoint: { threadId: "t:running", runId: "r:running:2" } }),
        );
        assert.notInclude(yield* pendingIds(), "t:running");

        yield* sql`
          DELETE FROM orchestration_v2_projection_context_transfers
          WHERE context_transfer_id = 'x:running:1'
        `;
        assert.include(yield* pendingIds(), "t:running");

        // Inserting a delegatedFollowup message on a completed run of an otherwise settled subagent
        // makes it pending; inserting the matching sourcePoint.runId transfer settles it again.
        yield* insertRun("r:settled:2", "t:settled", 2, "completed");
        assert.notInclude(yield* pendingIds(), "t:settled");

        yield* insertMessage(
          "m:settled:followup",
          "t:settled",
          "r:settled:2",
          encodeJson({ delegatedFollowup: { senderThreadId: "t:parent" } }),
        );
        assert.include(yield* pendingIds(), "t:settled");

        // Updating a followup message to remove delegatedFollowup clears pending; restoring re-adds it.
        yield* sql`
          UPDATE orchestration_v2_projection_messages
          SET payload_json = '{}'
          WHERE message_id = 'm:settled:followup'
        `;
        assert.notInclude(yield* pendingIds(), "t:settled");

        yield* sql`
          UPDATE orchestration_v2_projection_messages
          SET payload_json = ${encodeJson({ delegatedFollowup: { senderThreadId: "t:parent" } })}
          WHERE message_id = 'm:settled:followup'
        `;
        assert.include(yield* pendingIds(), "t:settled");

        yield* insertTransfer(
          "x:settled:2",
          "t:settled",
          "t:parent",
          "subagent_result",
          encodeJson({ sourcePoint: { threadId: "t:settled", runId: "r:settled:2" } }),
        );
        assert.notInclude(yield* pendingIds(), "t:settled");

        // Updating transfer sourcePoint.runId away from the followup run re-opens pending recovery.
        yield* sql`
          UPDATE orchestration_v2_projection_context_transfers
          SET payload_json = ${encodeJson({ sourcePoint: { threadId: "t:settled", runId: "r:other" } })}
          WHERE context_transfer_id = 'x:settled:2'
        `;
        assert.include(yield* pendingIds(), "t:settled");

        // Deleting the followup message clears pending again.
        yield* sql`
          DELETE FROM orchestration_v2_projection_messages
          WHERE message_id = 'm:settled:followup'
        `;
        assert.notInclude(yield* pendingIds(), "t:settled");

        // Verify query plan uses indexed lookups without scanning orchestration_v2_projection_threads.
        const assertIndexedPlan = Effect.gen(function* () {
          const plan = yield* sql<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT t.thread_id
            FROM orchestration_v2_projection_pending_subagent_results AS pending
            CROSS JOIN orchestration_v2_projection_threads AS t
              ON t.thread_id = pending.thread_id
            WHERE t.deleted_at IS NULL
            ORDER BY t.updated_at ASC, t.thread_id ASC
          `;
          const details = plan.map((row) => row.detail).join("\n");
          assert.match(
            details,
            /SCAN pending/,
            `Expected pending lookup table to drive join, got:\n${details}`,
          );
          assert.match(
            details,
            /SEARCH t USING INDEX sqlite_autoindex_orchestration_v2_projection_threads_1 \(thread_id=\?\)/,
            `Expected indexed primary-key seek on threads, got:\n${details}`,
          );
          assert.ok(
            !/\bSCAN (?:child|t|orchestration_v2_projection_threads)\b/.test(details),
            `Unexpected full-table scan in query plan:\n${details}`,
          );
        });

        yield* assertIndexedPlan;
        yield* sql`ANALYZE`;
        yield* assertIndexedPlan;

        // Unfiltered DELETE (matching ProjectionMaintenance.rebuild) clears the lookup table.
        yield* sql`DELETE FROM orchestration_v2_projection_context_transfers`;
        yield* sql`DELETE FROM orchestration_v2_projection_messages`;
        yield* sql`DELETE FROM orchestration_v2_projection_runs`;
        yield* sql`DELETE FROM orchestration_v2_projection_threads`;
        assert.deepStrictEqual(yield* pendingIds(), []);
      }),
  );
});
