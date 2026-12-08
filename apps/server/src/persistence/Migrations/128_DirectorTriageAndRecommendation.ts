import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Director-first escalation triage and recommendations:
 * - `triage_count`: caps Director-first triage at 1 pass per worker ask to prevent loops.
 * - `director_recommendation`: the Director's recommendation when escalating to Owner.
 * - `director_checked`: summary of what the Director already verified before escalating.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE director_items ADD COLUMN triage_count INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE director_items ADD COLUMN director_recommendation TEXT`;
  yield* sql`ALTER TABLE director_items ADD COLUMN director_checked TEXT`;
});
