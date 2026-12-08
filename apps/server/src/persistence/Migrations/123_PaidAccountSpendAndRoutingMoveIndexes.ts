import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Covering and selective indexes for Auto-Pilot paid-account spend queries and
 * `RoutingDecisionStore.threadsMoved` rollups:
 * - `orchestration_v2_projection_run_attempts_provider_instance_idx`: lets
 *   `AutoPilotEndpoints.spentSince` and `billedSince` seek only the paid
 *   provider instances' attempts instead of scanning weeks of subscription
 *   provider turns and discarding ~99% after joining `runs`.
 * - `orchestration_v2_projection_runs_thread_model_idx` +
 *   `orchestration_v2_projection_run_attempts_run_attempt_idx`: lets
 *   `RoutingDecisionStore.threadsMoved` resolve `(thread_id, model)` runs and
 *   their attempt IDs via covering index lookups without scanning every run
 *   payload for every routed thread.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_run_attempts_provider_instance_idx
    ON orchestration_v2_projection_run_attempts(provider_instance_id, run_id, attempt_id)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_thread_model_idx
    ON orchestration_v2_projection_runs(
      thread_id,
      json_extract(payload_json, '$.modelSelection.model'),
      run_id
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_run_attempts_run_attempt_idx
    ON orchestration_v2_projection_run_attempts(run_id, attempt_id)
  `;
});
