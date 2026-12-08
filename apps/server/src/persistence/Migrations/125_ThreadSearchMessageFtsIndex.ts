import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Contentless FTS5 trigram index over searchable orchestration V2 messages
 * (finished user/assistant messages in non-deleted, non-subagent,
 * non-director-worker threads that are either active or archived user threads).
 *
 * Avoids scanning tens of thousands of scattered `payload_json` rows across
 * multi-gigabyte databases during `ThreadSearch.search`, while keeping the
 * index compact (~0.2% of DB size) and zero-cost during streaming deltas.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS orchestration_v2_projection_messages_fts USING fts5(
      text,
      content='',
      contentless_delete=1,
      tokenize='trigram'
    )
  `;

  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_projection_messages_fts_ai`;
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_projection_messages_fts_ad`;
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_projection_messages_fts_au`;
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_projection_threads_fts_ai`;
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_projection_threads_fts_ad`;
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_projection_threads_fts_eligible_on`;
  yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_projection_threads_fts_eligible_off`;

  // Rebuild cleanly in case the virtual table already existed before this migration.
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages_fts(
      orchestration_v2_projection_messages_fts
    ) VALUES ('delete-all')
  `;

  yield* sql`
    INSERT INTO orchestration_v2_projection_messages_fts(rowid, text)
    SELECT
      m.rowid,
      CAST(json_extract(m.payload_json, '$.text') AS TEXT)
    FROM orchestration_v2_projection_threads AS t
    INNER JOIN orchestration_v2_projection_messages AS m
      ON m.thread_id = t.thread_id
    WHERE t.deleted_at IS NULL
      AND t.thread_id NOT LIKE 'director-worker:%'
      AND (
        t.archived_at IS NULL
        OR coalesce(json_extract(t.payload_json, '$.createdBy'), 'user') = 'user'
      )
      AND coalesce(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
      AND m.streaming = 0
      AND m.role IN ('user', 'assistant')
      AND json_valid(m.payload_json)
      AND json_extract(m.payload_json, '$.text') IS NOT NULL
  `;

  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_messages_fts_ai
    AFTER INSERT ON orchestration_v2_projection_messages
    WHEN NEW.streaming = 0
      AND NEW.role IN ('user', 'assistant')
      AND NEW.thread_id NOT LIKE 'director-worker:%'
      AND json_valid(NEW.payload_json)
      AND json_extract(NEW.payload_json, '$.text') IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_threads AS t
        WHERE t.thread_id = NEW.thread_id
          AND t.deleted_at IS NULL
          AND (
            t.archived_at IS NULL
            OR coalesce(json_extract(t.payload_json, '$.createdBy'), 'user') = 'user'
          )
          AND coalesce(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
      )
    BEGIN
      INSERT INTO orchestration_v2_projection_messages_fts(rowid, text)
      VALUES (NEW.rowid, CAST(json_extract(NEW.payload_json, '$.text') AS TEXT));
    END
  `;

  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_messages_fts_ad
    AFTER DELETE ON orchestration_v2_projection_messages
    WHEN OLD.streaming = 0
      AND OLD.role IN ('user', 'assistant')
      AND OLD.thread_id NOT LIKE 'director-worker:%'
    BEGIN
      DELETE FROM orchestration_v2_projection_messages_fts WHERE rowid = OLD.rowid;
    END
  `;

  // Guarded so token-by-token streaming updates (OLD.streaming = 1 AND NEW.streaming = 1)
  // bypass FTS5 completely until the message finishes.
  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_messages_fts_au
    AFTER UPDATE OF thread_id, role, streaming, payload_json
    ON orchestration_v2_projection_messages
    WHEN (
        OLD.streaming = 0
        AND OLD.role IN ('user', 'assistant')
        AND OLD.thread_id NOT LIKE 'director-worker:%'
      )
      OR (
        NEW.streaming = 0
        AND NEW.role IN ('user', 'assistant')
        AND NEW.thread_id NOT LIKE 'director-worker:%'
      )
    BEGIN
      DELETE FROM orchestration_v2_projection_messages_fts WHERE rowid = OLD.rowid;
      INSERT INTO orchestration_v2_projection_messages_fts(rowid, text)
      SELECT NEW.rowid, CAST(json_extract(NEW.payload_json, '$.text') AS TEXT)
      WHERE NEW.streaming = 0
        AND NEW.role IN ('user', 'assistant')
        AND NEW.thread_id NOT LIKE 'director-worker:%'
        AND json_valid(NEW.payload_json)
        AND json_extract(NEW.payload_json, '$.text') IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM orchestration_v2_projection_threads AS t
          WHERE t.thread_id = NEW.thread_id
            AND t.deleted_at IS NULL
            AND (
              t.archived_at IS NULL
              OR coalesce(json_extract(t.payload_json, '$.createdBy'), 'user') = 'user'
            )
            AND coalesce(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
        );
    END
  `;

  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_threads_fts_ai
    AFTER INSERT ON orchestration_v2_projection_threads
    WHEN NEW.deleted_at IS NULL
      AND NEW.thread_id NOT LIKE 'director-worker:%'
      AND (
        NEW.archived_at IS NULL
        OR coalesce(json_extract(NEW.payload_json, '$.createdBy'), 'user') = 'user'
      )
      AND coalesce(json_extract(NEW.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
    BEGIN
      DELETE FROM orchestration_v2_projection_messages_fts
      WHERE rowid IN (
        SELECT rowid
        FROM orchestration_v2_projection_messages
        WHERE thread_id = NEW.thread_id
      );
      INSERT INTO orchestration_v2_projection_messages_fts(rowid, text)
      SELECT m.rowid, CAST(json_extract(m.payload_json, '$.text') AS TEXT)
      FROM orchestration_v2_projection_messages AS m
      WHERE m.thread_id = NEW.thread_id
        AND m.streaming = 0
        AND m.role IN ('user', 'assistant')
        AND json_valid(m.payload_json)
        AND json_extract(m.payload_json, '$.text') IS NOT NULL;
    END
  `;

  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_threads_fts_ad
    AFTER DELETE ON orchestration_v2_projection_threads
    BEGIN
      DELETE FROM orchestration_v2_projection_messages_fts
      WHERE rowid IN (
        SELECT rowid
        FROM orchestration_v2_projection_messages
        WHERE thread_id = OLD.thread_id
      );
    END
  `;

  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_threads_fts_eligible_on
    AFTER UPDATE OF deleted_at, archived_at, payload_json
    ON orchestration_v2_projection_threads
    WHEN NOT (
        OLD.deleted_at IS NULL
        AND OLD.thread_id NOT LIKE 'director-worker:%'
        AND (
          OLD.archived_at IS NULL
          OR coalesce(json_extract(OLD.payload_json, '$.createdBy'), 'user') = 'user'
        )
        AND coalesce(json_extract(OLD.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
      )
      AND (
        NEW.deleted_at IS NULL
        AND NEW.thread_id NOT LIKE 'director-worker:%'
        AND (
          NEW.archived_at IS NULL
          OR coalesce(json_extract(NEW.payload_json, '$.createdBy'), 'user') = 'user'
        )
        AND coalesce(json_extract(NEW.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
      )
    BEGIN
      DELETE FROM orchestration_v2_projection_messages_fts
      WHERE rowid IN (
        SELECT rowid
        FROM orchestration_v2_projection_messages
        WHERE thread_id = NEW.thread_id
      );
      INSERT INTO orchestration_v2_projection_messages_fts(rowid, text)
      SELECT m.rowid, CAST(json_extract(m.payload_json, '$.text') AS TEXT)
      FROM orchestration_v2_projection_messages AS m
      WHERE m.thread_id = NEW.thread_id
        AND m.streaming = 0
        AND m.role IN ('user', 'assistant')
        AND json_valid(m.payload_json)
        AND json_extract(m.payload_json, '$.text') IS NOT NULL;
    END
  `;

  yield* sql`
    CREATE TRIGGER orchestration_v2_projection_threads_fts_eligible_off
    AFTER UPDATE OF deleted_at, archived_at, payload_json
    ON orchestration_v2_projection_threads
    WHEN (
        OLD.deleted_at IS NULL
        AND OLD.thread_id NOT LIKE 'director-worker:%'
        AND (
          OLD.archived_at IS NULL
          OR coalesce(json_extract(OLD.payload_json, '$.createdBy'), 'user') = 'user'
        )
        AND coalesce(json_extract(OLD.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
      )
      AND NOT (
        NEW.deleted_at IS NULL
        AND NEW.thread_id NOT LIKE 'director-worker:%'
        AND (
          NEW.archived_at IS NULL
          OR coalesce(json_extract(NEW.payload_json, '$.createdBy'), 'user') = 'user'
        )
        AND coalesce(json_extract(NEW.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
      )
    BEGIN
      DELETE FROM orchestration_v2_projection_messages_fts
      WHERE rowid IN (
        SELECT rowid
        FROM orchestration_v2_projection_messages
        WHERE thread_id = NEW.thread_id
      );
    END
  `;
});
