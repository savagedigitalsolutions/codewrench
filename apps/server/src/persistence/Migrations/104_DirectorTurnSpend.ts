import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * What goal wakes and the Director's planner turns cost. They belong to no item, so they get
 * their own ledger beside `director_spend`, summed into the same daily and per-lane totals.
 * One row per run.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE director_turn_spend (
    run_id TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('goal', 'planner')),
    usd REAL NOT NULL CHECK (usd >= 0)
  )`;
  yield* sql`CREATE INDEX director_turn_spend_at ON director_turn_spend (at)`;
});
