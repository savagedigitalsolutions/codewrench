import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Ringing the owner's iPhone. The address Apple gives an app for calls is kept apart from the
 * notification registration in `workbench_push_devices`, so a dead one never removes the other.
 * `owner_hash` is the SHA-256 of a secret that only the phone holds.
 * One row per ring keeps the limits true across a restart and says how each ring ended. Additive.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS workbench_call_devices (
      owner_hash TEXT PRIMARY KEY,
      token TEXT NOT NULL,
      bundle_id TEXT NOT NULL,
      aps_environment TEXT NOT NULL CHECK (aps_environment IN ('sandbox', 'production')),
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS director_rings (
      id TEXT PRIMARY KEY,
      owner_hash TEXT NOT NULL,
      reason TEXT NOT NULL,
      topic_id TEXT,
      requested_at TEXT NOT NULL,
      sent_at TEXT,
      refused TEXT,
      outcome TEXT,
      outcome_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_director_rings_requested_at
    ON director_rings(requested_at)
  `;
});
