import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Targeted partial, expression, and composite indexes for remaining hot reads:
 * - `orchestration_v2_projection_threads_active_idx`: partial index over
 *   non-deleted, non-archived threads ordered by `(updated_at ASC, thread_id ASC)`
 *   so `findUsageLimitRecoveryCandidates` and `selectShellThreadRows(location: "active")`
 *   skip archived threads (even when pinned) and avoid temp B-tree sorts.
 * - `orchestration_v2_projection_threads_search_active_idx`: partial index on
 *   `(updated_at DESC, thread_id ASC) WHERE deleted_at IS NULL AND archived_at IS NULL`
 *   so `ThreadSearch.search` drives from active threads instead of scanning all
 *   historical messages across archived and deleted threads.
 * - `orchestration_v2_projection_runs_active_thread_ordinal_idx`: tiny partial
 *   index over in-flight runs (`preparing`, `starting`, `running`, `waiting`)
 *   accelerating `selectShellThreadRows`'s active/activity run lookups.
 * - `orchestration_v2_projection_runs_rolled_back_idx`: tiny partial index over
 *   `rolled_back` runs accelerating `selectShellThreadRows`'s item-count
 *   subtraction without scanning historical runs.
 * - `orchestration_v2_projection_runs_thread_requested_idx`: composite index on
 *   `(thread_id, requested_at)` so `AgentTasks.loadRunaways` range-seeks recent
 *   runs instead of scanning every historical run of active threads.
 * - `orchestration_v2_projection_plans_active_proposed_idx`: covering partial
 *   index for `selectShellThreadRows`'s `has_actionable_proposed_plan` check.
 * - `orchestration_v2_projection_nodes_thread_started_idx`: expression index
 *   matching `ORDER BY COALESCE(started_at, ''), node_id ASC` so full-thread
 *   node reads avoid temp B-tree sorts on large threads.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_active_idx
    ON orchestration_v2_projection_threads(updated_at ASC, thread_id ASC)
    WHERE deleted_at IS NULL
      AND json_extract(payload_json, '$.archivedAt') IS NULL
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_search_active_idx
    ON orchestration_v2_projection_threads(updated_at DESC, thread_id ASC)
    WHERE deleted_at IS NULL
      AND archived_at IS NULL
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_active_thread_ordinal_idx
    ON orchestration_v2_projection_runs(thread_id, ordinal DESC, run_id DESC, status)
    WHERE status IN ('preparing', 'starting', 'running', 'waiting')
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_rolled_back_idx
    ON orchestration_v2_projection_runs(thread_id, run_id, status)
    WHERE status = 'rolled_back'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_thread_requested_idx
    ON orchestration_v2_projection_runs(thread_id, requested_at)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_plans_active_proposed_idx
    ON orchestration_v2_projection_plans(thread_id)
    WHERE kind = 'proposed_plan'
      AND status = 'active'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_nodes_thread_started_idx
    ON orchestration_v2_projection_nodes(thread_id, COALESCE(started_at, ''), node_id)
  `;
});
