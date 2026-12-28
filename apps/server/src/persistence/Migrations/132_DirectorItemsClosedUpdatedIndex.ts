import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Partial index for `DirectorStore.board` recent finished items query:
 * `SELECT * FROM director_items INDEXED BY director_items_closed_updated
 *  WHERE state IN ('done', 'failed', 'cancelled')
 *  ORDER BY updated_at DESC LIMIT ?`
 *
 * Previously `board` filtered with `state NOT IN (open states)`, which forced a
 * full-table `SCAN director_items` plus `USE TEMP B-TREE FOR ORDER BY` on every
 * board read. Indexing closed rows by `updated_at DESC` in a partial index lets
 * SQLite read only the top `RECENT_FINISHED_ITEMS` rows directly in index order.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS director_items_closed_updated
    ON director_items (updated_at DESC)
    WHERE state IN ('done', 'failed', 'cancelled')
  `;
});
