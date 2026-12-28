import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";
import Migration0143 from "./143_DirectorReminders.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("143_DirectorReminders", (it) => {
  it.effect("adds its table and leaves the rest alone", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 142 });
      yield* sql`INSERT INTO workbench_push_devices (device_id, document, updated_at)
        VALUES ('phone', '{}', '2026-12-24T00:00:00.000Z')`;
      yield* runMigrations({ toMigrationInclusive: 143 });
      yield* sql`INSERT INTO director_reminders (id, text, due_at, created_at)
        VALUES ('one', 'call the florist', '2026-12-25T09:00:00.000Z', '2026-12-24T00:00:00.000Z')`;
      // Running the statements again must not fail or clear anything.
      yield* Migration0143;
      assert.deepStrictEqual(yield* sql`SELECT id, claimed_at FROM director_reminders`, [
        { id: "one", claimed_at: null },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT device_id FROM workbench_push_devices`, [
        { device_id: "phone" },
      ]);
    }),
  );
});
