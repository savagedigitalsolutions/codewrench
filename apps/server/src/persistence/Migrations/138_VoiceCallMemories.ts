import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Short dated notes from the owner's calls with the Director: one row per decision, open item or
 * preference. Additive. "Forget that" deletes a row here; the call's audit event in the Director
 * timeline is a separate record and is never changed.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS voice_call_memories (
      id TEXT PRIMARY KEY,
      call_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('decision', 'open_item', 'preference')),
      text TEXT NOT NULL,
      said_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_voice_call_memories_said_at
    ON voice_call_memories(said_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_voice_call_memories_call_id
    ON voice_call_memories(call_id)
  `;
});
