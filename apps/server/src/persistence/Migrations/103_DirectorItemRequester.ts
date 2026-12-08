import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Department owners on the Director board: the owner that asked another lane for an item, and
 * the conversation that filed it, so an owner's requests and its items per wake can be counted.
 * Both empty on older items.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE director_items ADD COLUMN requested_by_agent_id TEXT`;
  yield* sql`ALTER TABLE director_items ADD COLUMN created_by_thread_id TEXT`;
});
