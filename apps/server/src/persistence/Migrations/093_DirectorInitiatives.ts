import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** Director 2.0: the outcomes the Director owns. Replaces `agent_director` adoption (kept, deprecated). */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE director_initiatives (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    priority TEXT NOT NULL CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
    status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'done', 'cancelled')),
    budget_cap_usd REAL CHECK (budget_cap_usd IS NULL OR budget_cap_usd >= 0),
    deadline TEXT,
    goal_id TEXT,
    planner_requested_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX director_initiatives_status ON director_initiatives (status, updated_at)`;
});
