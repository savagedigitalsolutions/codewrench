import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** Why a sign-in card was closed without an answer, such as its thread being archived. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE workbench_sign_in_requests ADD COLUMN closed_reason TEXT`;
});
