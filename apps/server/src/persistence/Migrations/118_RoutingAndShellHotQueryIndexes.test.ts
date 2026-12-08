import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(SqlitePersistenceMemory);

layer("118_RoutingAndShellHotQueryIndexes", (it) => {
  it.effect(
    "creates routing hot-query indexes, updates provenance view with unary +, and verifies Wave 11 query plans",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 118 });

        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name
          FROM sqlite_master
          WHERE type = 'index'
            AND name IN (
              'workbench_routing_decisions_summary_idx',
              'workbench_routing_decisions_changed_applied_idx',
              'orchestration_v2_projection_run_attempts_completed_at_idx'
            )
          ORDER BY name ASC
        `;

        assert.deepStrictEqual(
          indexes.map((row) => row.name),
          [
            "orchestration_v2_projection_run_attempts_completed_at_idx",
            "workbench_routing_decisions_changed_applied_idx",
            "workbench_routing_decisions_summary_idx",
          ],
        );

        // 1. scorecard totals uses covering summary index (no table reads over decision_json)
        const scorecardPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT count(*) AS total, sum(changed) AS changed, sum(overridden) AS overridden,
            sum(json_extract(decision_json,'$.split') IS NOT NULL) AS split
          FROM workbench_routing_decisions
        `;
        const scorecardDetails = scorecardPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          scorecardDetails.includes("COVERING INDEX workbench_routing_decisions_summary_idx"),
          `Expected scorecard totals to use covering summary index, got: ${scorecardDetails}`,
        );

        // 2. threadsMoved seeks via changed_applied_idx
        const threadsMovedPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT d.decided_at
          FROM workbench_routing_decisions d
          WHERE d.changed = 1
            AND d.overridden = 0
            AND json_extract(d.decision_json, '$.applied') = 1
            AND json_extract(d.decision_json, '$.fromModel') <> json_extract(d.decision_json, '$.toModel')
          GROUP BY d.command_id
          ORDER BY d.decided_at
        `;
        const threadsMovedDetails = threadsMovedPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          threadsMovedDetails.includes("workbench_routing_decisions_changed_applied_idx"),
          `Expected threadsMoved to use changed_applied_idx, got: ${threadsMovedDetails}`,
        );

        // 3. daily query seeks completedAt index, uses 4-column workbench_routing_attempt_event without temp B-tree,
        //    and seeks error turn items by root node_id instead of scanning all subagent items in the run
        const dailyPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          WITH completed AS MATERIALIZED (
            SELECT a.attempt_id, a.run_id, a.thread_id, a.root_node_id, a.provider_turn_id,
              a.provider_instance_id, a.status
            FROM orchestration_v2_projection_run_attempts a
            WHERE json_extract(a.payload_json,'$.completedAt') >= '2026-11-29T00:00:00.000Z'
              AND json_extract(a.payload_json,'$.completedAt') <= '2026-11-30T00:00:00.000Z'
              AND EXISTS (
                SELECT 1 FROM workbench_routing_decisions d
                WHERE d.thread_id=a.thread_id AND json_extract(d.decision_json,'$.applied')=1
              )
          ),
          prov AS (
            SELECT completed.attempt_id,
              json_extract(e.payload_json,'$.userMessageId') AS message_id,
              json_extract(e.payload_json,'$.modelSelection.instanceId') AS instance_id,
              json_extract(e.payload_json,'$.modelSelection.model') AS model
            FROM completed
            JOIN orchestration_events e ON e.sequence=(
              SELECT initial.sequence FROM orchestration_events initial
              WHERE initial.stream_id=completed.thread_id
                AND initial.event_type IN ('run.created','run.updated')
                AND json_extract(initial.payload_json,'$.id')=+completed.run_id
                AND json_extract(initial.payload_json,'$.activeAttemptId')=+completed.attempt_id
              ORDER BY initial.sequence LIMIT 1)
          )
          SELECT a.status, e.kind AS evidence,
            json_extract(i.payload_json,'$.failure.class') AS failure_class,
            json_extract(i.payload_json,'$.failure.code') AS failure_code
          FROM completed a
          JOIN orchestration_v2_projection_runs r ON r.run_id=a.run_id
          JOIN prov p ON p.attempt_id=a.attempt_id
          LEFT JOIN workbench_routing_outcome_evidence e ON e.attempt_id=a.attempt_id
          LEFT JOIN orchestration_v2_projection_turn_items i ON i.turn_item_id=(
            SELECT ti.turn_item_id FROM orchestration_v2_projection_turn_items ti
            WHERE ti.thread_id=a.thread_id AND ti.type='error'
              AND +ti.run_id=a.run_id AND ti.node_id=a.root_node_id
              AND (ti.provider_turn_id=a.provider_turn_id OR a.provider_turn_id IS NULL)
            ORDER BY ti.updated_at DESC,ti.turn_item_id DESC LIMIT 1)
          WHERE p.instance_id=a.provider_instance_id
            AND EXISTS (SELECT 1 FROM workbench_routing_decisions d
              WHERE d.thread_id=r.thread_id AND json_extract(d.decision_json,'$.applied')=1
                AND json_extract(d.decision_json,'$.messageId')=p.message_id
                AND json_extract(d.decision_json,'$.toInstanceId')=p.instance_id
                AND json_extract(d.decision_json,'$.toModel')=p.model)
        `;
        const dailyDetails = dailyPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          dailyDetails.includes("orchestration_v2_projection_run_attempts_completed_at_idx"),
          `Expected daily to use completed_at_idx, got: ${dailyDetails}`,
        );
        assert.isTrue(
          dailyDetails.includes(
            "workbench_routing_attempt_event (stream_id=? AND <expr>=? AND <expr>=?)",
          ),
          `Expected daily prov to use 3 equality columns of workbench_routing_attempt_event, got: ${dailyDetails}`,
        );
        assert.isTrue(
          dailyDetails.includes(
            "orchestration_v2_projection_turn_items_node_ordinal_idx (node_id=?)",
          ),
          `Expected daily error lookup to seek by root node_id, got: ${dailyDetails}`,
        );

        // 4. workbench_routing_attempt_provenance view itself now uses all 3 equality columns
        const viewPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT * FROM workbench_routing_attempt_provenance WHERE attempt_id = 'att-1'
        `;
        const viewDetails = viewPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          viewDetails.includes(
            "workbench_routing_attempt_event (stream_id=? AND <expr>=? AND <expr>=?)",
          ),
          `Expected workbench_routing_attempt_provenance view to use full attempt_event seek, got: ${viewDetails}`,
        );
        assert.isFalse(
          viewDetails.includes("USE TEMP B-TREE FOR ORDER BY"),
          `Expected workbench_routing_attempt_provenance view to avoid temp B-tree sort, got: ${viewDetails}`,
        );

        // 5. selectShellThreadRows active scan uses M116's active_idx with no temp sort,
        //    and rolled_back CROSS JOIN drives from M116's rolled_back_idx instead of scanning turn_items
        const shellActivePlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT
            t.thread_id,
            (
              SELECT COUNT(*)
              FROM orchestration_v2_projection_runs r
              CROSS JOIN orchestration_v2_projection_turn_items i
                ON i.thread_id = r.thread_id AND i.run_id = r.run_id
              WHERE r.thread_id = t.thread_id
                AND r.status = 'rolled_back'
            ) AS rolled_back_items
          FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NULL
            AND json_extract(t.payload_json, '$.archivedAt') IS NULL
          ORDER BY t.updated_at ASC, t.thread_id ASC
        `;
        const shellActiveDetails = shellActivePlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          shellActiveDetails.includes("orchestration_v2_projection_threads_active_idx"),
          `Expected active shell query to use active_idx, got: ${shellActiveDetails}`,
        );
        assert.isFalse(
          shellActiveDetails.includes("USE TEMP B-TREE FOR ORDER BY"),
          `Expected active shell query to avoid temp B-tree sort, got: ${shellActiveDetails}`,
        );
        assert.isTrue(
          shellActiveDetails.includes(
            "orchestration_v2_projection_runs_rolled_back_idx (thread_id=?)",
          ),
          `Expected rolled_back count to drive from runs_rolled_back_idx, got: ${shellActiveDetails}`,
        );

        // 6. Project-scoped shell / thread-id query seeks by project_id
        const projectThreadsPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT thread_id
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND project_id = 'project-1'
          ORDER BY updated_at ASC, thread_id ASC
        `;
        const projectThreadsDetails = projectThreadsPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          projectThreadsDetails.includes(
            "orchestration_v2_projection_threads_project_updated_idx (project_id=?)",
          ),
          `Expected project thread query to seek project_updated_idx, got: ${projectThreadsDetails}`,
        );
      }),
  );
});
