import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Indexes for steady-state hot queries that otherwise scan large projection tables:
 * - Filtered `getThreadRecords(..., { turnItemTypes })` lookups (`error`,
 *   `user_input_request`, `approval_request`, `run_interrupt_request`, `subagent`,
 *   etc.) currently scan every turn item of a thread (up to 15k+ rows/thread)
 *   because there is no `(thread_id, type)` index. Excluding the four highest-volume
 *   types keeps the partial index small while accelerating all control/metadata reads.
 * - Root failure lookups (`getLimitRecoveryCandidates`, `selectShellThreads`
 *   `terminal_failure_payload_json` and `blocking_failure_payload_json`) look for
 *   failed `error` turn items by `(thread_id, run_id)` ordered newest-first.
 * - `selectShellThreads` answering-model lookups join `run_attempts` to
 *   `provider_turns` by `(run_attempt_id, node_id)` ordered by `ordinal DESC`.
 * - `selectShellThreads` `latest_assistant_message_json` fetches the newest
 *   non-streaming assistant message per `(run_id, thread_id)`.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_thread_type_ordinal_idx
    ON orchestration_v2_projection_turn_items(thread_id, type, ordinal, turn_item_id)
    WHERE type NOT IN ('command_execution', 'reasoning', 'dynamic_tool', 'checkpoint')
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_thread_run_error_idx
    ON orchestration_v2_projection_turn_items(
      thread_id,
      run_id,
      updated_at DESC,
      ordinal DESC,
      turn_item_id DESC
    )
    WHERE type = 'error' AND status = 'failed'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_attempt_node_ordinal_idx
    ON orchestration_v2_projection_provider_turns(run_attempt_id, node_id, ordinal DESC)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_latest_assistant_run_idx
    ON orchestration_v2_projection_messages(run_id, thread_id, updated_at DESC, message_id DESC)
    WHERE role = 'assistant' AND streaming = 0
  `;
});
