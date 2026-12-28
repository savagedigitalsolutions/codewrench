import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

const pendingSubagentPredicate = (
  threadIdExpr: string,
  payloadExpr: string,
  deletedAtExpr: string,
) => `
  ${deletedAtExpr} IS NULL
  AND CASE WHEN json_valid(${payloadExpr}) THEN
    json_extract(${payloadExpr}, '$.lineage.relationshipToParent') = 'subagent'
    AND json_extract(${payloadExpr}, '$.lineage.parentThreadId') IS NOT NULL
    AND json_extract(${payloadExpr}, '$.forkedFrom.type') = 'node'
    AND (
      SELECT status
      FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadIdExpr}
      ORDER BY ordinal DESC
      LIMIT 1
    ) IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
    AND (
      NOT EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_context_transfers
        WHERE source_thread_id = ${threadIdExpr}
          AND target_thread_id = json_extract(${payloadExpr}, '$.lineage.parentThreadId')
          AND type = 'subagent_result'
      )
      OR EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_messages AS message
        JOIN orchestration_v2_projection_runs AS run
          ON run.run_id = message.run_id
          AND run.thread_id = ${threadIdExpr}
        WHERE message.thread_id = ${threadIdExpr}
          AND CASE WHEN json_valid(message.payload_json)
            THEN json_type(message.payload_json, '$.delegatedFollowup') = 'object'
            ELSE 0 END
          AND run.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
          AND NOT EXISTS (
            SELECT 1
            FROM orchestration_v2_projection_context_transfers AS transfer
            WHERE transfer.source_thread_id = ${threadIdExpr}
              AND transfer.type = 'subagent_result'
              AND CASE WHEN json_valid(transfer.payload_json)
                THEN json_extract(transfer.payload_json, '$.sourcePoint.runId') = run.run_id
                ELSE 0 END
          )
      )
    )
  ELSE 0 END
`;

const refreshSingleThreadSql = (threadIdExpr: string) => `
  DELETE FROM orchestration_v2_projection_pending_subagent_results
  WHERE thread_id = ${threadIdExpr};

  INSERT OR IGNORE INTO orchestration_v2_projection_pending_subagent_results (thread_id)
  SELECT child.thread_id
  FROM orchestration_v2_projection_threads AS child
  WHERE child.thread_id = ${threadIdExpr}
    AND ${pendingSubagentPredicate("child.thread_id", "child.payload_json", "child.deleted_at")};
`;

const refreshTwoThreadsSql = (oldExpr: string, newExpr: string) => `
  DELETE FROM orchestration_v2_projection_pending_subagent_results
  WHERE thread_id IN (${oldExpr}, ${newExpr});

  INSERT OR IGNORE INTO orchestration_v2_projection_pending_subagent_results (thread_id)
  SELECT child.thread_id
  FROM orchestration_v2_projection_threads AS child
  WHERE child.thread_id IN (${oldExpr}, ${newExpr})
    AND ${pendingSubagentPredicate("child.thread_id", "child.payload_json", "child.deleted_at")};
`;

const TRIGGER_NAMES = [
  "orchestration_v2_projection_pending_subagent_results_threads_ai",
  "orchestration_v2_projection_pending_subagent_results_threads_au",
  "orchestration_v2_projection_pending_subagent_results_threads_ad",
  "orchestration_v2_projection_pending_subagent_results_runs_ai",
  "orchestration_v2_projection_pending_subagent_results_runs_au",
  "orchestration_v2_projection_pending_subagent_results_runs_ad",
  "orchestration_v2_projection_pending_subagent_results_transfers_ai",
  "orchestration_v2_projection_pending_subagent_results_transfers_au",
  "orchestration_v2_projection_pending_subagent_results_transfers_ad",
  "orchestration_v2_projection_pending_subagent_results_messages_ai",
  "orchestration_v2_projection_pending_subagent_results_messages_au",
  "orchestration_v2_projection_pending_subagent_results_messages_ad",
] as const;

/**
 * Trigger-maintained index table of subagent child threads awaiting startup result recovery.
 *
 * `ProjectionStore.getRecoveryThreadIds("subagent-results")` previously scanned every row of
 * `orchestration_v2_projection_threads` (evaluating `json_valid` / `json_extract` and three
 * correlated subqueries across thousands of historical subagents), costing hundreds of
 * milliseconds during startup recovery even when zero subagents needed recovery.
 *
 * Maintaining the exact pending set via triggers on `threads`, `runs`, `context_transfers`,
 * and `messages` keeps every write path (`ProjectionStore.apply`, `ProjectionMaintenance.rebuild`,
 * legacy imports, and direct SQL writes) consistent while letting recovery read only pending rows.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_projection_pending_subagent_results (
      thread_id TEXT PRIMARY KEY
    ) WITHOUT ROWID
  `;

  for (const triggerName of TRIGGER_NAMES) {
    yield* sql.unsafe(`DROP TRIGGER IF EXISTS ${triggerName}`);
  }

  // Rebuild cleanly in case the lookup table already existed before this migration.
  yield* sql`DELETE FROM orchestration_v2_projection_pending_subagent_results`;

  yield* sql.unsafe(`
    INSERT OR IGNORE INTO orchestration_v2_projection_pending_subagent_results (thread_id)
    SELECT child.thread_id
    FROM orchestration_v2_projection_threads AS child
    WHERE ${pendingSubagentPredicate("child.thread_id", "child.payload_json", "child.deleted_at")}
  `);

  // Always clear stale rows for `NEW.thread_id` before inserting so `INSERT OR REPLACE` stays
  // consistent even when SQLite `recursive_triggers` is disabled.
  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_pending_subagent_results_threads_ai
    AFTER INSERT ON orchestration_v2_projection_threads
    BEGIN
      DELETE FROM orchestration_v2_projection_pending_subagent_results
      WHERE thread_id = NEW.thread_id;

      INSERT OR IGNORE INTO orchestration_v2_projection_pending_subagent_results (thread_id)
      SELECT NEW.thread_id
      WHERE ${pendingSubagentPredicate("NEW.thread_id", "NEW.payload_json", "NEW.deleted_at")};
    END
  `);

  // Guarded so frequent thread metadata/timestamp updates skip work when lineage, fork origin,
  // and deletion state are unchanged.
  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_pending_subagent_results_threads_au
    AFTER UPDATE OF thread_id, deleted_at, payload_json
    ON orchestration_v2_projection_threads
    WHEN OLD.thread_id IS NOT NEW.thread_id
      OR (OLD.deleted_at IS NULL) IS NOT (NEW.deleted_at IS NULL)
      OR (CASE WHEN json_valid(OLD.payload_json)
        THEN json_extract(OLD.payload_json, '$.lineage.relationshipToParent') END)
        IS NOT (CASE WHEN json_valid(NEW.payload_json)
        THEN json_extract(NEW.payload_json, '$.lineage.relationshipToParent') END)
      OR (CASE WHEN json_valid(OLD.payload_json)
        THEN json_extract(OLD.payload_json, '$.lineage.parentThreadId') END)
        IS NOT (CASE WHEN json_valid(NEW.payload_json)
        THEN json_extract(NEW.payload_json, '$.lineage.parentThreadId') END)
      OR (CASE WHEN json_valid(OLD.payload_json)
        THEN json_extract(OLD.payload_json, '$.forkedFrom.type') END)
        IS NOT (CASE WHEN json_valid(NEW.payload_json)
        THEN json_extract(NEW.payload_json, '$.forkedFrom.type') END)
    BEGIN
      DELETE FROM orchestration_v2_projection_pending_subagent_results
      WHERE thread_id IN (OLD.thread_id, NEW.thread_id);

      INSERT OR IGNORE INTO orchestration_v2_projection_pending_subagent_results (thread_id)
      SELECT NEW.thread_id
      WHERE ${pendingSubagentPredicate("NEW.thread_id", "NEW.payload_json", "NEW.deleted_at")};
    END
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_pending_subagent_results_threads_ad
    AFTER DELETE ON orchestration_v2_projection_threads
    BEGIN
      DELETE FROM orchestration_v2_projection_pending_subagent_results
      WHERE thread_id = OLD.thread_id;
    END
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_pending_subagent_results_runs_ai
    AFTER INSERT ON orchestration_v2_projection_runs
    BEGIN
      ${refreshSingleThreadSql("NEW.thread_id")}
    END
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_pending_subagent_results_runs_au
    AFTER UPDATE OF run_id, thread_id, ordinal, status
    ON orchestration_v2_projection_runs
    WHEN OLD.run_id IS NOT NEW.run_id
      OR OLD.thread_id IS NOT NEW.thread_id
      OR OLD.ordinal IS NOT NEW.ordinal
      OR OLD.status IS NOT NEW.status
    BEGIN
      ${refreshTwoThreadsSql("OLD.thread_id", "NEW.thread_id")}
    END
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_pending_subagent_results_runs_ad
    AFTER DELETE ON orchestration_v2_projection_runs
    BEGIN
      ${refreshSingleThreadSql("OLD.thread_id")}
    END
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_pending_subagent_results_transfers_ai
    AFTER INSERT ON orchestration_v2_projection_context_transfers
    BEGIN
      ${refreshSingleThreadSql("NEW.source_thread_id")}
    END
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_pending_subagent_results_transfers_au
    AFTER UPDATE OF source_thread_id, target_thread_id, type, payload_json
    ON orchestration_v2_projection_context_transfers
    WHEN (OLD.type = 'subagent_result' OR NEW.type = 'subagent_result')
      AND (
        OLD.source_thread_id IS NOT NEW.source_thread_id
        OR OLD.target_thread_id IS NOT NEW.target_thread_id
        OR OLD.type IS NOT NEW.type
        OR (CASE WHEN json_valid(OLD.payload_json)
          THEN json_extract(OLD.payload_json, '$.sourcePoint.runId') END)
          IS NOT (CASE WHEN json_valid(NEW.payload_json)
          THEN json_extract(NEW.payload_json, '$.sourcePoint.runId') END)
      )
    BEGIN
      ${refreshTwoThreadsSql("OLD.source_thread_id", "NEW.source_thread_id")}
    END
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_pending_subagent_results_transfers_ad
    AFTER DELETE ON orchestration_v2_projection_context_transfers
    WHEN OLD.type = 'subagent_result'
    BEGIN
      ${refreshSingleThreadSql("OLD.source_thread_id")}
    END
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_pending_subagent_results_messages_ai
    AFTER INSERT ON orchestration_v2_projection_messages
    WHEN CASE WHEN json_valid(NEW.payload_json)
      THEN json_type(NEW.payload_json, '$.delegatedFollowup') = 'object'
      ELSE 0 END
    BEGIN
      ${refreshSingleThreadSql("NEW.thread_id")}
    END
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_pending_subagent_results_messages_au
    AFTER UPDATE OF thread_id, run_id, payload_json
    ON orchestration_v2_projection_messages
    WHEN (
        (CASE WHEN json_valid(OLD.payload_json)
          THEN json_type(OLD.payload_json, '$.delegatedFollowup') = 'object'
          ELSE 0 END)
        OR (CASE WHEN json_valid(NEW.payload_json)
          THEN json_type(NEW.payload_json, '$.delegatedFollowup') = 'object'
          ELSE 0 END)
      )
      AND (
        OLD.thread_id IS NOT NEW.thread_id
        OR OLD.run_id IS NOT NEW.run_id
        OR (CASE WHEN json_valid(OLD.payload_json)
          THEN json_type(OLD.payload_json, '$.delegatedFollowup') = 'object'
          ELSE 0 END)
          IS NOT (CASE WHEN json_valid(NEW.payload_json)
          THEN json_type(NEW.payload_json, '$.delegatedFollowup') = 'object'
          ELSE 0 END)
      )
    BEGIN
      ${refreshTwoThreadsSql("OLD.thread_id", "NEW.thread_id")}
    END
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_pending_subagent_results_messages_ad
    AFTER DELETE ON orchestration_v2_projection_messages
    WHEN CASE WHEN json_valid(OLD.payload_json)
      THEN json_type(OLD.payload_json, '$.delegatedFollowup') = 'object'
      ELSE 0 END
    BEGIN
      ${refreshSingleThreadSql("OLD.thread_id")}
    END
  `);
});
