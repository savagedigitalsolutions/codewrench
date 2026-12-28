import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";
import Migration0139 from "./139_DirectorRings.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("139_DirectorRings", (it) => {
  it.effect("adds its two tables and leaves notification registrations alone", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 138 });
      yield* sql`INSERT INTO workbench_push_devices (device_id, document, updated_at)
        VALUES ('phone', '{}', '2026-12-24T00:00:00.000Z')`;
      yield* runMigrations({ toMigrationInclusive: 139 });

      const insert = (id: string, environment: string) => sql`
        INSERT INTO workbench_call_devices (owner_hash, token, bundle_id, aps_environment, updated_at)
        VALUES (${id}, 'aa', 'app', ${environment}, '2026-12-24T00:00:00.000Z')`;
      yield* insert("phone", "production");
      assert.strictEqual((yield* Effect.exit(insert("other", "elsewhere")))._tag, "Failure");
      // Running the statements again must not fail or clear anything.
      yield* Migration0139;
      assert.deepStrictEqual(yield* sql`SELECT owner_hash FROM workbench_call_devices`, [
        { owner_hash: "phone" },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT device_id FROM workbench_push_devices`, [
        { device_id: "phone" },
      ]);
    }),
  );
});
