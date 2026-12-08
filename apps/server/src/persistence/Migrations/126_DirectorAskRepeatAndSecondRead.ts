import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Director items remember the question last asked of Owner, how many times it was asked and when
 * first, so a bare "run it again" that brings the same question back counts as one ask; and the
 * review model's second read of a stop-check flag; and whether the item waits because its
 * department has too many questions open. That hold has its own column so `hold_reason` keeps to
 * values an older server can read after a rollback. Additive: open questions are seeded as asked
 * once, so their first repeat is recognised.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE director_items ADD COLUMN asked_question TEXT`;
  yield* sql`ALTER TABLE director_items ADD COLUMN question_times_asked INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE director_items ADD COLUMN question_first_asked_at TEXT`;
  yield* sql`ALTER TABLE director_items ADD COLUMN stop_second_read_json TEXT`;
  yield* sql`ALTER TABLE director_items ADD COLUMN questions_hold INTEGER NOT NULL DEFAULT 0`;
  yield* sql`
    UPDATE director_items
    SET asked_question = question, question_times_asked = 1, question_first_asked_at = updated_at
    WHERE state = 'needs_owner' AND question IS NOT NULL`;
});
