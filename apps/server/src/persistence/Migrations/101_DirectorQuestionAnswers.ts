import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Director questions Owner answers in his own terms: the choices a worker offered, when the
 * scout stopped seeing the problem behind an open question, and the owner's last answer, which the
 * next run is given.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE director_items ADD COLUMN question_choices_json TEXT`;
  yield* sql`ALTER TABLE director_items ADD COLUMN source_cleared_at TEXT`;
  yield* sql`ALTER TABLE director_items ADD COLUMN owner_answer TEXT`;
});
