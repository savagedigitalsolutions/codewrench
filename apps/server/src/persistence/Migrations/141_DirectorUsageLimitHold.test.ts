import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("141_DirectorUsageLimitHold", (it) => {
  it.effect("adds usage_limit_hold defaulting to 0 and preserves existing director items", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 140 });
      yield* sql`
        INSERT INTO director_items (
          id, title, spec, acceptance_json, state, priority, origin,
          attempts, max_attempts, expected_minutes, hold_reason,
          cost_usd, created_at, updated_at, revision
        ) VALUES (
          'item_legacy', 'Legacy held item', 'Spec', '{"kind":"none"}', 'queued', 'normal', 'director',
          0, 3, 15, 'provider_limit',
          0, '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z', 1
        )
      `;
      yield* runMigrations({ toMigrationInclusive: 141 });

      const rows = yield* sql<{ id: string; hold_reason: string | null; usage_limit_hold: number }>`
        SELECT id, hold_reason, usage_limit_hold FROM director_items WHERE id = 'item_legacy'
      `;
      assert.deepStrictEqual(rows, [
        { id: "item_legacy", hold_reason: "provider_limit", usage_limit_hold: 0 },
      ]);
    }),
  );
});
