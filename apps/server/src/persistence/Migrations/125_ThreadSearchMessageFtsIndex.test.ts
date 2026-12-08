import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(SqlitePersistenceMemory);

layer("125_ThreadSearchMessageFtsIndex", (it) => {
  it.effect("indexes searchable messages on migration and keeps FTS5 synced via triggers", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 124 });
      const sql = yield* SqlClient.SqlClient;

      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          payload_json, created_at, updated_at, archived_at, deleted_at
        ) VALUES
          ('thread:active', 'proj:1', 'Active', 'codex', 'full-access', 'default', '{"createdBy":"user"}', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', NULL, NULL),
          ('thread:archived-system', 'proj:1', 'System', 'codex', 'full-access', 'default', '{"createdBy":"system"}', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-01T00:01:00.000Z', NULL),
          ('director-worker:item:1', 'proj:1', 'Worker', 'codex', 'full-access', 'default', '{"createdBy":"system"}', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', NULL, NULL)
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES
          ('msg:active-1', 'thread:active', 'user', 0, '2026-12-01T00:00:01.000Z', '2026-12-01T00:00:01.000Z', '{"text":"preexisting alpha token"}'),
          ('msg:archived-sys', 'thread:archived-system', 'user', 0, '2026-12-01T00:00:02.000Z', '2026-12-01T00:00:02.000Z', '{"text":"archived alpha token"}'),
          ('msg:worker', 'director-worker:item:1', 'user', 0, '2026-12-01T00:00:03.000Z', '2026-12-01T00:00:03.000Z', '{"text":"worker alpha token"}')
      `;

      yield* runMigrations();

      const matchIds = (query: string) =>
        sql<{ readonly message_id: string }>`
          SELECT m.message_id
          FROM orchestration_v2_projection_messages_fts
          INNER JOIN orchestration_v2_projection_messages AS m
            ON m.rowid = orchestration_v2_projection_messages_fts.rowid
          WHERE orchestration_v2_projection_messages_fts MATCH ${query}
          ORDER BY m.message_id ASC
        `.pipe(Effect.map((rows) => rows.map((row) => row.message_id)));

      // Only the active eligible thread message is indexed on backfill.
      assert.deepStrictEqual(yield* matchIds('"alpha"'), ["msg:active-1"]);

      // Streaming inserts stay out of FTS5 until finalized to streaming = 0.
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES
          ('msg:stream', 'thread:active', 'assistant', 1, '2026-12-01T00:00:04.000Z', '2026-12-01T00:00:04.000Z', '{"text":"streaming bravo token"}')
      `;
      assert.deepStrictEqual(yield* matchIds('"bravo"'), []);

      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET streaming = 0, payload_json = '{"text":"finished bravo token"}'
        WHERE message_id = 'msg:stream'
      `;
      assert.deepStrictEqual(yield* matchIds('"bravo"'), ["msg:stream"]);

      // Unarchiving a system thread adds its messages; re-archiving removes them.
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET archived_at = NULL
        WHERE thread_id = 'thread:archived-system'
      `;
      assert.deepStrictEqual(yield* matchIds('"alpha"'), ["msg:active-1", "msg:archived-sys"]);

      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET archived_at = '2026-12-01T00:05:00.000Z'
        WHERE thread_id = 'thread:archived-system'
      `;
      assert.deepStrictEqual(yield* matchIds('"alpha"'), ["msg:active-1"]);

      // Deleting a message removes it from FTS5.
      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'msg:stream'`;
      assert.deepStrictEqual(yield* matchIds('"bravo"'), []);

      // Verify FTS5 internal integrity and query plan.
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages_fts(
          orchestration_v2_projection_messages_fts
        ) VALUES ('integrity-check')
      `;
      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT m.message_id
        FROM orchestration_v2_projection_messages_fts
        INNER JOIN orchestration_v2_projection_messages AS m
          ON m.rowid = orchestration_v2_projection_messages_fts.rowid
        WHERE orchestration_v2_projection_messages_fts MATCH '"alpha"'
      `;
      assert.ok(
        plan.some((row) =>
          row.detail.includes("orchestration_v2_projection_messages_fts VIRTUAL TABLE"),
        ),
        `Expected FTS5 virtual table scan, got: ${plan.map((r) => r.detail).join(" | ")}`,
      );
    }),
  );
});
