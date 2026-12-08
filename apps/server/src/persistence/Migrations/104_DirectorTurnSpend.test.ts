import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";

it.effect("adds a turn ledger with one row per run and leaves item spend alone", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 103 });
    const spendBefore = yield* sql`SELECT * FROM director_spend`;
    assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 104 }), [
      [104, "DirectorTurnSpend"],
    ]);
    const row = {
      run_id: "run-1",
      at: "2026-11-17T10:00:00.000Z",
      agent_id: "team:sales",
      thread_id: "thread-1",
      kind: "goal",
      usd: 0.25,
    };
    yield* sql`INSERT INTO director_turn_spend ${sql.insert(row)}`;
    assert.deepEqual(yield* sql`SELECT * FROM director_turn_spend`, [row]);
    // A run is charged once; an unknown kind or a negative cost is refused.
    const duplicate = yield* Effect.result(sql`INSERT INTO director_turn_spend ${sql.insert(row)}`);
    assert.isTrue(duplicate._tag === "Failure");
    const badKind = yield* Effect.result(
      sql`INSERT INTO director_turn_spend ${sql.insert({ ...row, run_id: "run-2", kind: "item" })}`,
    );
    assert.isTrue(badKind._tag === "Failure");
    assert.deepEqual(yield* sql`SELECT * FROM director_spend`, spendBefore);
    assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 104 }), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
