import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Director 2.0 timeline: every wake, decision and actor. It is the audit trail, so rows can be
 * added but never changed or removed.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE director_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    actor TEXT NOT NULL CHECK (actor IN ('kernel', 'owner', 'director', 'worker', 'voice', 'system')),
    item_id TEXT,
    initiative_id TEXT,
    lane_agent_id TEXT,
    summary TEXT NOT NULL,
    detail_json TEXT
  )`;
  yield* sql`CREATE INDEX director_events_item ON director_events (item_id, sequence) WHERE item_id IS NOT NULL`;
  yield* sql`CREATE INDEX director_events_initiative ON director_events (initiative_id, sequence) WHERE initiative_id IS NOT NULL`;
  yield* sql`CREATE TRIGGER director_events_no_update BEFORE UPDATE ON director_events
    BEGIN SELECT RAISE(ABORT, 'director_events is append-only'); END`;
  yield* sql`CREATE TRIGGER director_events_no_delete BEFORE DELETE ON director_events
    BEGIN SELECT RAISE(ABORT, 'director_events is append-only'); END`;
});
