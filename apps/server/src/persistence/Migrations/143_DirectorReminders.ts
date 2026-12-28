import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Reminders the owner asked for on a Director call and has not been given yet. `text` is their own
 * words, so a row goes away as soon as its alert was accepted or it was cancelled. `claimed_at` says
 * an alert is being sent, which keeps two checks from sending it twice; an old one means the server
 * stopped in between or no phone could be reached, and it is tried again, `attempts` times at most.
 * After that `gave_up_at` is set, and the row waits until the person was told on a call. Additive.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS director_reminders (
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      due_at TEXT NOT NULL,
      time_zone TEXT,
      claimed_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      gave_up_at TEXT,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_director_reminders_due
    ON director_reminders(due_at)
  `;
});
