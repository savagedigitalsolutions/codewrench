import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";

it.effect("creates the Director 2.0 board and keeps its timeline append-only", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 92 });
    assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 96 }), [
      [93, "DirectorInitiatives"],
      [94, "DirectorItems"],
      [95, "DirectorLanes"],
      [96, "DirectorEvents"],
    ]);
    const board = yield* sql<{
      paused: number;
      global_concurrency: number;
      host_memory_admission_percent: number;
    }>`SELECT paused, global_concurrency, host_memory_admission_percent FROM director_board`;
    assert.deepEqual(board, [
      { paused: 0, global_concurrency: 4, host_memory_admission_percent: 85 },
    ]);
    // The old Director's tables are deprecated, not dropped.
    const old = yield* sql<{
      name: string;
    }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'agent_director%' ORDER BY name`;
    assert.equal(old.length, 3);

    yield* sql`INSERT INTO director_events (at, kind, actor, summary) VALUES ('2026-10-30T00:00:00.000Z', 'kernel.wake', 'kernel', 'Heartbeat')`;
    // The triggers abort both statements, so the row survives unchanged.
    yield* sql`UPDATE director_events SET summary = 'changed'`.pipe(Effect.flip);
    yield* sql`DELETE FROM director_events`.pipe(Effect.flip);
    const rows = yield* sql<{ summary: string }>`SELECT summary FROM director_events`;
    assert.deepEqual(rows, [{ summary: "Heartbeat" }]);

    const badState =
      yield* sql`INSERT INTO director_items (id, title, spec, state, priority, origin, created_at, updated_at) VALUES ('x', 't', 's', 'uncertain', 'normal', 'owner', 'a', 'a')`.pipe(
        Effect.flip,
      );
    assert.ok(badState);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
