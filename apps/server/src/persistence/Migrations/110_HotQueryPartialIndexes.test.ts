import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

layer("110_HotQueryPartialIndexes", (it) => {
  it.effect("creates partial indexes and planner uses them for hot queries", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 109 });
      yield* runMigrations({ toMigrationInclusive: 110 });

      const messageIndexes = yield* sql<{ readonly name: string }>`
        PRAGMA index_list(orchestration_v2_projection_messages)
      `;
      assert.ok(
        messageIndexes.some(
          (index) => index.name === "orchestration_v2_projection_messages_scheduled_task_idx",
        ),
      );

      const nodeIndexes = yield* sql<{ readonly name: string }>`
        PRAGMA index_list(orchestration_v2_projection_nodes)
      `;
      assert.ok(
        nodeIndexes.some((index) => index.name === "orchestration_v2_projection_nodes_active_idx"),
      );

      const scheduledTaskPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT m.message_id
        FROM orchestration_v2_projection_messages m
        WHERE m.role = 'user'
          AND json_extract(m.payload_json, '$.scheduledTaskId') = 'task-1'
        ORDER BY m.created_at DESC, m.message_id DESC
        LIMIT 50
      `;
      assert.ok(
        scheduledTaskPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_messages_scheduled_task_idx"),
        ),
        `Expected scheduledTask query to use scheduled_task_idx, got: ${scheduledTaskPlan.map((r) => r.detail).join(" | ")}`,
      );

      const activeNodesPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT node.payload_json
        FROM orchestration_v2_projection_nodes AS node
        WHERE node.thread_id = 'thread-1'
          AND node.status IN ('pending', 'starting', 'running', 'waiting')
      `;
      assert.ok(
        activeNodesPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_nodes_active_idx"),
        ),
        `Expected active nodes query to use nodes_active_idx, got: ${activeNodesPlan.map((r) => r.detail).join(" | ")}`,
      );

      const subagentRootTurnPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT subagents.child_thread_id
        FROM orchestration_v2_projection_subagents AS subagents
        WHERE subagents.child_thread_id IN (
          SELECT node.thread_id FROM orchestration_v2_projection_nodes AS node
          WHERE node.status IN ('pending', 'starting', 'running', 'waiting')
            AND node.status <> 'starting'
            AND node.run_id IS NULL
            AND node.kind = 'root_turn'
        )
      `;
      assert.ok(
        subagentRootTurnPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_nodes_active_idx"),
        ),
        `Expected subagent root_turn query to use nodes_active_idx, got: ${subagentRootTurnPlan.map((r) => r.detail).join(" | ")}`,
      );

      const recoveryRunsPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT item.run_id FROM orchestration_v2_projection_turn_items AS item
        WHERE item.thread_id = 'thread-1'
          AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
          AND item.status IN ('pending', 'running', 'waiting')
          AND +item.run_id IS NOT NULL
      `;
      assert.ok(
        recoveryRunsPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_turn_items_recovery_idx"),
        ),
        `Expected +item.run_id IS NOT NULL to preserve turn_items_recovery_idx, got: ${recoveryRunsPlan.map((r) => r.detail).join(" | ")}`,
      );

      const turnItemsFilterPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = 'thread-1'
          AND type IN ('command_execution', 'dynamic_tool', 'subagent')
          AND status IN ('pending', 'running', 'waiting')
          AND type IN (SELECT value FROM json_each('["subagent"]'))
          AND status IN (SELECT value FROM json_each('["pending","running","waiting"]'))
      `;
      assert.ok(
        turnItemsFilterPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_turn_items_recovery_idx"),
        ),
        `Expected recovery turnItems filter to use turn_items_recovery_idx, got: ${turnItemsFilterPlan.map((r) => r.detail).join(" | ")}`,
      );

      const ownerNodePlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT payload_json
        FROM orchestration_v2_projection_provider_threads
        WHERE thread_id = 'thread-1'
           OR provider_thread_id IN (
             SELECT pt.provider_thread_id
             FROM orchestration_v2_projection_provider_threads AS pt
             CROSS JOIN orchestration_v2_projection_nodes AS n
               ON n.node_id = pt.owner_node_id
             WHERE pt.owner_node_id > ''
               AND n.thread_id = 'thread-1'
           )
      `;
      assert.ok(
        ownerNodePlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_provider_threads_owner_idx"),
        ),
        `Expected owner_node_id lookup to use provider_threads_owner_idx, got: ${ownerNodePlan.map((r) => r.detail).join(" | ")}`,
      );
    }),
  );
});
