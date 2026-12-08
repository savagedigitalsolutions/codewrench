import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

layer("111_SteadyStateHotQueryIndexes", (it) => {
  it.effect("creates steady-state indexes and planner uses them for hot queries", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 110 });
      yield* runMigrations({ toMigrationInclusive: 111 });

      const turnItemIndexes = yield* sql<{ readonly name: string }>`
        PRAGMA index_list(orchestration_v2_projection_turn_items)
      `;
      assert.ok(
        turnItemIndexes.some(
          (index) =>
            index.name === "orchestration_v2_projection_turn_items_thread_type_ordinal_idx",
        ),
      );
      assert.ok(
        turnItemIndexes.some(
          (index) => index.name === "orchestration_v2_projection_turn_items_thread_run_error_idx",
        ),
      );

      const providerTurnIndexes = yield* sql<{ readonly name: string }>`
        PRAGMA index_list(orchestration_v2_projection_provider_turns)
      `;
      assert.ok(
        providerTurnIndexes.some(
          (index) =>
            index.name === "orchestration_v2_projection_provider_turns_attempt_node_ordinal_idx",
        ),
      );

      const messageIndexes = yield* sql<{ readonly name: string }>`
        PRAGMA index_list(orchestration_v2_projection_messages)
      `;
      assert.ok(
        messageIndexes.some(
          (index) => index.name === "orchestration_v2_projection_messages_latest_assistant_run_idx",
        ),
      );

      const singleTypeTurnItemPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = 'thread-1'
          AND type NOT IN ('command_execution', 'reasoning', 'dynamic_tool', 'checkpoint')
          AND type = 'error'
        ORDER BY ordinal ASC, turn_item_id ASC
      `;
      assert.ok(
        singleTypeTurnItemPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_turn_items_thread_type_ordinal_idx"),
        ),
        `Expected single-type turn_items query to use thread_type_ordinal_idx, got: ${singleTypeTurnItemPlan.map((r) => r.detail).join(" | ")}`,
      );
      assert.isFalse(
        singleTypeTurnItemPlan.some((row) => row.detail.includes("USE TEMP B-TREE")),
        `Expected single-type turn_items query to avoid temp B-tree, got: ${singleTypeTurnItemPlan.map((r) => r.detail).join(" | ")}`,
      );

      const multiTypeTurnItemPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = 'thread-1'
          AND type NOT IN ('command_execution', 'reasoning', 'dynamic_tool', 'checkpoint')
          AND type IN (SELECT value FROM json_each('["approval_request","user_input_request"]'))
        ORDER BY +ordinal ASC, turn_item_id ASC
      `;
      assert.ok(
        multiTypeTurnItemPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_turn_items_thread_type_ordinal_idx"),
        ),
        `Expected multi-type turn_items query to use thread_type_ordinal_idx, got: ${multiTypeTurnItemPlan.map((r) => r.detail).join(" | ")}`,
      );

      const errorLookupPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT item.payload_json
        FROM orchestration_v2_projection_turn_items item
        WHERE item.thread_id = 'thread-1'
          AND item.run_id = 'run-1'
          AND item.type = 'error'
          AND item.status = 'failed'
          AND item.node_id IS 'node-1'
        ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
        LIMIT 1
      `;
      assert.ok(
        errorLookupPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_turn_items_thread_run_error_idx"),
        ),
        `Expected error lookup to use thread_run_error_idx, got: ${errorLookupPlan.map((r) => r.detail).join(" | ")}`,
      );
      assert.isFalse(
        errorLookupPlan.some((row) => row.detail.includes("USE TEMP B-TREE")),
        `Expected error lookup to avoid temp B-tree, got: ${errorLookupPlan.map((r) => r.detail).join(" | ")}`,
      );

      const answeringModelPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT json_extract(turn.payload_json, '$.answeringModel')
        FROM orchestration_v2_projection_run_attempts attempt
        CROSS JOIN orchestration_v2_projection_provider_turns turn
          ON turn.run_attempt_id = attempt.attempt_id
        WHERE attempt.run_id = 'run-1'
          AND turn.thread_id = 'thread-1'
          AND turn.node_id = attempt.root_node_id
          AND json_extract(turn.payload_json, '$.answeringModel') IS NOT NULL
        ORDER BY attempt.attempt_ordinal DESC, turn.ordinal DESC
        LIMIT 1
      `;
      assert.ok(
        answeringModelPlan.some((row) =>
          row.detail.includes(
            "orchestration_v2_projection_provider_turns_attempt_node_ordinal_idx",
          ),
        ),
        `Expected answeringModel lookup to use attempt_node_ordinal_idx, got: ${answeringModelPlan.map((r) => r.detail).join(" | ")}`,
      );
      assert.isFalse(
        answeringModelPlan.some((row) => row.detail.includes("USE TEMP B-TREE")),
        `Expected answeringModel lookup to avoid temp B-tree, got: ${answeringModelPlan.map((r) => r.detail).join(" | ")}`,
      );

      const latestAssistantPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT message.message_id
        FROM orchestration_v2_projection_messages message
        WHERE message.run_id = 'run-1'
          AND message.thread_id = 'thread-1'
          AND message.role = 'assistant'
          AND message.streaming = 0
          AND trim(json_extract(message.payload_json, '$.text')) <> ''
        ORDER BY message.updated_at DESC, message.message_id DESC
        LIMIT 1
      `;
      assert.ok(
        latestAssistantPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_messages_latest_assistant_run_idx"),
        ),
        `Expected latest assistant message lookup to use latest_assistant_run_idx, got: ${latestAssistantPlan.map((r) => r.detail).join(" | ")}`,
      );
      assert.isFalse(
        latestAssistantPlan.some((row) => row.detail.includes("USE TEMP B-TREE")),
        `Expected latest assistant message lookup to avoid temp B-tree, got: ${latestAssistantPlan.map((r) => r.detail).join(" | ")}`,
      );

      const stuckStartingPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT r.thread_id, r.run_id
        FROM orchestration_v2_projection_runs r
        WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND r.status = 'starting'
          AND r.requested_at < '2026-11-29T00:00:00.000Z'
      `;
      assert.ok(
        stuckStartingPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_runs_recovery_idx"),
        ),
        `Expected stuck-starting sweep to use runs_recovery_idx, got: ${stuckStartingPlan.map((r) => r.detail).join(" | ")}`,
      );

      const queuedRunsPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT thread_id
        FROM orchestration_v2_projection_runs
        WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND status = 'queued'
      `;
      assert.ok(
        queuedRunsPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_runs_recovery_idx"),
        ),
        `Expected queued-runs recovery query to use runs_recovery_idx, got: ${queuedRunsPlan.map((r) => r.detail).join(" | ")}`,
      );

      const busyAutoUpdatePlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT provider_instance_id AS instance_id
        FROM orchestration_v2_projection_runs
        WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND status IN ('starting', 'running')
      `;
      assert.ok(
        busyAutoUpdatePlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_runs_recovery_idx"),
        ),
        `Expected providerAutoUpdate busy query to use runs_recovery_idx, got: ${busyAutoUpdatePlan.map((r) => r.detail).join(" | ")}`,
      );
    }),
  );
});
