import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

const TRIGGER_NAMES = [
  "orchestration_v2_projection_thread_item_counts_items_ai",
  "orchestration_v2_projection_thread_item_counts_items_ad",
  "orchestration_v2_projection_thread_item_counts_items_au",
  "orchestration_v2_projection_thread_item_counts_runs_ai",
  "orchestration_v2_projection_thread_item_counts_runs_au",
  "orchestration_v2_projection_thread_item_counts_runs_ad",
] as const;

const isRolledBackRunSql = (threadIdExpr: string, runIdExpr: string) => `
  CASE
    WHEN ${runIdExpr} IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_runs r
        WHERE r.thread_id = ${threadIdExpr}
          AND r.run_id = ${runIdExpr}
          AND r.status = 'rolled_back'
      )
    THEN 1
    ELSE 0
  END
`;

const recomputeRolledBackCountSql = (threadIdExpr: string) => `
  SELECT COUNT(*)
  FROM orchestration_v2_projection_runs r
  CROSS JOIN orchestration_v2_projection_turn_items i
    ON i.thread_id = r.thread_id AND i.run_id = r.run_id
  WHERE r.thread_id = ${threadIdExpr}
    AND r.status = 'rolled_back'
`;

/**
 * Trigger-maintained per-thread turn item counter lookup and indexed archive
 * filter support for `ProjectionStore.selectShellThreadRowsQuery`.
 *
 * `selectShellThreadRowsQuery` previously executed correlated `COUNT(*)` scans
 * over `orchestration_v2_projection_turn_items` for every active or archived
 * thread, scanning hundreds of thousands of index entries on every shell load
 * and rebuild. It also filtered active/archived threads via
 * `json_extract(t.payload_json, '$.archivedAt')` instead of the indexed
 * `t.archived_at` column.
 *
 * Maintaining `(total_count, runless_count, rolled_back_count)` per thread in
 * a compact `WITHOUT ROWID` lookup table via SQLite triggers on `turn_items`
 * and `runs` keeps every write path (`ProjectionStore.apply`,
 * `ProjectionMaintenance.rebuild`, legacy imports, and direct SQL writes) in
 * exact parity while replacing correlated `turn_items` scans with a single
 * primary-key lookup per thread.
 *
 * Note: `turn_items` triggers use O(1) incremental updates assuming standard
 * `INSERT` / `INSERT ... ON CONFLICT DO UPDATE` / `UPDATE` / `DELETE` writes
 * (not `INSERT OR REPLACE` overwriting an existing `turn_item_id` with
 * `recursive_triggers = OFF`).
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_projection_thread_item_counts (
      thread_id TEXT PRIMARY KEY,
      total_count INTEGER NOT NULL DEFAULT 0,
      runless_count INTEGER NOT NULL DEFAULT 0,
      rolled_back_count INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID
  `;

  for (const triggerName of TRIGGER_NAMES) {
    yield* sql.unsafe(`DROP TRIGGER IF EXISTS ${triggerName}`);
  }

  // Rebuild cleanly in case the lookup table already existed before this migration.
  yield* sql`DELETE FROM orchestration_v2_projection_thread_item_counts`;

  yield* sql`
    INSERT INTO orchestration_v2_projection_thread_item_counts (
      thread_id,
      total_count,
      runless_count,
      rolled_back_count
    )
    SELECT
      i.thread_id,
      COUNT(*) AS total_count,
      SUM(CASE WHEN i.run_id IS NULL THEN 1 ELSE 0 END) AS runless_count,
      COALESCE(
        (
          SELECT COUNT(*)
          FROM orchestration_v2_projection_runs r
          CROSS JOIN orchestration_v2_projection_turn_items ri
            ON ri.thread_id = r.thread_id AND ri.run_id = r.run_id
          WHERE r.thread_id = i.thread_id
            AND r.status = 'rolled_back'
        ),
        0
      ) AS rolled_back_count
    FROM orchestration_v2_projection_turn_items i
    GROUP BY i.thread_id
  `;

  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_thread_item_counts_items_ai
    AFTER INSERT ON orchestration_v2_projection_turn_items
    BEGIN
      INSERT INTO orchestration_v2_projection_thread_item_counts (
        thread_id,
        total_count,
        runless_count,
        rolled_back_count
      )
      VALUES (
        NEW.thread_id,
        1,
        CASE WHEN NEW.run_id IS NULL THEN 1 ELSE 0 END,
        ${isRolledBackRunSql("NEW.thread_id", "NEW.run_id")}
      )
      ON CONFLICT(thread_id) DO UPDATE SET
        total_count = total_count + 1,
        runless_count = runless_count + excluded.runless_count,
        rolled_back_count = rolled_back_count + excluded.rolled_back_count;
    END
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_thread_item_counts_items_ad
    AFTER DELETE ON orchestration_v2_projection_turn_items
    BEGIN
      UPDATE orchestration_v2_projection_thread_item_counts
      SET
        total_count = total_count - 1,
        runless_count = runless_count - CASE WHEN OLD.run_id IS NULL THEN 1 ELSE 0 END,
        rolled_back_count = rolled_back_count - ${isRolledBackRunSql("OLD.thread_id", "OLD.run_id")}
      WHERE thread_id = OLD.thread_id;

      DELETE FROM orchestration_v2_projection_thread_item_counts
      WHERE thread_id = OLD.thread_id
        AND total_count <= 0;
    END
  `);

  // Guarded so frequent streaming updates that leave `thread_id` and `run_id`
  // unchanged skip trigger work completely.
  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_thread_item_counts_items_au
    AFTER UPDATE OF thread_id, run_id
    ON orchestration_v2_projection_turn_items
    WHEN OLD.thread_id IS NOT NEW.thread_id
      OR OLD.run_id IS NOT NEW.run_id
    BEGIN
      INSERT INTO orchestration_v2_projection_thread_item_counts (
        thread_id,
        total_count,
        runless_count,
        rolled_back_count
      )
      VALUES (
        NEW.thread_id,
        1,
        CASE WHEN NEW.run_id IS NULL THEN 1 ELSE 0 END,
        ${isRolledBackRunSql("NEW.thread_id", "NEW.run_id")}
      )
      ON CONFLICT(thread_id) DO UPDATE SET
        total_count = total_count + 1,
        runless_count = runless_count + excluded.runless_count,
        rolled_back_count = rolled_back_count + excluded.rolled_back_count;

      UPDATE orchestration_v2_projection_thread_item_counts
      SET
        total_count = total_count - 1,
        runless_count = runless_count - CASE WHEN OLD.run_id IS NULL THEN 1 ELSE 0 END,
        rolled_back_count = rolled_back_count - ${isRolledBackRunSql("OLD.thread_id", "OLD.run_id")}
      WHERE thread_id = OLD.thread_id;

      DELETE FROM orchestration_v2_projection_thread_item_counts
      WHERE thread_id = OLD.thread_id
        AND total_count <= 0;
    END
  `);

  // Refresh `rolled_back_count` when a rolled-back run is inserted (or when
  // `INSERT OR REPLACE` replaces a previously rolled-back run on a thread with
  // non-zero `rolled_back_count`).
  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_thread_item_counts_runs_ai
    AFTER INSERT ON orchestration_v2_projection_runs
    WHEN NEW.status = 'rolled_back'
      OR EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_thread_item_counts c
        WHERE c.thread_id = NEW.thread_id
          AND c.rolled_back_count > 0
      )
    BEGIN
      UPDATE orchestration_v2_projection_thread_item_counts
      SET rolled_back_count = (${recomputeRolledBackCountSql("NEW.thread_id")})
      WHERE thread_id = NEW.thread_id;
    END
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_thread_item_counts_runs_au
    AFTER UPDATE OF thread_id, run_id, status
    ON orchestration_v2_projection_runs
    WHEN (OLD.status = 'rolled_back' OR NEW.status = 'rolled_back')
      AND (
        OLD.status IS NOT NEW.status
        OR OLD.thread_id IS NOT NEW.thread_id
        OR OLD.run_id IS NOT NEW.run_id
      )
    BEGIN
      UPDATE orchestration_v2_projection_thread_item_counts
      SET rolled_back_count = (
        ${recomputeRolledBackCountSql("orchestration_v2_projection_thread_item_counts.thread_id")}
      )
      WHERE thread_id IN (OLD.thread_id, NEW.thread_id);
    END
  `);

  yield* sql.unsafe(`
    CREATE TRIGGER orchestration_v2_projection_thread_item_counts_runs_ad
    AFTER DELETE ON orchestration_v2_projection_runs
    WHEN OLD.status = 'rolled_back'
    BEGIN
      UPDATE orchestration_v2_projection_thread_item_counts
      SET rolled_back_count = (${recomputeRolledBackCountSql("OLD.thread_id")})
      WHERE thread_id = OLD.thread_id;
    END
  `);
});
