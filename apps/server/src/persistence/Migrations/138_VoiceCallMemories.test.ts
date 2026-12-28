import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";
import Migration0138 from "./138_VoiceCallMemories.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("138_VoiceCallMemories", (it) => {
  it.effect("adds the notes table, keeps existing rows and refuses an unknown kind", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 137 });
      yield* sql`CREATE TABLE untouched (value TEXT NOT NULL)`;
      yield* sql`INSERT INTO untouched VALUES ('kept')`;
      yield* runMigrations({ toMigrationInclusive: 138 });

      const insert = (id: string, kind: string) => sql`
        INSERT INTO voice_call_memories (id, call_id, kind, text, said_at, created_at)
        VALUES (${id}, 'call-1', ${kind}, 'Use the blue header.',
          '2026-12-22T15:00:00.000Z', '2026-12-22T15:05:00.000Z')
      `;
      yield* insert("note-1", "decision");
      assert.strictEqual((yield* Effect.exit(insert("note-2", "instruction")))._tag, "Failure");
      // Running the statements again must not fail or clear anything.
      yield* Migration0138;
      assert.deepStrictEqual(yield* sql`SELECT id, kind FROM voice_call_memories`, [
        { id: "note-1", kind: "decision" },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT value FROM untouched`, [{ value: "kept" }]);
    }),
  );
});
