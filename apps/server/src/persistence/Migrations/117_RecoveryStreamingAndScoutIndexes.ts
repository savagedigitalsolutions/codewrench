import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Targeted partial and covering indexes for recovery and Director scout reads:
 * - `orchestration_v2_projection_messages_streaming_idx`: tiny partial index
 *   matching `getRecoveryContext`'s streaming-message lookup and sort order so
 *   startup recovery avoids scanning every historical message in a thread.
 * - `orchestration_v2_projection_provider_turns_recovery_idx`: tiny partial
 *   index whose status predicate includes `'pending'` (matching
 *   `getRecoveryContext`'s `status IN ('pending', 'starting', 'running', 'waiting')`
 *   filter, which missed the narrower `active_idx` predicate).
 * - `director_scout_findings_last_opened_idx`: covering index for the daily
 *   digest's `WHERE last_opened_at >= ? GROUP BY source` aggregation.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_streaming_idx
    ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
    WHERE streaming = 1
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_recovery_idx
    ON orchestration_v2_projection_provider_turns(thread_id, status, run_attempt_id)
    WHERE status IN ('pending', 'starting', 'running', 'waiting')
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS director_scout_findings_last_opened_idx
    ON director_scout_findings(last_opened_at, source, review_item_id)
  `;
});
