import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Indexes for startup recovery and background PR-sync hot queries that
 * otherwise scan large projection tables:
 * - `getRecoveryThreadIds("subagent-results")` checks every completed subagent
 *   thread for messages carrying `$.delegatedFollowup`. Without a partial index
 *   on that predicate, SQLite scans every message belonging to every historical
 *   subagent thread even though only a small fraction carry a delegated
 *   followup.
 * - `getRecoveryThreadIds("subagent-results")` also checks
 *   `orchestration_v2_projection_context_transfers` by
 *   `(source_thread_id, type, target_thread_id)`; adding a covering index
 *   avoids table lookups for every subagent thread.
 * - `getRecoveryThreadIds("delegated-completions")` scans all rows in
 *   `orchestration_v2_projection_runs` looking for pending delegated-completion
 *   delivery/followups; a matching partial index reduces the scan to only
 *   pending runs.
 * - `getThreadsWithPullRequests()` runs every minute for PR sync and scans all
 *   threads + temp-sorts by `(updated_at ASC, thread_id ASC)`; a partial index
 *   over non-deleted, non-archived threads with linked pull requests serves it
 *   directly in index order.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_delegated_followup_idx
    ON orchestration_v2_projection_messages(thread_id, run_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_type(payload_json, '$.delegatedFollowup') = 'object'
      ELSE 0 END
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_delegated_completion_idx
    ON orchestration_v2_projection_runs(thread_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
        OR json_array_length(payload_json, '$.delegatedCompletion.pendingFollowups') > 0
      ELSE 0 END
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_context_transfers_source_type_target_idx
    ON orchestration_v2_projection_context_transfers(source_thread_id, type, target_thread_id)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_pull_requests_idx
    ON orchestration_v2_projection_threads(updated_at ASC, thread_id ASC)
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.archivedAt') IS NULL
          AND json_array_length(payload_json, '$.pullRequests') > 0
        ELSE 0 END
  `;
});
