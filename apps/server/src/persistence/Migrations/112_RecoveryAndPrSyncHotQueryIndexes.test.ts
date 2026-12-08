import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

layer("112_RecoveryAndPrSyncHotQueryIndexes", (it) => {
  it.effect("creates indexes and serves recovery and pull-request queries via those indexes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 111 });
      yield* runMigrations({ toMigrationInclusive: 112 });

      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name
        FROM sqlite_master
        WHERE type = 'index'
          AND name IN (
            'orchestration_v2_projection_messages_delegated_followup_idx',
            'orchestration_v2_projection_runs_delegated_completion_idx',
            'orchestration_v2_projection_context_transfers_source_type_target_idx',
            'orchestration_v2_projection_threads_pull_requests_idx'
          )
        ORDER BY name ASC
      `;

      assert.deepStrictEqual(
        indexes.map((row) => row.name),
        [
          "orchestration_v2_projection_context_transfers_source_type_target_idx",
          "orchestration_v2_projection_messages_delegated_followup_idx",
          "orchestration_v2_projection_runs_delegated_completion_idx",
          "orchestration_v2_projection_threads_pull_requests_idx",
        ],
      );

      // Malformed JSON rows must still be insertable without failing partial index maintenance.
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id,
          project_id,
          title,
          default_provider,
          runtime_mode,
          interaction_mode,
          created_at,
          updated_at,
          deleted_at,
          payload_json
        ) VALUES (
          'thread-corrupt',
          'project-1',
          'Corrupt thread',
          'codex',
          'full-access',
          'default',
          '2026-11-29T00:00:00.000Z',
          '2026-11-29T00:00:00.000Z',
          NULL,
          '{not-json'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id,
          thread_id,
          ordinal,
          provider,
          status,
          requested_at,
          payload_json
        ) VALUES (
          'run-corrupt',
          'thread-corrupt',
          1,
          'codex',
          'completed',
          '2026-11-29T00:00:00.000Z',
          '{not-json'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          'msg-corrupt',
          'thread-corrupt',
          'run-corrupt',
          'assistant',
          0,
          '2026-11-29T00:00:00.000Z',
          '2026-11-29T00:00:00.000Z',
          '{not-json'
        )
      `;

      const subagentPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT child.thread_id
        FROM orchestration_v2_projection_threads AS child
        WHERE CASE WHEN json_valid(child.payload_json) THEN
          json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
          AND json_extract(child.payload_json, '$.lineage.parentThreadId') IS NOT NULL
          AND json_extract(child.payload_json, '$.forkedFrom.type') = 'node'
          AND (NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_context_transfers
            WHERE source_thread_id = child.thread_id
              AND target_thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
              AND type = 'subagent_result'
          ) OR EXISTS (
            SELECT 1 FROM orchestration_v2_projection_messages AS message
            JOIN orchestration_v2_projection_runs AS run ON run.run_id = message.run_id
            WHERE message.thread_id = child.thread_id
              AND CASE WHEN json_valid(message.payload_json)
                THEN json_type(message.payload_json, '$.delegatedFollowup') = 'object'
                ELSE 0 END
              AND run.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
          ))
          ELSE 0 END
      `;
      assert.isTrue(
        subagentPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_messages_delegated_followup_idx"),
        ),
        `Expected subagent-results query to use messages delegated_followup partial index, got: ${subagentPlan.map((row) => row.detail).join(" | ")}`,
      );
      assert.isTrue(
        subagentPlan.some((row) =>
          row.detail.includes(
            "orchestration_v2_projection_context_transfers_source_type_target_idx",
          ),
        ),
        `Expected subagent-results query to use context_transfers covering index, got: ${subagentPlan.map((row) => row.detail).join(" | ")}`,
      );

      const delegatedCompletionsPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT thread_id
        FROM orchestration_v2_projection_runs
        WHERE CASE WHEN json_valid(payload_json)
          THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
            OR json_array_length(payload_json, '$.delegatedCompletion.pendingFollowups') > 0
          ELSE 0 END
      `;
      assert.isTrue(
        delegatedCompletionsPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_runs_delegated_completion_idx"),
        ),
        `Expected delegated-completions query to use runs delegated_completion partial index, got: ${delegatedCompletionsPlan.map((row) => row.detail).join(" | ")}`,
      );

      const prThreadsPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT payload_json
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND CASE WHEN json_valid(payload_json)
            THEN json_extract(payload_json, '$.archivedAt') IS NULL
              AND json_array_length(payload_json, '$.pullRequests') > 0
            ELSE 0 END
        ORDER BY updated_at ASC, thread_id ASC
      `;
      assert.isTrue(
        prThreadsPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_threads_pull_requests_idx"),
        ),
        `Expected getThreadsWithPullRequests query to use pull_requests partial index, got: ${prThreadsPlan.map((row) => row.detail).join(" | ")}`,
      );
      assert.isFalse(
        prThreadsPlan.some((row) => row.detail.includes("USE TEMP B-TREE FOR ORDER BY")),
        `Expected getThreadsWithPullRequests query to avoid temp B-tree sort, got: ${prThreadsPlan.map((row) => row.detail).join(" | ")}`,
      );
    }),
  );
});
