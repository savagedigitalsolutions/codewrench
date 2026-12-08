import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// When the subscription advisor last spoke, by notice key, so the same advice is not repeated
// more than once a week. The advice itself is read from the turn ledger; this holds no spending.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS workbench_autopilot_advice (
      notice_key TEXT PRIMARY KEY NOT NULL,
      shown_at TEXT NOT NULL
    )
  `;
});
