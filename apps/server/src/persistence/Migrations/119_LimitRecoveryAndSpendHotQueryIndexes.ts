import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Targeted partial/expression indexes for steady-state limit-recovery sweeps
 * and Auto-Pilot spend/billing queries:
 * - `orchestration_v2_projection_threads_limit_recovery_idx`: partial index over
 *   active, non-settled-override threads in `thread_id` order so
 *   `ProjectionStore.getLimitRecoveryCandidates` scans only candidate threads
 *   (and avoids a temp B-tree sort) instead of scanning every thread row.
 * - `orchestration_v2_projection_provider_turns_activity_at_idx`: expression
 *   index on `COALESCE(completed_at, started_at)` so `AutoPilotEndpoints`
 *   `spentSince` and `billedSince` range-seek recent turns instead of scanning
 *   the entire `orchestration_v2_projection_provider_turns` table.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_limit_recovery_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NULL
      AND json_extract(payload_json, '$.archivedAt') IS NULL
      AND json_extract(payload_json, '$.settledOverride') IS NOT 'settled'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_activity_at_idx
    ON orchestration_v2_projection_provider_turns(
      COALESCE(completed_at, started_at)
    )
  `;
});
