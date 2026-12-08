import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

layer("114_ShellRecoveryAndSettlementHotQueryIndexes", (it) => {
  it.effect(
    "creates active turn-item, settlement, and covering run indexes and serves hot queries via indexed plans",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 113 });
        yield* runMigrations({ toMigrationInclusive: 114 });

        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name
          FROM sqlite_master
          WHERE type = 'index'
            AND name IN (
              'orchestration_v2_projection_turn_items_active_status_idx',
              'orchestration_v2_projection_threads_settlement_idx',
              'orchestration_v2_projection_runs_thread_ordinal_run_idx'
            )
          ORDER BY name ASC
        `;

        assert.deepStrictEqual(
          indexes.map((row) => row.name),
          [
            "orchestration_v2_projection_runs_thread_ordinal_run_idx",
            "orchestration_v2_projection_threads_settlement_idx",
            "orchestration_v2_projection_turn_items_active_status_idx",
          ],
        );

        // 1. turnItemRunIds with +ordinal seeks (thread_id, run_id) instead of scanning thread_ordinal_idx
        const turnItemRunIdsPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = 'thread-1'
            AND run_id IN (SELECT value FROM json_each('["run-1"]'))
          ORDER BY +ordinal ASC, turn_item_id ASC
        `;
        assert.isTrue(
          turnItemRunIdsPlan.some((row) =>
            row.detail.includes("orchestration_v2_projection_turn_items_thread_run_idx"),
          ),
          `Expected turnItemRunIds query to use thread_run_idx, got: ${turnItemRunIdsPlan.map((row) => row.detail).join(" | ")}`,
        );

        // 2. recovery provider_threads avoids full table scan and uses active_status_idx for turn_items
        const recoveryPtPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT provider_thread.payload_json
          FROM orchestration_v2_projection_provider_threads AS provider_thread
          WHERE provider_thread.provider_thread_id IN (
              SELECT thread_pt.provider_thread_id
              FROM orchestration_v2_projection_provider_threads AS thread_pt
              WHERE thread_pt.thread_id = 'thread-1'
              UNION
              SELECT owner_pt.provider_thread_id
              FROM orchestration_v2_projection_nodes AS owner
              CROSS JOIN orchestration_v2_projection_provider_threads AS owner_pt
                ON owner_pt.owner_node_id = owner.node_id
              WHERE owner.thread_id = 'thread-1'
              UNION
              SELECT subagent.provider_thread_id
              FROM orchestration_v2_projection_subagents AS subagent
              WHERE subagent.thread_id = 'thread-1'
                AND subagent.provider_thread_id IS NOT NULL
            )
            AND (
              provider_thread.status = 'active'
              OR provider_thread.provider_thread_id IN (
                SELECT item.provider_thread_id
                FROM orchestration_v2_projection_turn_items AS item
                WHERE item.thread_id = 'thread-1'
                  AND item.status IN ('pending', 'running', 'waiting')
              )
            )
          ORDER BY COALESCE(provider_thread.first_run_ordinal, 0), provider_thread.provider_thread_id ASC
        `;
        const recoveryPtDetails = recoveryPtPlan.map((row) => row.detail).join(" | ");
        assert.isFalse(
          recoveryPtDetails.includes("SCAN provider_thread"),
          `Expected recovery provider_threads to avoid full table scan, got: ${recoveryPtDetails}`,
        );
        assert.isTrue(
          recoveryPtDetails.includes("orchestration_v2_projection_turn_items_active_status_idx"),
          `Expected recovery provider_threads to use turn_items_active_status_idx, got: ${recoveryPtDetails}`,
        );

        // 3. recovery nodes subagent subquery uses active_status_idx
        const recoveryNodesSubagentPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT json_extract(item.payload_json, '$.subagentId')
          FROM orchestration_v2_projection_turn_items AS item
          WHERE item.thread_id = 'thread-1'
            AND item.type = 'subagent'
            AND item.status IN ('pending', 'running', 'waiting')
        `;
        assert.isTrue(
          recoveryNodesSubagentPlan.some((row) =>
            row.detail.includes("orchestration_v2_projection_turn_items_active_status_idx"),
          ),
          `Expected recovery subagent turn_items query to use active_status_idx, got: ${recoveryNodesSubagentPlan.map((row) => row.detail).join(" | ")}`,
        );

        // 4. getArchiveCandidates uses settlement partial index (no temp B-tree sort),
        //    covering runs index, and non-correlated scheduled_tasks NOT IN
        const archiveCandidatesPlan = yield* sql<{
          readonly parent: number;
          readonly detail: string;
        }>`
          EXPLAIN QUERY PLAN
          SELECT t.thread_id, t.payload_json, r.run_id AS latest_run_id
          FROM orchestration_v2_projection_threads t
          LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = (
            SELECT latest.run_id FROM orchestration_v2_projection_runs latest
            WHERE latest.thread_id = t.thread_id
            ORDER BY latest.ordinal DESC, latest.run_id DESC
            LIMIT 1
          )
          WHERE t.deleted_at IS NULL
            AND json_extract(t.payload_json, '$.archivedAt') IS NULL
            AND json_extract(t.payload_json, '$.pinnedAt') IS NULL
            AND json_extract(t.payload_json, '$.settledOverride') = 'settled'
            AND t.thread_id NOT IN (
              SELECT task.thread_id
              FROM scheduled_tasks task
              WHERE task.enabled = 1
                AND task.thread_id IS NOT NULL
              UNION
              SELECT task.run_thread_id
              FROM scheduled_tasks task
              WHERE task.enabled = 1
                AND task.run_thread_id IS NOT NULL
            )
          ORDER BY t.updated_at ASC, t.thread_id ASC
        `;
        const archiveDetails = archiveCandidatesPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          archiveDetails.includes("orchestration_v2_projection_threads_settlement_idx"),
          `Expected archive candidates to scan threads_settlement_idx, got: ${archiveDetails}`,
        );
        const topLevelArchiveDetails = archiveCandidatesPlan
          .filter((row) => row.parent === 0)
          .map((row) => row.detail)
          .join(" | ");
        assert.isFalse(
          topLevelArchiveDetails.includes("USE TEMP B-TREE FOR ORDER BY"),
          `Expected archive candidates outer ORDER BY to avoid temp B-tree sort, got: ${topLevelArchiveDetails}`,
        );
        assert.isTrue(
          archiveDetails.includes(
            "COVERING INDEX orchestration_v2_projection_runs_thread_ordinal_run_idx",
          ),
          `Expected latest run lookup to use covering runs index, got: ${archiveDetails}`,
        );
      }),
  );
});
