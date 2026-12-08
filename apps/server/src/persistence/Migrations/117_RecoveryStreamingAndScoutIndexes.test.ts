import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(SqlitePersistenceMemory);

layer("117_RecoveryStreamingAndScoutIndexes", (it) => {
  it.effect(
    "creates streaming-message, provider-turn recovery, and scout last_opened_at indexes and verifies Wave 10 query plans",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 117 });

        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name
          FROM sqlite_master
          WHERE type = 'index'
            AND name IN (
              'orchestration_v2_projection_messages_streaming_idx',
              'orchestration_v2_projection_provider_turns_recovery_idx',
              'director_scout_findings_last_opened_idx'
            )
          ORDER BY name ASC
        `;

        assert.deepStrictEqual(
          indexes.map((row) => row.name),
          [
            "director_scout_findings_last_opened_idx",
            "orchestration_v2_projection_messages_streaming_idx",
            "orchestration_v2_projection_provider_turns_recovery_idx",
          ],
        );

        // 1. getRecoveryContext streaming messages uses streaming partial index without temp sort
        const streamingPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT message.payload_json FROM orchestration_v2_projection_messages AS message
          WHERE message.thread_id = 'thread-1' AND message.streaming = 1
            AND message.run_id IN (
              SELECT run_id FROM orchestration_v2_projection_runs
              WHERE thread_id = 'thread-1'
                AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
            )
          ORDER BY message.created_at ASC, message.message_id ASC
        `;
        const streamingDetails = streamingPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          streamingDetails.includes("orchestration_v2_projection_messages_streaming_idx"),
          `Expected streaming recovery query to use messages_streaming_idx, got: ${streamingDetails}`,
        );
        assert.isFalse(
          streamingDetails.includes("USE TEMP B-TREE FOR ORDER BY"),
          `Expected streaming recovery query to avoid temp B-tree sort, got: ${streamingDetails}`,
        );

        // 2. getRecoveryContext provider_turns uses provider_turns_recovery_idx (including 'pending')
        const providerTurnsPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT provider_turn.payload_json
          FROM orchestration_v2_projection_provider_turns AS provider_turn
          WHERE provider_turn.thread_id = 'thread-1'
            AND provider_turn.status IN ('pending', 'starting', 'running', 'waiting')
            AND provider_turn.run_attempt_id IN (
              SELECT attempt_id FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = 'thread-1'
                AND run_id IN (
                  SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE thread_id = 'thread-1'
                    AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                )
            )
          ORDER BY provider_turn.provider_thread_id ASC, provider_turn.ordinal ASC
        `;
        const providerTurnsDetails = providerTurnsPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          providerTurnsDetails.includes("orchestration_v2_projection_provider_turns_recovery_idx"),
          `Expected provider_turns recovery query to use provider_turns_recovery_idx, got: ${providerTurnsDetails}`,
        );

        // 3. director_scout_findings daily digest uses covering last_opened_at index
        const scoutPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT source, COUNT(*) AS opened
          FROM director_scout_findings
          WHERE last_opened_at >= '2026-11-29T00:00:00Z'
          GROUP BY source
        `;
        const scoutDetails = scoutPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          scoutDetails.includes("COVERING INDEX director_scout_findings_last_opened_idx"),
          `Expected scout digest query to use covering last_opened_idx, got: ${scoutDetails}`,
        );

        // 4. getRecoveryContext turn_items uses active_status_idx via ORDER BY +item.ordinal
        const recoveryTurnItemsPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT item.payload_json FROM orchestration_v2_projection_turn_items AS item
          WHERE item.thread_id = 'thread-1'
            AND item.status IN ('pending', 'running', 'waiting')
            AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
          ORDER BY +item.ordinal ASC, item.turn_item_id ASC
        `;
        const recoveryTurnItemsDetails = recoveryTurnItemsPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          recoveryTurnItemsDetails.includes(
            "orchestration_v2_projection_turn_items_active_status_idx",
          ),
          `Expected recovery turn_items to use active_status_idx, got: ${recoveryTurnItemsDetails}`,
        );

        // 5. getRecoveryContext nodes stays on nodes_active_idx even with M116's thread_started_idx
        const recoveryNodesPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT node.payload_json FROM orchestration_v2_projection_nodes AS node
          WHERE node.thread_id = 'thread-1'
            AND node.status IN ('pending', 'starting', 'running', 'waiting')
          ORDER BY COALESCE(+node.started_at, ''), node.node_id ASC
        `;
        const recoveryNodesDetails = recoveryNodesPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          recoveryNodesDetails.includes("orchestration_v2_projection_nodes_active_idx"),
          `Expected recovery nodes to use nodes_active_idx, got: ${recoveryNodesDetails}`,
        );

        // 6. getRecoveryContext provider_threads avoids scanning all thread nodes
        const recoveryPtPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT provider_thread.payload_json
          FROM orchestration_v2_projection_provider_threads AS provider_thread
          WHERE provider_thread.provider_thread_id IN (
              SELECT active_pt.provider_thread_id
              FROM orchestration_v2_projection_provider_threads AS active_pt
              WHERE active_pt.status = 'active'
                OR CASE WHEN json_valid(active_pt.payload_json)
                  THEN json_array_length(active_pt.payload_json, '$.pendingBackgroundTasks') > 0
                  ELSE 0 END
              UNION
              SELECT run.provider_thread_id
              FROM orchestration_v2_projection_runs AS run
              WHERE run.thread_id = 'thread-1'
                AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                AND run.provider_thread_id IS NOT NULL
              UNION
              SELECT item.provider_thread_id
              FROM orchestration_v2_projection_turn_items AS item
              WHERE item.thread_id = 'thread-1'
                AND item.status IN ('pending', 'running', 'waiting')
                AND item.provider_thread_id IS NOT NULL
            )
            AND (
              provider_thread.thread_id = 'thread-1'
              OR (
                provider_thread.owner_node_id IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_nodes AS owner
                  WHERE owner.node_id = provider_thread.owner_node_id
                    AND owner.thread_id = 'thread-1'
                )
              )
              OR EXISTS (
                SELECT 1 FROM orchestration_v2_projection_subagents AS subagent
                WHERE subagent.provider_thread_id = provider_thread.provider_thread_id
                  AND subagent.thread_id = 'thread-1'
              )
            )
          ORDER BY COALESCE(provider_thread.first_run_ordinal, 0), provider_thread.provider_thread_id ASC
        `;
        const recoveryPtDetails = recoveryPtPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          recoveryPtDetails.includes(
            "orchestration_v2_projection_provider_threads_pending_recovery_idx",
          ),
          `Expected recovery provider_threads to use pending_recovery_idx, got: ${recoveryPtDetails}`,
        );
        assert.isFalse(
          recoveryPtDetails.includes("orchestration_v2_projection_nodes_thread_run_idx"),
          `Expected recovery provider_threads not to scan all thread nodes, got: ${recoveryPtDetails}`,
        );

        // 7. readPresentationTriggers seeks runs by PK and human messages by run_id
        const triggersPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT message.payload_json, run.run_id FROM orchestration_v2_projection_runs AS run
          JOIN orchestration_v2_projection_messages AS message
            ON message.message_id = COALESCE((
              SELECT human.message_id FROM orchestration_v2_projection_messages AS human
              WHERE +human.thread_id = run.thread_id AND human.run_id = run.run_id AND human.role = 'user'
                AND json_extract(human.payload_json, '$.createdBy') = 'user'
              ORDER BY +human.created_at DESC, human.message_id DESC LIMIT 1
            ), json_extract(run.payload_json, '$.userMessageId')) AND message.thread_id = run.thread_id
          WHERE +run.thread_id = 'thread-1'
            AND run.run_id IN (SELECT value FROM json_each('["run-1","run-2"]'))
        `;
        const triggersDetails = triggersPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          triggersDetails.includes("sqlite_autoindex_orchestration_v2_projection_runs_1"),
          `Expected readPresentationTriggers to seek runs by PK, got: ${triggersDetails}`,
        );
        assert.isTrue(
          triggersDetails.includes("orchestration_v2_projection_messages_run_idx"),
          `Expected readPresentationTriggers subquery to seek human messages by run_id, got: ${triggersDetails}`,
        );

        // 8. readReplyLabels assistant query seeks by run_id instead of scanning thread messages
        const replyPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT run_id, message_id, created_at, json_extract(payload_json, '$.text') AS text
          FROM orchestration_v2_projection_messages
          WHERE +thread_id = 'thread-1' AND role = 'assistant'
            AND run_id IN (SELECT value FROM json_each('["run-1","run-2"]'))
        `;
        const replyDetails = replyPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          replyDetails.includes("orchestration_v2_projection_messages_run_idx"),
          `Expected readReplyLabels to seek assistant messages by run_id, got: ${replyDetails}`,
        );
      }),
  );
});
