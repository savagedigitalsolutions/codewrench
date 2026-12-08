import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Targeted indexes for hot recovery sweeps and Director event queries:
 * - `director_events_kind_sequence_idx`: `AccountPlacement.readLastMoves`,
 *   `DirectorStore`, `DirectorScout`, and `AccountRebalance` filter
 *   `director_events` by `kind` and order by `sequence`. Previously every call
 *   performed a full table scan of `director_events`.
 * - `orchestration_v2_projection_provider_threads_pending_recovery_idx`:
 *   `ProjectionStore.listRecoveryThreadIds` scans `provider_threads` for active
 *   rows or rows with non-empty `pendingBackgroundTasks`. Only a handful of
 *   rows match at any time, so a partial index eliminates full-table JSON scans
 *   on every recovery sweep.
 * - `orchestration_v2_projection_provider_sessions_active_idx`: partial
 *   covering index for `listRecoveryThreadIds` (`runtime` / `runtime-reconcile`)
 *   so active session discovery avoids scanning stopped sessions.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS director_events_kind_sequence_idx
    ON director_events(kind, sequence)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_threads_pending_recovery_idx
    ON orchestration_v2_projection_provider_threads(provider_thread_id, thread_id, owner_node_id)
    WHERE status = 'active'
      OR CASE WHEN json_valid(payload_json)
        THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
        ELSE 0 END
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_sessions_active_idx
    ON orchestration_v2_projection_provider_sessions(provider_session_id)
    WHERE status NOT IN ('stopped', 'error')
  `;
});
