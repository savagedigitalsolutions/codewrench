import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Tiny partial covering index for `latest_run_answering_model` and
 * `blocking_run_answering_model` inside `ProjectionStore.selectShellThreadRowsQuery`.
 * Indexes only provider turns that carry an answering model, avoiding random
 * table-heap seeks across large databases during full shell rebuilds.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_answering_model_idx
    ON orchestration_v2_projection_provider_turns(
      run_attempt_id,
      node_id,
      ordinal DESC,
      thread_id,
      json_extract(payload_json, '$.answeringModel')
    )
    WHERE json_extract(payload_json, '$.answeringModel') IS NOT NULL
  `;
});
