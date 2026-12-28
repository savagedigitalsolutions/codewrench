import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Covering index for `DirectorStore.kernelState` 7-day dispatch-window query:
 * `SELECT ... FROM director_events e JOIN director_items i ON i.id = e.item_id
 *  LEFT JOIN director_initiatives o ON o.id = i.initiative_id
 *  WHERE e.kind = 'item.dispatch' AND e.at >= ? ...`
 *
 * Previously SQLite chose `director_events_kind_sequence_idx(kind, sequence)`,
 * which forced scanning every historical `item.dispatch` row and fetching table
 * pages to filter `e.at >= ?` and join `e.item_id`. Indexing `(kind, at, item_id)`
 * lets SQLite seek directly by `(kind, at)` and cover `item_id` without touching
 * the table heap, while preserving `director_events_kind_sequence_idx` for
 * `ORDER BY sequence` queries like `AccountPlacement.readLastMoves`.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS director_events_kind_at_item_idx
    ON director_events(kind, at, item_id)
  `;
});
