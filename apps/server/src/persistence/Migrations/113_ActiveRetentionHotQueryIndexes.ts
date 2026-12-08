import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Partial and lookup indexes for bounded/windowed thread loads in
 * `ProjectionStore.getThreadRecords`:
 * - `WITH RECURSIVE retained(node_id)` and the windowed projection queries
 *   collect live/active `provider_turns`, `run_attempts`, and `subagents` per
 *   thread. Almost all historical rows are terminal, so small active-status
 *   partial indexes avoid scanning a thread's entire history.
 * - Windowed `provider_turns` and `subagents` also retain rows belonging to
 *   the visible cohort (`node_id IN (...)` / `run_id IN (...)`); indexing
 *   `provider_turns(node_id)` and `subagents(thread_id, run_id)` allows
 *   `UNION`-split cohort queries to seek directly instead of scanning all rows
 *   of a thread.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_active_idx
    ON orchestration_v2_projection_provider_turns(thread_id, status, node_id)
    WHERE status IN ('starting', 'running', 'waiting')
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_node_idx
    ON orchestration_v2_projection_provider_turns(node_id)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_run_attempts_active_idx
    ON orchestration_v2_projection_run_attempts(thread_id, status, root_node_id)
    WHERE status IN ('pending', 'starting', 'running', 'waiting')
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_active_idx
    ON orchestration_v2_projection_subagents(thread_id, status, parent_node_id)
    WHERE status IN ('pending', 'starting', 'running', 'waiting')
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_thread_run_idx
    ON orchestration_v2_projection_subagents(thread_id, run_id)
  `;
});
