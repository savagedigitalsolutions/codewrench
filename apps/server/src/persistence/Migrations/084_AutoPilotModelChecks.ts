import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

// One row per account and model: whether one small tool-use request came back with a tool call.
// Auto-Pilot starts threads only on paid or local models that passed.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS workbench_autopilot_model_checks (
      instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
      checked_at TEXT NOT NULL,
      detail TEXT,
      PRIMARY KEY (instance_id, model)
    )
  `;
});
