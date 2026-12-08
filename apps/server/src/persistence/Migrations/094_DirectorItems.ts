import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** Director 2.0: the units of work the kernel schedules, each with a lease while it runs. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE director_items (
    id TEXT PRIMARY KEY,
    initiative_id TEXT REFERENCES director_initiatives (id),
    parent_item_id TEXT REFERENCES director_items (id),
    project_id TEXT,
    title TEXT NOT NULL,
    spec TEXT NOT NULL,
    acceptance_json TEXT NOT NULL DEFAULT '[]',
    lane_agent_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'verifying', 'needs_owner', 'done', 'failed', 'cancelled')),
    priority TEXT NOT NULL CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
    origin TEXT NOT NULL CHECK (origin IN ('owner', 'director', 'worker', 'schedule', 'voice')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
    depends_on_json TEXT NOT NULL DEFAULT '[]',
    thread_id TEXT,
    run_id TEXT,
    expected_minutes INTEGER NOT NULL DEFAULT 30 CHECK (expected_minutes >= 1),
    started_at TEXT,
    last_progress_at TEXT,
    lease_expires_at TEXT,
    next_attempt_at TEXT,
    hold_reason TEXT,
    question TEXT,
    question_kind TEXT CHECK (question_kind IS NULL OR question_kind IN ('confirm_done', 'run_again', 'allow')),
    last_error TEXT,
    planner_requested_at TEXT,
    owner_approved_at TEXT,
    hard_stop_approved_at TEXT,
    cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
    budget_cap_usd REAL CHECK (budget_cap_usd IS NULL OR budget_cap_usd >= 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0
  )`;
  yield* sql`CREATE INDEX director_items_state ON director_items (state, updated_at)`;
  yield* sql`CREATE INDEX director_items_initiative ON director_items (initiative_id)`;
  yield* sql`CREATE INDEX director_items_parent ON director_items (parent_item_id)`;
  yield* sql`CREATE INDEX director_items_run ON director_items (run_id) WHERE run_id IS NOT NULL`;
});
