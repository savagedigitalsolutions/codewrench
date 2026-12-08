import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Standing rules (delegation memory) taught by Owner or recorded by the Director.
 * Scoped either board-wide (`scope = 'board'`, `lane_agent_id IS NULL`) or to a specific
 * department/agent lane (`scope = 'lane'`, `lane_agent_id = <agentId>`).
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS director_standing_rules (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL CHECK (scope IN ('board', 'lane')),
      lane_agent_id TEXT,
      category TEXT,
      rule_text TEXT NOT NULL,
      source_item_id TEXT,
      source_question TEXT,
      created_by TEXT NOT NULL DEFAULT 'owner',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_director_standing_rules_active_scope
    ON director_standing_rules (active, scope, lane_agent_id)
  `;
});
