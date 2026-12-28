import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Raise Director 2.0 concurrency ceilings in SQLite CHECK constraints:
 * - `director_board.global_concurrency`: 1..6 -> 1..12
 * - `director_lanes.max_concurrent`: 1..2 -> 1..6
 *
 * Recreates both tables while preserving every existing row, column, default, and constraint.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE director_board_next (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
    global_concurrency INTEGER NOT NULL DEFAULT 4 CHECK (global_concurrency BETWEEN 1 AND 12),
    daily_budget_usd REAL CHECK (daily_budget_usd IS NULL OR daily_budget_usd >= 0),
    host_memory_admission_percent INTEGER NOT NULL DEFAULT 85 CHECK (host_memory_admission_percent BETWEEN 50 AND 99),
    hold_reason TEXT,
    director_agent_id TEXT,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`INSERT INTO director_board_next (
    id,
    paused,
    global_concurrency,
    daily_budget_usd,
    host_memory_admission_percent,
    hold_reason,
    director_agent_id,
    updated_at
  )
  SELECT
    id,
    paused,
    global_concurrency,
    daily_budget_usd,
    host_memory_admission_percent,
    hold_reason,
    director_agent_id,
    updated_at
  FROM director_board`;
  yield* sql`DROP TABLE director_board`;
  yield* sql`ALTER TABLE director_board_next RENAME TO director_board`;

  yield* sql`CREATE TABLE director_lanes_next (
    agent_id TEXT PRIMARY KEY,
    max_concurrent INTEGER NOT NULL DEFAULT 1 CHECK (max_concurrent BETWEEN 1 AND 6),
    daily_cap_usd REAL CHECK (daily_cap_usd IS NULL OR daily_cap_usd >= 0),
    paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
    computer_id TEXT,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`INSERT INTO director_lanes_next (
    agent_id,
    max_concurrent,
    daily_cap_usd,
    paused,
    computer_id,
    updated_at
  )
  SELECT
    agent_id,
    max_concurrent,
    daily_cap_usd,
    paused,
    computer_id,
    updated_at
  FROM director_lanes`;
  yield* sql`DROP TABLE director_lanes`;
  yield* sql`ALTER TABLE director_lanes_next RENAME TO director_lanes`;
});
