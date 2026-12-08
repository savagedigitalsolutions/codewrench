import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(SqlitePersistenceMemory);

layer("116_ShellNodesAndRunawayHotQueryIndexes", (it) => {
  it.effect(
    "creates shell, active-thread, node-order, plan, and runaway-run indexes and serves hot queries via indexed plans",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 116 });

        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name
          FROM sqlite_master
          WHERE type = 'index'
            AND name IN (
              'orchestration_v2_projection_threads_active_idx',
              'orchestration_v2_projection_threads_search_active_idx',
              'orchestration_v2_projection_runs_active_thread_ordinal_idx',
              'orchestration_v2_projection_runs_rolled_back_idx',
              'orchestration_v2_projection_runs_thread_requested_idx',
              'orchestration_v2_projection_plans_active_proposed_idx',
              'orchestration_v2_projection_nodes_thread_started_idx'
            )
          ORDER BY name ASC
        `;

        assert.deepStrictEqual(
          indexes.map((row) => row.name),
          [
            "orchestration_v2_projection_nodes_thread_started_idx",
            "orchestration_v2_projection_plans_active_proposed_idx",
            "orchestration_v2_projection_runs_active_thread_ordinal_idx",
            "orchestration_v2_projection_runs_rolled_back_idx",
            "orchestration_v2_projection_runs_thread_requested_idx",
            "orchestration_v2_projection_threads_active_idx",
            "orchestration_v2_projection_threads_search_active_idx",
          ],
        );

        // 1. Active thread query (findUsageLimitRecoveryCandidates / selectShellThreadRows active)
        const activeThreadsPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT t.thread_id
          FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NULL
            AND json_extract(t.payload_json, '$.archivedAt') IS NULL
          ORDER BY t.updated_at ASC, t.thread_id ASC
        `;
        const activeThreadsDetails = activeThreadsPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          activeThreadsDetails.includes("orchestration_v2_projection_threads_active_idx"),
          `Expected active threads query to use threads_active_idx, got: ${activeThreadsDetails}`,
        );
        assert.isFalse(
          activeThreadsDetails.includes("USE TEMP B-TREE FOR ORDER BY"),
          `Expected active threads query to avoid temp B-tree sort, got: ${activeThreadsDetails}`,
        );

        // 2. ThreadSearch drives from active threads partial index instead of full message scan
        const threadSearchPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT threads.thread_id, messages.message_id
          FROM orchestration_v2_projection_threads AS threads
          INNER JOIN projection_projects AS projects
            ON projects.project_id = threads.project_id
          CROSS JOIN orchestration_v2_projection_messages AS messages
            ON messages.thread_id = threads.thread_id
          WHERE threads.deleted_at IS NULL
            AND threads.archived_at IS NULL
            AND projects.deleted_at IS NULL
            AND messages.streaming = 0
            AND messages.role IN ('user', 'assistant')
            AND json_extract(messages.payload_json, '$.text') LIKE '%hello%' ESCAPE '!'
        `;
        const threadSearchDetails = threadSearchPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          threadSearchDetails.includes("orchestration_v2_projection_threads_search_active_idx"),
          `Expected ThreadSearch to use threads_search_active_idx, got: ${threadSearchDetails}`,
        );
        assert.isFalse(
          threadSearchDetails.includes("SCAN messages"),
          `Expected ThreadSearch to avoid full messages scan, got: ${threadSearchDetails}`,
        );

        // 3. Activity run lookup uses tiny partial index without temp B-tree
        const activeRunPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT r.run_id
          FROM orchestration_v2_projection_runs r
          WHERE r.thread_id = 'thread-1'
            AND r.status IN ('preparing', 'starting', 'running', 'waiting')
          ORDER BY r.ordinal DESC, r.run_id DESC
          LIMIT 1
        `;
        const activeRunDetails = activeRunPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          activeRunDetails.includes(
            "COVERING INDEX orchestration_v2_projection_runs_active_thread_ordinal_idx",
          ),
          `Expected active run lookup to use active_thread_ordinal_idx, got: ${activeRunDetails}`,
        );
        assert.isFalse(
          activeRunDetails.includes("USE TEMP B-TREE FOR ORDER BY"),
          `Expected active run lookup to avoid temp B-tree sort, got: ${activeRunDetails}`,
        );

        // 4. Rolled-back run count uses partial covering index
        const rolledBackPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT r.run_id
          FROM orchestration_v2_projection_runs r
          WHERE r.thread_id = 'thread-1'
            AND r.status = 'rolled_back'
        `;
        const rolledBackDetails = rolledBackPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          rolledBackDetails.includes(
            "COVERING INDEX orchestration_v2_projection_runs_rolled_back_idx",
          ),
          `Expected rolled-back run query to use rolled_back_idx, got: ${rolledBackDetails}`,
        );

        // 5. AgentTasks.loadRunaways seeks (thread_id, requested_at)
        const runawayPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT run.thread_id, COUNT(*) AS runs
          FROM orchestration_v2_projection_runs AS run
          WHERE run.thread_id IN ('thread-1', 'thread-2')
            AND run.requested_at >= '2026-11-30T00:00:00Z'
          GROUP BY run.thread_id
        `;
        const runawayDetails = runawayPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          runawayDetails.includes("orchestration_v2_projection_runs_thread_requested_idx"),
          `Expected runaway runs query to use thread_requested_idx, got: ${runawayDetails}`,
        );

        // 6. Active proposed plan check uses covering partial index
        const planExistsPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT 1
          FROM orchestration_v2_projection_plans plan
          WHERE plan.thread_id = 'thread-1'
            AND plan.kind = 'proposed_plan'
            AND plan.status = 'active'
        `;
        const planExistsDetails = planExistsPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          planExistsDetails.includes(
            "COVERING INDEX orchestration_v2_projection_plans_active_proposed_idx",
          ),
          `Expected proposed plan check to use covering active_proposed_idx, got: ${planExistsDetails}`,
        );

        // 7. Full-thread node load avoids temp B-tree sort
        const nodesOrderPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT payload_json
          FROM orchestration_v2_projection_nodes
          WHERE thread_id = 'thread-1'
          ORDER BY COALESCE(started_at, ''), node_id ASC
        `;
        const nodesOrderDetails = nodesOrderPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          nodesOrderDetails.includes("orchestration_v2_projection_nodes_thread_started_idx"),
          `Expected nodes read to use thread_started_idx, got: ${nodesOrderDetails}`,
        );
        assert.isFalse(
          nodesOrderDetails.includes("USE TEMP B-TREE FOR ORDER BY"),
          `Expected nodes read to avoid temp B-tree sort, got: ${nodesOrderDetails}`,
        );
      }),
  );
});
