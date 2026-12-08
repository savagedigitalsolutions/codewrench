import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";

it.effect("adds an empty requester and filing thread to existing items and leaves the rest", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 102 });
    yield* sql`INSERT INTO director_items ${sql.insert({
      id: "item_old",
      title: "Old work",
      spec: "Keep me as I am",
      acceptance_json: "[]",
      lane_agent_id: "team:sales",
      state: "queued",
      priority: "normal",
      origin: "director",
      max_attempts: 3,
      depends_on_json: "[]",
      expected_minutes: 30,
      created_at: "2026-11-01T00:00:00.000Z",
      updated_at: "2026-11-01T00:00:00.000Z",
    })}`;
    const before = (yield* sql`SELECT * FROM director_items`)[0];
    assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 103 }), [
      [103, "DirectorItemRequester"],
    ]);
    // A different statement: the client caches a prepared `SELECT *` with its old columns.
    const after = (yield* sql`SELECT * FROM director_items WHERE id = ${"item_old"}`)[0];
    assert.deepEqual(after, { ...before, requested_by_agent_id: null, created_by_thread_id: null });
    assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 103 }), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
