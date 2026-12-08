import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(SqlitePersistenceMemory);

layer("123_PaidAccountSpendAndRoutingMoveIndexes", (it) => {
  it.effect(
    "uses provider-instance and thread-model indexes for paid spend and routing move queries",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;

        const billedSincePlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT COALESCE(t.completed_at, t.started_at) AS at,
            json_extract(r.payload_json,'$.modelSelection.instanceId') AS instance_id
          FROM orchestration_v2_projection_provider_turns t
          JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = t.run_attempt_id
          JOIN orchestration_v2_projection_runs r ON r.run_id = a.run_id
          WHERE COALESCE(t.completed_at, t.started_at) >= '2026-11-01T00:00:00.000Z'
            AND a.provider_instance_id IN ('openai-api', 'anthropic-api')
            AND json_extract(r.payload_json,'$.modelSelection.instanceId') IN ('openai-api', 'anthropic-api')
        `;
        assert.ok(
          billedSincePlan.some((row) =>
            row.detail.includes("orchestration_v2_projection_run_attempts_provider_instance_idx"),
          ),
          `Expected AutoPilotEndpoints.billedSince to use run_attempts_provider_instance_idx, got: ${billedSincePlan.map((r) => r.detail).join(" | ")}`,
        );

        const threadsMovedPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          WITH picked AS (
            SELECT d.command_id, d.decided_at, d.thread_id,
              json_extract(d.decision_json,'$.fromModel') AS from_model,
              json_extract(d.decision_json,'$.toModel') AS to_model,
              json_extract(d.decision_json,'$.toModel') AS target_model
            FROM workbench_routing_decisions d
            WHERE d.changed=1 AND d.overridden=0
              AND json_extract(d.decision_json,'$.applied')=1
              AND json_extract(d.decision_json,'$.fromModel')<>json_extract(d.decision_json,'$.toModel')
          ),
          usage AS (
            SELECT p.command_id,
              sum(COALESCE(json_extract(t.payload_json,'$.turnTokenUsage.inputTokens'),
                json_extract(t.payload_json,'$.tokenUsage.inputTokens'))) AS input_tokens
            FROM picked p
            JOIN orchestration_v2_projection_runs r ON r.thread_id=p.thread_id
              AND json_extract(r.payload_json,'$.modelSelection.model')=p.target_model
            JOIN orchestration_v2_projection_run_attempts a ON a.run_id=r.run_id
            JOIN orchestration_v2_projection_provider_turns t ON t.run_attempt_id=a.attempt_id
            GROUP BY p.command_id
          )
          SELECT p.decided_at, p.from_model, p.to_model, u.input_tokens
          FROM picked p
          LEFT JOIN usage u ON u.command_id=p.command_id
          ORDER BY p.decided_at
        `;
        assert.ok(
          threadsMovedPlan.some((row) =>
            row.detail.includes("orchestration_v2_projection_runs_thread_model_idx"),
          ),
          `Expected RoutingDecisionStore.threadsMoved to use runs_thread_model_idx, got: ${threadsMovedPlan.map((r) => r.detail).join(" | ")}`,
        );
        assert.ok(
          threadsMovedPlan.some((row) =>
            row.detail.includes("orchestration_v2_projection_run_attempts_run_attempt_idx"),
          ),
          `Expected RoutingDecisionStore.threadsMoved to use run_attempts_run_attempt_idx, got: ${threadsMovedPlan.map((r) => r.detail).join(" | ")}`,
        );
        assert.isFalse(
          threadsMovedPlan.some((row) => row.detail.includes("USE TEMP B-TREE FOR ORDER BY")),
          `Expected RoutingDecisionStore.threadsMoved to avoid temp B-tree ORDER BY, got: ${threadsMovedPlan.map((r) => r.detail).join(" | ")}`,
        );
      }),
  );
});
