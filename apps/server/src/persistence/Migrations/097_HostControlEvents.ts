import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Every control session on the owner's own Mac or Windows PC and every action in one, as the
 * desktop app reported it. Append-only: the triggers refuse to change or remove a line, so the
 * trail cannot be tidied after the fact.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS host_control_events (
    id TEXT PRIMARY KEY NOT NULL,
    occurred_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    environment_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    device_name TEXT NOT NULL,
    device_os TEXT NOT NULL,
    kind TEXT NOT NULL,
    session_id TEXT,
    thread_id TEXT,
    action TEXT,
    x INTEGER,
    y INTEGER,
    app TEXT,
    screenshot_sha256 TEXT,
    detail TEXT
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS host_control_events_by_device
    ON host_control_events (device_id, occurred_at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS host_control_events_by_thread
    ON host_control_events (thread_id, occurred_at)`;
  yield* sql`CREATE TRIGGER IF NOT EXISTS host_control_events_no_update
    BEFORE UPDATE ON host_control_events
    BEGIN SELECT RAISE(ABORT, 'host_control_events is append-only'); END`;
  yield* sql`CREATE TRIGGER IF NOT EXISTS host_control_events_no_delete
    BEFORE DELETE ON host_control_events
    BEGIN SELECT RAISE(ABORT, 'host_control_events is append-only'); END`;
});
