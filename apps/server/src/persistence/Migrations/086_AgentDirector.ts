import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
/** @deprecated Director 2.0 (093-096) replaces these tables. They stay for history; never drop them here. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // An early Director build recorded this as 85; such a database already has every object below.
  const existing = yield* sql<{
    name: string;
  }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_director'`;
  if (existing.length > 0) return;
  yield* sql`CREATE TABLE agent_director (id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL, config TEXT NOT NULL)`;
  yield* sql`INSERT INTO agent_director VALUES (1, 0, '{"enabled":false,"agentId":null,"excludedProjectIds":[],"maxRunsPerDay":24}')`;
  yield* sql`CREATE TABLE agent_director_responsibilities (task_id TEXT PRIMARY KEY, worker_thread_id TEXT NOT NULL UNIQUE, paused INTEGER NOT NULL, retry_after TEXT, failures INTEGER NOT NULL DEFAULT 0)`;
  yield* sql`CREATE TABLE agent_director_runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, worker_thread_id TEXT NOT NULL, message_id TEXT NOT NULL UNIQUE, run_id TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, detail TEXT, report TEXT)`;
  // One durable slot, including uncertain outcomes. Process restarts cannot free it accidentally.
  yield* sql`CREATE UNIQUE INDEX agent_director_active ON agent_director_runs ((1)) WHERE status IN ('claimed', 'dispatched', 'uncertain')`;
  yield* sql`CREATE INDEX agent_director_runs_created ON agent_director_runs (created_at)`;
});
