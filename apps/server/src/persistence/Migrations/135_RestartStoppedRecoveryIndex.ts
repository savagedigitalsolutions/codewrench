import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Partial covering indexes for `ProjectionStore.getRecoveryThreadIds("restart-stopped")`.
 *
 * Previously `restart-stopped` recovery scanned all rows of `orchestration_v2_projection_runs`
 * because `orchestration_v2_projection_runs_recovery_idx` excludes `status = 'interrupted'`,
 * and for each interrupted run fetched `orchestration_v2_projection_turn_items` rows to check
 * `type = 'run_interrupt_request'` and `$.forServerRestart = 1` from `payload_json`.
 *
 * Indexing only interrupted runs (`thread_id, ordinal, run_id`) and server-restart interrupt
 * request turn items (`run_id`) keeps both index footprints tiny and eliminates full-table
 * scans and table B-tree probes on startup and periodic recovery checks.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_interrupted_recovery_idx
    ON orchestration_v2_projection_runs (thread_id, ordinal, run_id)
    WHERE status = 'interrupted'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_restart_interrupt_idx
    ON orchestration_v2_projection_turn_items (run_id)
    WHERE type = 'run_interrupt_request'
      AND CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.forServerRestart') = 1
        ELSE 0 END
  `;
});
