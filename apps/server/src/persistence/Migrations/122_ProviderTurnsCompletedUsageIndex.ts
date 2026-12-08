import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Partial index on completed provider turns with token usage so `ThreadCosts`
 * window queries (`WHERE completed_at >= ? AND completed_at < ? AND
 * json_extract(payload_json, '$.turnTokenUsage') IS NOT NULL`) range-scan only
 * the requested window instead of full-scanning every historical provider turn.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_completed_usage_idx
    ON orchestration_v2_projection_provider_turns(completed_at)
    WHERE completed_at IS NOT NULL
      AND json_extract(payload_json, '$.turnTokenUsage') IS NOT NULL
  `;
});
