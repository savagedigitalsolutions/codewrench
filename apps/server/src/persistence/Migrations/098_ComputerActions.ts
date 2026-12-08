import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * The audit log of agents' computers: every action an agent takes on its own computer (screen
 * actions, files in and out, vault fills, starts and stops), with the outcome. Append-only:
 * triggers refuse every update and delete, so the log cannot be rewritten after the fact.
 *
 * `detail_json` holds the action's coordinates and keys, and typed text cut to 500 characters.
 * A vault fill records the secret's name and the page origin, never the value.
 *
 * Also lets a sign-in card point at the agent's computer (`computer_agent_id`), so the owner
 * signs in through its live view.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS computer_actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    computer_id TEXT NOT NULL,
    thread_id TEXT,
    action TEXT NOT NULL,
    detail_json TEXT NOT NULL,
    outcome TEXT NOT NULL,
    frontmost_app TEXT,
    screenshot_sha256 TEXT,
    created_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS computer_actions_agent_time
    ON computer_actions (agent_id, created_at)`;
  yield* sql`CREATE TRIGGER IF NOT EXISTS computer_actions_no_update
    BEFORE UPDATE ON computer_actions
    BEGIN SELECT RAISE(ABORT, 'computer_actions is append-only'); END`;
  yield* sql`CREATE TRIGGER IF NOT EXISTS computer_actions_no_delete
    BEFORE DELETE ON computer_actions
    BEGIN SELECT RAISE(ABORT, 'computer_actions is append-only'); END`;

  const signInColumns = new Set(
    (yield* sql<{
      name: string;
    }>`SELECT name FROM pragma_table_info('workbench_sign_in_requests')`).map(
      (column) => column.name,
    ),
  );
  if (!signInColumns.has("computer_agent_id")) {
    yield* sql`ALTER TABLE workbench_sign_in_requests ADD COLUMN computer_agent_id TEXT`;
  }
});
