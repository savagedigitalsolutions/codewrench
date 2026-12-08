import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** Director 2.0: per-agent lanes and the board's own limits (one row). */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE director_lanes (
    agent_id TEXT PRIMARY KEY,
    max_concurrent INTEGER NOT NULL DEFAULT 1 CHECK (max_concurrent BETWEEN 1 AND 2),
    daily_cap_usd REAL CHECK (daily_cap_usd IS NULL OR daily_cap_usd >= 0),
    paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
    computer_id TEXT,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE director_board (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
    global_concurrency INTEGER NOT NULL DEFAULT 4 CHECK (global_concurrency BETWEEN 1 AND 6),
    daily_budget_usd REAL CHECK (daily_budget_usd IS NULL OR daily_budget_usd >= 0),
    host_memory_admission_percent INTEGER NOT NULL DEFAULT 85 CHECK (host_memory_admission_percent BETWEEN 50 AND 99),
    hold_reason TEXT,
    director_agent_id TEXT,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`INSERT INTO director_board (id, updated_at) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;
  // Spend is recorded per run so per-day, per-lane and per-initiative caps all read one ledger.
  yield* sql`CREATE TABLE director_spend (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    item_id TEXT NOT NULL REFERENCES director_items (id),
    lane_agent_id TEXT,
    initiative_id TEXT,
    usd REAL NOT NULL CHECK (usd >= 0)
  )`;
  yield* sql`CREATE INDEX director_spend_at ON director_spend (at)`;
});
