import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Work the owner asked for on a Director call: which call, which thread or outcome, and how it
 * ended. `result_key` names the run or question behind the result, so the same one is never told
 * twice; `pushed_at` and `announced_at` keep that true across a restart. `run_id` is the run that
 * answers a message to an old thread, which may wait behind another. Holds ids and a short title
 * that is safe on a lock screen, never what was said. Additive.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS director_voice_work (
      id TEXT PRIMARY KEY,
      call_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('session', 'agent', 'outcome')),
      thread_id TEXT,
      run_id TEXT,
      initiative_id TEXT,
      title TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('open', 'stuck', 'done', 'failed', 'stopped')),
      result_key TEXT,
      result_at TEXT,
      pushed_at TEXT,
      announced_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_director_voice_work_state
    ON director_voice_work(state, created_at)
  `;
  // Every thread alert asks whether a call is waiting for that thread.
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_director_voice_work_thread
    ON director_voice_work(thread_id)
  `;
});
