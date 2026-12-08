import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * How many times Owner has run an item again. A run-again starts the attempt count over, so the
 * run ids of the next attempts include this count to stay unused. Zero on older items.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE director_items ADD COLUMN run_agains INTEGER NOT NULL DEFAULT 0`;
});
