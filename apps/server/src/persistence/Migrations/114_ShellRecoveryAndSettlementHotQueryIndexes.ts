import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Partial and covering indexes for hot recovery, shell, and settlement reads:
 * - `orchestration_v2_projection_turn_items_active_status_idx`: only a tiny
 *   fraction of turn items are active (`pending`, `running`, `waiting`). Indexing
 *   `(thread_id, status, type)` with that partial predicate accelerates
 *   recovery subqueries for `provider_threads`, `nodes`, and `subagents` as
 *   well as active-status filtered thread loads without scanning every item of
 *   a long thread.
 * - `orchestration_v2_projection_threads_settlement_idx`: excludes archived and
 *   pinned threads and orders by `(updated_at ASC, thread_id ASC)` so
 *   `getSettlementCandidates` and `getArchiveCandidates` avoid full-table scans
 *   and temp B-tree sorts.
 * - `orchestration_v2_projection_runs_thread_ordinal_run_idx`: covering index
 *   for `SELECT latest.run_id ... ORDER BY latest.ordinal DESC, latest.run_id DESC LIMIT 1`
 *   subqueries used by shell and settlement reads.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_active_status_idx
    ON orchestration_v2_projection_turn_items(thread_id, status, type)
    WHERE status IN ('pending', 'running', 'waiting')
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_settlement_idx
    ON orchestration_v2_projection_threads(updated_at ASC, thread_id ASC)
    WHERE deleted_at IS NULL
      AND json_extract(payload_json, '$.archivedAt') IS NULL
      AND json_extract(payload_json, '$.pinnedAt') IS NULL
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_thread_ordinal_run_idx
    ON orchestration_v2_projection_runs(thread_id, ordinal DESC, run_id DESC)
  `;
});
