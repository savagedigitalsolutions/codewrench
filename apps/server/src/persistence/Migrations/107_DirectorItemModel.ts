import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * The model guide's columns on Director items: the job kind the planner chose, the model the item
 * runs on (pinned by Owner or picked by the guide), and the model and account its latest run
 * actually started on, so a scorecard can compare models. All null on older items.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE director_items ADD COLUMN job_kind TEXT`;
  yield* sql`ALTER TABLE director_items ADD COLUMN model_json TEXT`;
  yield* sql`ALTER TABLE director_items ADD COLUMN ran_on_json TEXT`;
});
