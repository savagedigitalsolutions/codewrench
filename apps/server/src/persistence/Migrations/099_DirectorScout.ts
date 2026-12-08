import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Director scout: one row per problem it found (a failed conversation, a pull request with
 * failing checks, a failed schedule, a lead waiting for a reply), keyed by a stable source key,
 * so the same problem never becomes two items and a cleared one closes its item.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE director_scout_findings (
    source_key TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    scope TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    title TEXT NOT NULL,
    priority TEXT NOT NULL,
    item_id TEXT,
    item_fingerprint TEXT,
    initiative_id TEXT,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    seen_scans INTEGER NOT NULL DEFAULT 1 CHECK (seen_scans >= 0),
    missed_scans INTEGER NOT NULL DEFAULT 0 CHECK (missed_scans >= 0),
    cleared_at TEXT,
    opened_count INTEGER NOT NULL DEFAULT 0 CHECK (opened_count >= 0),
    last_opened_at TEXT,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX director_scout_findings_scope ON director_scout_findings (scope)`;
  yield* sql`CREATE INDEX director_scout_findings_item ON director_scout_findings (item_id) WHERE item_id IS NOT NULL`;
});
