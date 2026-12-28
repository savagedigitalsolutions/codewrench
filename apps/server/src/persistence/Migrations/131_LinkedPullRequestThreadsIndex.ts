import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Trigger-maintained `(number, thread_id)` index table for `listLinkedPullRequestThreads`.
 *
 * `listLinkedPullRequestThreads` serves `pullRequests.linkedThreads` across both active and
 * archived threads (and legacy single-`linkedPullRequest` threads). Without this index table,
 * every RPC call executes two full `SCAN`s over `orchestration_v2_projection_threads` plus
 * `json_each(payload_json, '$.pullRequests')` across thousands of threads.
 *
 * Maintaining `(number, thread_id)` via SQLite triggers keeps every write path (projection
 * upserts, `ProjectionMaintenance.rebuild`, legacy imports, and direct SQL writes) in lockstep
 * while skipping trigger work on unrelated thread updates.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_projection_thread_pull_request_numbers (
      number INTEGER NOT NULL,
      thread_id TEXT NOT NULL,
      PRIMARY KEY (number, thread_id)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_thread_pull_request_numbers_thread_idx
    ON orchestration_v2_projection_thread_pull_request_numbers(thread_id)
  `;

  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_projection_thread_pr_numbers_ai`;
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_projection_thread_pr_numbers_au`;
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_projection_thread_pr_numbers_ad`;

  // Rebuild cleanly in case the lookup table already existed before this migration.
  yield* sql`DELETE FROM orchestration_v2_projection_thread_pull_request_numbers`;

  yield* sql`
    INSERT OR IGNORE INTO orchestration_v2_projection_thread_pull_request_numbers (
      number,
      thread_id
    )
    SELECT CAST(json_extract(link.value, '$.number') AS INTEGER), t.thread_id
    FROM orchestration_v2_projection_threads AS t
    JOIN json_each(
      CASE
        WHEN t.deleted_at IS NULL
          AND json_valid(t.payload_json)
          AND json_type(t.payload_json, '$.pullRequests') = 'array'
        THEN t.payload_json
        ELSE '{"pullRequests":[]}'
      END,
      '$.pullRequests'
    ) AS link
    WHERE t.deleted_at IS NULL
      AND CASE WHEN link.type = 'object'
        THEN json_type(link.value, '$.number') IN ('integer', 'real')
          AND json_extract(link.value, '$.number') =
            CAST(json_extract(link.value, '$.number') AS INTEGER)
          AND json_extract(link.value, '$.source') != 'stack-dismissed'
        ELSE 0 END
  `;

  yield* sql`
    INSERT OR IGNORE INTO orchestration_v2_projection_thread_pull_request_numbers (
      number,
      thread_id
    )
    SELECT CAST(json_extract(t.payload_json, '$.linkedPullRequest.number') AS INTEGER), t.thread_id
    FROM orchestration_v2_projection_threads AS t
    WHERE t.deleted_at IS NULL
      AND CASE WHEN json_valid(t.payload_json)
        THEN json_type(t.payload_json, '$.pullRequests') IS NULL
          AND json_type(t.payload_json, '$.linkedPullRequest') = 'object'
          AND json_type(t.payload_json, '$.linkedPullRequest.number') IN ('integer', 'real')
          AND json_extract(t.payload_json, '$.linkedPullRequest.number') =
            CAST(json_extract(t.payload_json, '$.linkedPullRequest.number') AS INTEGER)
        ELSE 0 END
  `;

  // Always clear stale rows for `NEW.thread_id` before inserting so `INSERT OR REPLACE` stays
  // consistent even when SQLite `recursive_triggers` is disabled.
  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_thread_pr_numbers_ai
    AFTER INSERT ON orchestration_v2_projection_threads
    BEGIN
      DELETE FROM orchestration_v2_projection_thread_pull_request_numbers
      WHERE thread_id = NEW.thread_id;

      INSERT OR IGNORE INTO orchestration_v2_projection_thread_pull_request_numbers (
        number,
        thread_id
      )
      SELECT CAST(json_extract(link.value, '$.number') AS INTEGER), NEW.thread_id
      FROM json_each(
        CASE
          WHEN NEW.deleted_at IS NULL
            AND json_valid(NEW.payload_json)
            AND json_type(NEW.payload_json, '$.pullRequests') = 'array'
          THEN NEW.payload_json
          ELSE '{"pullRequests":[]}'
        END,
        '$.pullRequests'
      ) AS link
      WHERE CASE WHEN link.type = 'object'
        THEN json_type(link.value, '$.number') IN ('integer', 'real')
          AND json_extract(link.value, '$.number') =
            CAST(json_extract(link.value, '$.number') AS INTEGER)
          AND json_extract(link.value, '$.source') != 'stack-dismissed'
        ELSE 0 END;

      INSERT OR IGNORE INTO orchestration_v2_projection_thread_pull_request_numbers (
        number,
        thread_id
      )
      SELECT CAST(json_extract(NEW.payload_json, '$.linkedPullRequest.number') AS INTEGER), NEW.thread_id
      WHERE NEW.deleted_at IS NULL
        AND CASE WHEN json_valid(NEW.payload_json)
          THEN json_type(NEW.payload_json, '$.pullRequests') IS NULL
            AND json_type(NEW.payload_json, '$.linkedPullRequest') = 'object'
            AND json_type(NEW.payload_json, '$.linkedPullRequest.number') IN ('integer', 'real')
            AND json_extract(NEW.payload_json, '$.linkedPullRequest.number') =
              CAST(json_extract(NEW.payload_json, '$.linkedPullRequest.number') AS INTEGER)
          ELSE 0 END;
    END
  `;

  // Guarded so frequent thread updates that do not change `thread_id`, `deleted_at`,
  // `$.pullRequests`, or `$.linkedPullRequest` avoid touching the index table.
  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_thread_pr_numbers_au
    AFTER UPDATE OF thread_id, deleted_at, payload_json
    ON orchestration_v2_projection_threads
    WHEN OLD.thread_id IS NOT NEW.thread_id
      OR (OLD.deleted_at IS NULL) IS NOT (NEW.deleted_at IS NULL)
      OR (CASE WHEN json_valid(OLD.payload_json) THEN json_type(OLD.payload_json, '$.pullRequests') END)
        IS NOT (CASE WHEN json_valid(NEW.payload_json) THEN json_type(NEW.payload_json, '$.pullRequests') END)
      OR (CASE WHEN json_valid(OLD.payload_json) THEN json_extract(OLD.payload_json, '$.pullRequests') END)
        IS NOT (CASE WHEN json_valid(NEW.payload_json) THEN json_extract(NEW.payload_json, '$.pullRequests') END)
      OR (CASE WHEN json_valid(OLD.payload_json) THEN json_type(OLD.payload_json, '$.linkedPullRequest') END)
        IS NOT (CASE WHEN json_valid(NEW.payload_json) THEN json_type(NEW.payload_json, '$.linkedPullRequest') END)
      OR (CASE WHEN json_valid(OLD.payload_json) THEN json_extract(OLD.payload_json, '$.linkedPullRequest') END)
        IS NOT (CASE WHEN json_valid(NEW.payload_json) THEN json_extract(NEW.payload_json, '$.linkedPullRequest') END)
    BEGIN
      DELETE FROM orchestration_v2_projection_thread_pull_request_numbers
      WHERE thread_id IN (OLD.thread_id, NEW.thread_id);

      INSERT OR IGNORE INTO orchestration_v2_projection_thread_pull_request_numbers (
        number,
        thread_id
      )
      SELECT CAST(json_extract(link.value, '$.number') AS INTEGER), NEW.thread_id
      FROM json_each(
        CASE
          WHEN NEW.deleted_at IS NULL
            AND json_valid(NEW.payload_json)
            AND json_type(NEW.payload_json, '$.pullRequests') = 'array'
          THEN NEW.payload_json
          ELSE '{"pullRequests":[]}'
        END,
        '$.pullRequests'
      ) AS link
      WHERE CASE WHEN link.type = 'object'
        THEN json_type(link.value, '$.number') IN ('integer', 'real')
          AND json_extract(link.value, '$.number') =
            CAST(json_extract(link.value, '$.number') AS INTEGER)
          AND json_extract(link.value, '$.source') != 'stack-dismissed'
        ELSE 0 END;

      INSERT OR IGNORE INTO orchestration_v2_projection_thread_pull_request_numbers (
        number,
        thread_id
      )
      SELECT CAST(json_extract(NEW.payload_json, '$.linkedPullRequest.number') AS INTEGER), NEW.thread_id
      WHERE NEW.deleted_at IS NULL
        AND CASE WHEN json_valid(NEW.payload_json)
          THEN json_type(NEW.payload_json, '$.pullRequests') IS NULL
            AND json_type(NEW.payload_json, '$.linkedPullRequest') = 'object'
            AND json_type(NEW.payload_json, '$.linkedPullRequest.number') IN ('integer', 'real')
            AND json_extract(NEW.payload_json, '$.linkedPullRequest.number') =
              CAST(json_extract(NEW.payload_json, '$.linkedPullRequest.number') AS INTEGER)
          ELSE 0 END;
    END
  `;

  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_thread_pr_numbers_ad
    AFTER DELETE ON orchestration_v2_projection_threads
    BEGIN
      DELETE FROM orchestration_v2_projection_thread_pull_request_numbers
      WHERE thread_id = OLD.thread_id;
    END
  `;
});
