import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";

it.effect("adds the task completions table and changes nothing that exists", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 88 });
    yield* sql`INSERT INTO workbench_routing_outcome_evidence VALUES ('attempt', 'verified_success', 'evidence', '2026-10-24T00:00:00Z')`;
    const schemaBefore = yield* sql<{ readonly name: string; readonly sql: string | null }>`
      SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name
    `;

    assert.deepEqual(
      (yield* runMigrations({ toMigrationInclusive: 89 })).map(([id]) => id),
      [89],
    );

    const schemaAfter = yield* sql<{ readonly name: string; readonly sql: string | null }>`
      SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name
    `;
    const added = schemaAfter.filter(
      (entry) => !schemaBefore.some((before) => before.name === entry.name),
    );
    // Only the new table (its key index is internal); every earlier object is unchanged.
    assert.deepEqual(
      added.map((entry) => entry.name),
      ["workbench_task_completions"],
    );
    assert.deepEqual(
      schemaAfter.filter((entry) => schemaBefore.some((before) => before.name === entry.name)),
      schemaBefore,
    );
    assert.equal((yield* sql`SELECT * FROM workbench_routing_outcome_evidence`).length, 1);

    yield* sql`INSERT INTO workbench_task_completions (source_kind, source_id, completed_at) VALUES ('thread', 't1', '2026-10-24T01:00:00Z')`;
    const duplicate = yield* Effect.result(
      sql`INSERT INTO workbench_task_completions (source_kind, source_id) VALUES ('thread', 't1')`,
    );
    assert.equal(duplicate._tag, "Failure");
    assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 89 }), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
