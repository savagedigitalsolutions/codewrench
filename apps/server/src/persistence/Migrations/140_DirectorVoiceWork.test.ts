import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";
import Migration0140 from "./140_DirectorVoiceWork.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("140_DirectorVoiceWork", (it) => {
  it.effect("adds its table and leaves the rest alone", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 139 });
      yield* sql`INSERT INTO workbench_push_devices (device_id, document, updated_at)
        VALUES ('phone', '{}', '2026-12-24T00:00:00.000Z')`;
      yield* runMigrations({ toMigrationInclusive: 140 });

      const insert = (id: string, state: string) => sql`
        INSERT INTO director_voice_work
          (id, call_id, kind, thread_id, run_id, title, state, created_at, updated_at)
        VALUES (${id}, 'call', 'session', 'thread', 'run', 'Fix the page', ${state},
          '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`;
      yield* insert("work", "open");
      assert.strictEqual((yield* Effect.exit(insert("other", "elsewhere")))._tag, "Failure");
      // Running the statements again must not fail or clear anything.
      yield* Migration0140;
      assert.deepStrictEqual(yield* sql`SELECT id FROM director_voice_work`, [{ id: "work" }]);
      assert.deepStrictEqual(yield* sql`SELECT device_id FROM workbench_push_devices`, [
        { device_id: "phone" },
      ]);
    }),
  );
});
