import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Accounts & keys. Additive only: two columns with defaults that keep every existing secret as it
 * works today (its own agent may use it, without asking), and new tables. No column anywhere holds
 * a secret's value; values stay in the server secret store.
 *
 * Idempotent: the Agents-tab release line ran this as 89 before the lines were unified, and
 * 091_ReconcileReleaseLines runs it again for such databases.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = new Set(
    (yield* sql<{
      name: string;
    }>`SELECT name FROM pragma_table_info('workbench_agent_secrets')`).map((column) => column.name),
  );
  // "always" (today's behaviour) or "ask": every use waits for the owner.
  if (!columns.has("use_policy"))
    yield* sql`ALTER TABLE workbench_agent_secrets ADD COLUMN use_policy TEXT NOT NULL DEFAULT 'always'`;
  // Set when the owner revoked the saving agent's own access; null keeps today's behaviour.
  if (!columns.has("owner_revoked_at"))
    yield* sql`ALTER TABLE workbench_agent_secrets ADD COLUMN owner_revoked_at TEXT`;

  // Extra agents or projects that may use a secret.
  yield* sql`CREATE TABLE IF NOT EXISTS workbench_agent_secret_grants (
    id TEXT PRIMARY KEY NOT NULL,
    secret_id TEXT NOT NULL,
    grantee_kind TEXT NOT NULL,
    grantee_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS workbench_agent_secret_grants_unique
    ON workbench_agent_secret_grants (secret_id, grantee_kind, grantee_id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS workbench_agent_secret_grants_grantee
    ON workbench_agent_secret_grants (grantee_kind, grantee_id)`;

  // Every use, request and answer. Names and ids only.
  yield* sql`CREATE TABLE IF NOT EXISTS workbench_agent_secret_uses (
    id TEXT PRIMARY KEY NOT NULL,
    secret_id TEXT NOT NULL,
    secret_name TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    thread_id TEXT,
    outcome TEXT NOT NULL,
    via TEXT NOT NULL,
    purpose TEXT,
    created_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS workbench_agent_secret_uses_secret
    ON workbench_agent_secret_uses (secret_id, created_at)`;

  // "Ask each time" uses waiting for, or answered by, the owner.
  yield* sql`CREATE TABLE IF NOT EXISTS workbench_agent_secret_use_requests (
    id TEXT PRIMARY KEY NOT NULL,
    secret_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    purpose TEXT,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    resolved_at TEXT,
    consumed_at TEXT
  )`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS workbench_agent_secret_use_requests_pending
    ON workbench_agent_secret_use_requests (secret_id, agent_id, thread_id) WHERE status = 'pending'`;
  yield* sql`CREATE INDEX IF NOT EXISTS workbench_agent_secret_use_requests_lookup
    ON workbench_agent_secret_use_requests (secret_id, agent_id, thread_id, status)`;
  yield* sql`CREATE INDEX IF NOT EXISTS workbench_agent_secret_use_requests_status
    ON workbench_agent_secret_use_requests (status, created_at)`;

  // Spend approvals. Records the owner's answer only; nothing here can pay, and no card data is kept.
  yield* sql`CREATE TABLE IF NOT EXISTS workbench_spend_requests (
    id TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    amount TEXT NOT NULL,
    currency TEXT NOT NULL,
    payee TEXT NOT NULL,
    purpose TEXT NOT NULL,
    link TEXT,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    resolved_at TEXT,
    owner_note TEXT
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS workbench_spend_requests_status ON workbench_spend_requests (status, created_at)`;

  // An agent stopped at a sign-in, 2FA or CAPTCHA wall in its preview tab.
  yield* sql`CREATE TABLE IF NOT EXISTS workbench_sign_in_requests (
    id TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    url TEXT NOT NULL,
    host TEXT NOT NULL,
    tab_id TEXT,
    wall TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS workbench_sign_in_requests_status ON workbench_sign_in_requests (status, created_at)`;
});
