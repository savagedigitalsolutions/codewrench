import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // IF NOT EXISTS: the Agents-tab release line ran this as 88 before the lines were unified.
  // The owner's own "Mark complete" on a task in the Agents tab, and its undo. Written only from
  // that button, never by an agent. A task is complete while completed_at is newer than
  // reopened_at and no newer work finished on it.
  yield* sql`CREATE TABLE IF NOT EXISTS workbench_task_completions (
    source_kind TEXT NOT NULL,
    source_id TEXT NOT NULL,
    completed_at TEXT,
    reopened_at TEXT,
    PRIMARY KEY (source_kind, source_id)
  )`;
});
