import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Deduplicate `(number, thread_id)` rows in the Migration 131 pull-request index triggers.
 *
 * `ProjectionStore` persists thread mutations via
 * `INSERT INTO orchestration_v2_projection_threads ... ON CONFLICT(thread_id) DO UPDATE`.
 * Inside triggers fired by an UPSERT statement, SQLite overrides `INSERT OR IGNORE` with
 * `ABORT`, so a multi-repo thread linking two pull requests that share the same PR number
 * (for example, `#1719` in two repositories) previously crashed with:
 * `UNIQUE constraint failed: orchestration_v2_projection_thread_pull_request_numbers.number,
 * orchestration_v2_projection_thread_pull_request_numbers.thread_id`.
 *
 * Recreating the `AFTER INSERT` and `AFTER UPDATE` triggers with `SELECT DISTINCT` prevents
 * duplicate `(number, NEW.thread_id)` pairs from ever being emitted while preserving every
 * Migration 131 filter and guard.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_projection_thread_pr_numbers_ai`;
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_projection_thread_pr_numbers_au`;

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
      SELECT DISTINCT CAST(json_extract(link.value, '$.number') AS INTEGER), NEW.thread_id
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
      SELECT DISTINCT CAST(json_extract(link.value, '$.number') AS INTEGER), NEW.thread_id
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
});
