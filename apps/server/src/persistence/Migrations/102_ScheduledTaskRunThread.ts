import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// The thread an unbound schedule's first run opened, so later runs continue in
// it. `thread_id` stays the thread the user chose for the schedule.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN run_thread_id TEXT`;
});
