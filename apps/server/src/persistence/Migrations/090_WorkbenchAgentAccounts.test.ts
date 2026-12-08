import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { runMigrations } from "../Migrations.ts";

it.effect("adds the accounts tables, keeps existing secrets as they work today", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 89 });
    yield* sql`INSERT INTO workbench_agent_secrets
      (id, agent_id, name, label, kind, created_at, updated_at, last_used_at, allowed_origins)
      VALUES ('secret:1', 'agent-a', 'MISSIVE_API_KEY', 'Missive', 'api_key', '2026-10-01T00:00:00Z',
        '2026-10-01T00:00:00Z', NULL, '[]')`;
    const tablesBefore = yield* sql<{ readonly name: string; readonly sql: string | null }>`
      SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name
    `;

    assert.deepEqual(
      (yield* runMigrations({ toMigrationInclusive: 90 })).map(([id]) => id),
      [90],
    );

    const tablesAfter = yield* sql<{ readonly name: string; readonly sql: string | null }>`
      SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name
    `;
    assert.deepEqual(
      tablesAfter
        .filter((entry) => !tablesBefore.some((before) => before.name === entry.name))
        .map((entry) => entry.name),
      [
        "workbench_agent_secret_grants",
        "workbench_agent_secret_use_requests",
        "workbench_agent_secret_uses",
        "workbench_sign_in_requests",
        "workbench_spend_requests",
      ],
    );
    // Every earlier table other than the secrets table is untouched; that one only gains columns.
    assert.deepEqual(
      tablesAfter.filter(
        (entry) =>
          entry.name !== "workbench_agent_secrets" &&
          tablesBefore.some((before) => before.name === entry.name),
      ),
      tablesBefore.filter((entry) => entry.name !== "workbench_agent_secrets"),
    );
    const [secret] = yield* sql<{
      readonly name: string;
      readonly use_policy: string;
      readonly owner_revoked_at: string | null;
    }>`SELECT name, use_policy, owner_revoked_at FROM workbench_agent_secrets`;
    assert.deepEqual(secret, {
      name: "MISSIVE_API_KEY",
      use_policy: "always",
      owner_revoked_at: null,
    });
    // No new column is meant for a value.
    for (const table of tablesAfter.filter(
      (entry) =>
        entry.name.startsWith("workbench_agent_secret") || entry.name.startsWith("workbench_s"),
    )) {
      assert.notMatch(table.sql ?? "", /\bvalue\b/i, table.name);
    }
    assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 90 }), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
