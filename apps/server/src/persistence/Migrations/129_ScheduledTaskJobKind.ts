import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Optional Model Guide job kind binding on scheduled tasks so fresh runs resolve
 * their primary and fallback models live from the org Model Guide.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN job_kind TEXT`;
});
