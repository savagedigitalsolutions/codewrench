import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

const layer = it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" })));

layer("100_AuthSessionClientAppCommit", (it) => {
  it.effect("adds a nullable client build commit to auth sessions, once", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* runMigrations({ toMigrationInclusive: 99 });
      yield* runMigrations({ toMigrationInclusive: 100 });
      yield* runMigrations({ toMigrationInclusive: 100 });

      const columns = yield* sql<{ readonly name: string; readonly notnull: number }>`
        PRAGMA table_info(auth_sessions)
      `;
      const commit = columns.filter((column) => column.name === "client_app_commit");
      assert.equal(commit.length, 1);
      assert.equal(commit[0]?.notnull, 0);
    }),
  );
});
