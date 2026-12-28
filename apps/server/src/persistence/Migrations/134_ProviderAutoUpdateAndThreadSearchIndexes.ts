import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Partial indexes eliminating full-table scans on two server hot paths:
 *
 * - `orchestration_v2_projection_provider_sessions_busy_idx`: covering partial
 *   index over `(status, provider_instance_id)` for `starting`/`running`
 *   sessions so `readBusyInstanceIdsFromProjections` (in `providerAutoUpdate`)
 *   resolves busy instances with zero table scan.
 * - `orchestration_v2_projection_threads_search_archived_user_idx`: partial
 *   index over `(updated_at DESC, thread_id ASC)` for non-deleted archived
 *   user-created threads (guarded with `json_valid(payload_json)`), pairing
 *   with `orchestration_v2_projection_threads_search_active_idx` so
 *   `ThreadSearch.search` unions two partial-index scans instead of scanning
 *   thousands of archived non-user threads.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_sessions_busy_idx
    ON orchestration_v2_projection_provider_sessions(status, provider_instance_id)
    WHERE status IN ('starting', 'running')
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_search_archived_user_idx
    ON orchestration_v2_projection_threads(updated_at DESC, thread_id ASC)
    WHERE deleted_at IS NULL
      AND archived_at IS NOT NULL
      AND CASE WHEN json_valid(payload_json)
        THEN coalesce(json_extract(payload_json, '$.createdBy'), 'user') = 'user'
        ELSE 0 END
  `;
});
