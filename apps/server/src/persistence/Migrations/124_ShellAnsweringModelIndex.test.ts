import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(SqlitePersistenceMemory);

layer("124_ShellAnsweringModelIndex", (it) => {
  it.effect("uses a partial covering index for shell answering-model correlated subqueries", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;

      const answeringModelPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT json_extract(turn.payload_json, '$.answeringModel')
          FROM orchestration_v2_projection_run_attempts attempt
          JOIN orchestration_v2_projection_provider_turns turn
            ON turn.run_attempt_id = attempt.attempt_id
          WHERE attempt.run_id = 'run-1'
            AND turn.thread_id = 'thread-1'
            AND turn.node_id = attempt.root_node_id
            AND json_extract(turn.payload_json, '$.answeringModel') IS NOT NULL
          ORDER BY attempt.attempt_ordinal DESC, turn.ordinal DESC
          LIMIT 1
        `;
      assert.ok(
        answeringModelPlan.some(
          (row) =>
            row.detail.includes("COVERING INDEX") &&
            row.detail.includes("orchestration_v2_projection_provider_turns_answering_model_idx"),
        ),
        `Expected answeringModel subquery to use covering partial index, got: ${answeringModelPlan.map((r) => r.detail).join(" | ")}`,
      );
    }),
  );
});
