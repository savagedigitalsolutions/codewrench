import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(SqlitePersistenceMemory);

layer("119_LimitRecoveryAndSpendHotQueryIndexes", (it) => {
  it.effect(
    "uses partial and expression indexes for limit recovery and Auto-Pilot spend queries",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;

        const limitRecoveryPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT t.payload_json, r.run_id, r.completed_at, item.payload_json AS failure_payload_json
          FROM orchestration_v2_projection_threads t
          INNER JOIN orchestration_v2_projection_runs r ON r.run_id = (
            SELECT latest.run_id FROM orchestration_v2_projection_runs latest
            WHERE latest.thread_id = t.thread_id
              AND latest.status <> 'queued'
              AND NOT (
                latest.status = 'cancelled'
                AND json_extract(latest.payload_json, '$.startedAt') IS NULL
              )
            ORDER BY latest.ordinal DESC, latest.run_id DESC LIMIT 1
          ) AND r.status = 'failed'
          INNER JOIN orchestration_v2_projection_turn_items item ON item.turn_item_id = (
            SELECT error.turn_item_id FROM orchestration_v2_projection_turn_items error
            WHERE error.thread_id = t.thread_id AND error.run_id = r.run_id
              AND error.type = 'error' AND error.status = 'failed'
              AND error.node_id IS json_extract(r.payload_json, '$.rootNodeId')
            ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
            LIMIT 1
          )
          WHERE t.deleted_at IS NULL
            AND json_extract(t.payload_json, '$.archivedAt') IS NULL
            AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
            AND json_extract(item.payload_json, '$.failure.class') = 'usage_limit'
            AND json_extract(item.payload_json, '$.failure.resetAt') IS NOT NULL
          ORDER BY t.thread_id
        `;
        assert.ok(
          limitRecoveryPlan.some((row) =>
            row.detail.includes("orchestration_v2_projection_threads_limit_recovery_idx"),
          ),
          `Expected getLimitRecoveryCandidates to use threads_limit_recovery_idx, got: ${limitRecoveryPlan.map((r) => r.detail).join(" | ")}`,
        );
        assert.isFalse(
          limitRecoveryPlan.some((row) => row.detail.includes("USE TEMP B-TREE FOR ORDER BY")),
          `Expected getLimitRecoveryCandidates to avoid temp B-tree sort, got: ${limitRecoveryPlan.map((r) => r.detail).join(" | ")}`,
        );

        const spentSincePlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT json_extract(r.payload_json,'$.modelSelection.instanceId') AS instance_id,
            json_extract(r.payload_json,'$.modelSelection.model') AS model,
            json_extract(t.payload_json,'$.turnTokenUsage.inputTokens') AS input,
            json_extract(t.payload_json,'$.turnTokenUsage.cachedInputTokens') AS cached,
            json_extract(t.payload_json,'$.turnTokenUsage.outputTokens') AS output
          FROM orchestration_v2_projection_provider_turns t
          JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = t.run_attempt_id
          JOIN orchestration_v2_projection_runs r ON r.run_id = a.run_id
          LEFT JOIN orchestration_v2_projection_messages m
            ON m.message_id = json_extract(r.payload_json,'$.userMessageId')
          WHERE COALESCE(t.completed_at, t.started_at) >= '2026-11-30T00:00:00.000Z'
            AND json_extract(r.payload_json,'$.modelSelection.instanceId') IN ('openai-api', 'anthropic-api')
        `;
        assert.ok(
          spentSincePlan.some((row) =>
            row.detail.includes("orchestration_v2_projection_provider_turns_activity_at_idx"),
          ),
          `Expected AutoPilotEndpoints.spentSince to use provider_turns_activity_at_idx, got: ${spentSincePlan.map((r) => r.detail).join(" | ")}`,
        );

        const billedSincePlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT COALESCE(t.completed_at, t.started_at) AS at,
            json_extract(r.payload_json,'$.modelSelection.instanceId') AS instance_id
          FROM orchestration_v2_projection_provider_turns t
          JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = t.run_attempt_id
          JOIN orchestration_v2_projection_runs r ON r.run_id = a.run_id
          WHERE COALESCE(t.completed_at, t.started_at) >= '2026-11-01T00:00:00.000Z'
            AND json_extract(r.payload_json,'$.modelSelection.instanceId') IN ('openai-api')
        `;
        assert.ok(
          billedSincePlan.some((row) =>
            row.detail.includes("orchestration_v2_projection_provider_turns_activity_at_idx"),
          ),
          `Expected AutoPilotEndpoints.billedSince to use provider_turns_activity_at_idx, got: ${billedSincePlan.map((r) => r.detail).join(" | ")}`,
        );
      }),
  );
});
