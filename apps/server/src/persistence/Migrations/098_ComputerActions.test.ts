import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.effect("records actions and refuses to rewrite or delete them", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* sql`INSERT INTO computer_actions
        (agent_id, computer_id, action, detail_json, outcome, created_at)
        VALUES ('agent-1', 'agent-1', 'left_click', '{"at":{"x":1,"y":2}}', 'done', '2026-10-30T00:00:00Z')`;
    const rows = yield* sql<{ action: string }>`SELECT action FROM computer_actions`;
    assert.deepStrictEqual(
      rows.map((row) => row.action),
      ["left_click"],
    );

    const update = yield* Effect.exit(sql`UPDATE computer_actions SET outcome = 'changed'`);
    assert.strictEqual(update._tag, "Failure");
    const remove = yield* Effect.exit(sql`DELETE FROM computer_actions`);
    assert.strictEqual(remove._tag, "Failure");
    const after = yield* sql<{ outcome: string }>`SELECT outcome FROM computer_actions`;
    assert.deepStrictEqual(
      after.map((row) => row.outcome),
      ["done"],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
