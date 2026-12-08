import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // ProjectionStore.readTimelineIndex reads (turn_item_id, run_id, node_id, type)
  // ordered by (ordinal ASC, turn_item_id ASC) for a thread. Covering those
  // columns eliminates random main-table payload_json lookups across thousands
  // of turn items when opening or paging long threads. Because (thread_id,
  // ordinal, turn_item_id) is an exact leading prefix of this index, it
  // replaces orchestration_v2_projection_turn_items_thread_ordinal_idx without
  // increasing per-write index count.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_timeline_covering_idx
    ON orchestration_v2_projection_turn_items(
      thread_id,
      ordinal ASC,
      turn_item_id ASC,
      run_id,
      node_id,
      type
    )
  `;

  yield* sql`
    DROP INDEX IF EXISTS orchestration_v2_projection_turn_items_thread_ordinal_idx
  `;

  // Companion tiny partial index for queued user messages so readTimelineIndex
  // only touches the small fraction of rows with inputIntent = 'queued_turn'.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_queued_user_msg_idx
    ON orchestration_v2_projection_turn_items(thread_id, turn_item_id)
    WHERE type = 'user_message'
      AND json_extract(payload_json, '$.inputIntent') = 'queued_turn'
  `;
});
