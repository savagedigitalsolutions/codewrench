import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";
import { runMigrations } from "../Migrations.ts";

it.layer(SqlitePersistenceMemory)("Migration 122_ProviderTurnsCompletedUsageIndex", (it) => {
  it.effect(
    "indexes completed provider turns with token usage so ThreadCosts range-scans instead of full-scanning",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;

        const plan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT
            turn.thread_id AS thread_id,
            thread.project_id AS project_id,
            thread.title AS title,
            COALESCE(
              json_extract(turn.payload_json, '$.answeringModel'),
              json_extract(run.payload_json, '$.modelSelection.model')
            ) AS model,
            substr(turn.completed_at, 1, 13) AS hour,
            COUNT(*) AS turns
          FROM orchestration_v2_projection_provider_turns AS turn
          JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = turn.thread_id
          LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
            ON attempt.attempt_id = turn.run_attempt_id
          LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
          WHERE turn.completed_at >= '2026-11-29T00:00:00.000Z'
            AND turn.completed_at < '2026-12-01T00:00:00.000Z'
            AND json_extract(turn.payload_json, '$.turnTokenUsage') IS NOT NULL
            AND thread.deleted_at IS NULL
          GROUP BY turn.thread_id, model, hour
        `;
        const details = plan.map((row) => row.detail).join("\n");
        assert.isTrue(
          details.includes(
            "USING INDEX orchestration_v2_projection_provider_turns_completed_usage_idx",
          ),
          `Expected ThreadCosts query to use orchestration_v2_projection_provider_turns_completed_usage_idx, got:\n${details}`,
        );
      }),
  );
});
