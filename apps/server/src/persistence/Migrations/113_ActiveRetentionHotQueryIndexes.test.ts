import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(SqlitePersistenceMemory);

layer("113_ActiveRetentionHotQueryIndexes", (it) => {
  it.effect(
    "creates active/cohort indexes and serves hot projection queries via indexed seeks",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 113 });

        const indexes = yield* sql<{ readonly name: string }>`
        SELECT name
        FROM sqlite_master
        WHERE type = 'index'
          AND name IN (
            'orchestration_v2_projection_provider_turns_active_idx',
            'orchestration_v2_projection_provider_turns_node_idx',
            'orchestration_v2_projection_run_attempts_active_idx',
            'orchestration_v2_projection_subagents_active_idx',
            'orchestration_v2_projection_subagents_thread_run_idx'
          )
        ORDER BY name ASC
      `;

        assert.deepStrictEqual(
          indexes.map((row) => row.name),
          [
            "orchestration_v2_projection_provider_turns_active_idx",
            "orchestration_v2_projection_provider_turns_node_idx",
            "orchestration_v2_projection_run_attempts_active_idx",
            "orchestration_v2_projection_subagents_active_idx",
            "orchestration_v2_projection_subagents_thread_run_idx",
          ],
        );

        // 1. turn_anchors & messageOrdinals use Migration 111's filtered turn_items partial index
        const turnAnchorsPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT ordinal, payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = 'thread-1'
          AND type NOT IN ('command_execution', 'reasoning', 'dynamic_tool', 'checkpoint')
          AND type = 'user_message'
        ORDER BY ordinal DESC
        LIMIT 10
      `;
        assert.isTrue(
          turnAnchorsPlan.some((row) =>
            row.detail.includes("orchestration_v2_projection_turn_items_thread_type_ordinal_idx"),
          ),
          `Expected turn_anchors query to use filtered partial index, got: ${turnAnchorsPlan.map((row) => row.detail).join(" | ")}`,
        );

        const messageOrdinalsPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT json_extract(payload_json, '$.messageId') AS message_id, MIN(ordinal) AS ordinal
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = 'thread-1'
          AND type NOT IN ('command_execution', 'reasoning', 'dynamic_tool', 'checkpoint')
          AND type IN ('user_message', 'assistant_message')
        GROUP BY json_extract(payload_json, '$.messageId')
      `;
        assert.isTrue(
          messageOrdinalsPlan.some((row) =>
            row.detail.includes("orchestration_v2_projection_turn_items_thread_type_ordinal_idx"),
          ),
          `Expected messageOrdinals query to use filtered partial index, got: ${messageOrdinalsPlan.map((row) => row.detail).join(" | ")}`,
        );

        // 2. Windowed nodes with +thread_id uses primary key instead of thread_run_idx
        const nodesPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT payload_json
        FROM orchestration_v2_projection_nodes
        WHERE +thread_id = 'thread-1'
          AND node_id IN (SELECT value FROM json_each('["n1","n2"]'))
        ORDER BY COALESCE(started_at, ''), node_id ASC
      `;
        assert.isTrue(
          nodesPlan.some((row) =>
            row.detail.includes("sqlite_autoindex_orchestration_v2_projection_nodes_1"),
          ),
          `Expected windowed nodes query to seek by PK node_id, got: ${nodesPlan.map((row) => row.detail).join(" | ")}`,
        );

        // 3. WITH RECURSIVE retained(node_id) uses active partial indexes for attempts, subagents, provider_turns
        const retainedPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        WITH RECURSIVE retained(node_id) AS (
          SELECT value FROM json_each('["n1"]')
          UNION
          SELECT node_id FROM orchestration_v2_projection_nodes
          WHERE thread_id = 'thread-1' AND status IN ('pending','starting','running','waiting')
          UNION
          SELECT root_node_id FROM orchestration_v2_projection_run_attempts
          WHERE thread_id = 'thread-1' AND status IN ('pending','starting','running','waiting')
          UNION
          SELECT root_node_id FROM orchestration_v2_projection_run_attempts
          WHERE thread_id = 'thread-1' AND run_id IN (SELECT value FROM json_each('["r1"]'))
          UNION
          SELECT parent_node_id FROM orchestration_v2_projection_subagents
          WHERE thread_id = 'thread-1' AND status IN ('pending','starting','running','waiting')
          UNION
          SELECT node_id FROM orchestration_v2_projection_provider_turns
          WHERE thread_id = 'thread-1' AND status IN ('starting','running','waiting')
          UNION
          SELECT parent.parent_node_id FROM orchestration_v2_projection_nodes AS parent
          INNER JOIN retained ON parent.node_id = retained.node_id
          WHERE parent.thread_id = 'thread-1' AND parent.parent_node_id IS NOT NULL
        )
        SELECT node_id FROM retained WHERE node_id IS NOT NULL
      `;
        const retainedDetails = retainedPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          retainedDetails.includes("orchestration_v2_projection_run_attempts_active_idx"),
          `Expected retained CTE to use run_attempts_active_idx, got: ${retainedDetails}`,
        );
        assert.isTrue(
          retainedDetails.includes("orchestration_v2_projection_subagents_active_idx"),
          `Expected retained CTE to use subagents_active_idx, got: ${retainedDetails}`,
        );
        assert.isTrue(
          retainedDetails.includes("orchestration_v2_projection_provider_turns_active_idx"),
          `Expected retained CTE to use provider_turns_active_idx, got: ${retainedDetails}`,
        );

        // 4. Windowed provider_turns & subagents UNION arms use node_id and (thread_id, run_id) indexes
        const providerTurnsPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT payload_json FROM (
          SELECT provider_turn_id, provider_thread_id, ordinal, payload_json
          FROM orchestration_v2_projection_provider_turns
          WHERE thread_id = 'thread-1' AND status IN ('starting','running','waiting')
          UNION
          SELECT provider_turn_id, provider_thread_id, ordinal, payload_json
          FROM orchestration_v2_projection_provider_turns
          WHERE +thread_id = 'thread-1' AND provider_turn_id IN (SELECT value FROM json_each('["pt1"]'))
          UNION
          SELECT provider_turn_id, provider_thread_id, ordinal, payload_json
          FROM orchestration_v2_projection_provider_turns
          WHERE +thread_id = 'thread-1' AND node_id IN (SELECT value FROM json_each('["n1"]'))
        )
        ORDER BY provider_thread_id ASC, ordinal ASC
      `;
        const ptDetails = providerTurnsPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          ptDetails.includes("orchestration_v2_projection_provider_turns_active_idx") &&
            ptDetails.includes("orchestration_v2_projection_provider_turns_node_idx"),
          `Expected windowed provider_turns UNION to use active & node indexes, got: ${ptDetails}`,
        );

        const subagentsPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT payload_json FROM (
          SELECT subagent_id, started_at, payload_json
          FROM orchestration_v2_projection_subagents
          WHERE thread_id = 'thread-1' AND status IN ('pending','starting','running','waiting')
          UNION
          SELECT subagent_id, started_at, payload_json
          FROM orchestration_v2_projection_subagents
          WHERE thread_id = 'thread-1' AND run_id IN (SELECT value FROM json_each('["r1"]'))
          UNION
          SELECT subagent_id, started_at, payload_json
          FROM orchestration_v2_projection_subagents
          WHERE +thread_id = 'thread-1' AND parent_node_id IN (SELECT value FROM json_each('["n1"]'))
        )
        ORDER BY COALESCE(started_at, ''), subagent_id ASC
      `;
        const subDetails = subagentsPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          subDetails.includes("orchestration_v2_projection_subagents_active_idx") &&
            subDetails.includes("orchestration_v2_projection_subagents_thread_run_idx"),
          `Expected windowed subagents UNION to use active & thread_run indexes, got: ${subDetails}`,
        );

        // 5. last_error correlated subquery drives from bindings (thread_id) via CROSS JOIN
        const lastErrorPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT json_extract(session.payload_json, '$.lastError')
        FROM orchestration_v2_projection_provider_session_bindings binding
        CROSS JOIN orchestration_v2_projection_provider_sessions session
          ON session.provider_session_id = binding.provider_session_id
        WHERE binding.thread_id = 'thread-1'
          AND session.provider_instance_id = 'claudeAgent'
        ORDER BY session.updated_at DESC, session.provider_session_id DESC
        LIMIT 1
      `;
        assert.isTrue(
          lastErrorPlan[0]?.detail.includes(
            "orchestration_v2_projection_provider_session_bindings_thread_idx",
          ) ?? false,
          `Expected last_error subquery to drive from bindings_thread_idx, got: ${lastErrorPlan.map((row) => row.detail).join(" | ")}`,
        );
      }),
  );
});
