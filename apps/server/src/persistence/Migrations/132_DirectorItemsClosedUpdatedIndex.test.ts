import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(SqlitePersistenceMemory);

layer("132_DirectorItemsClosedUpdatedIndex", (it) => {
  it.effect(
    "creates director_items_closed_updated partial index and serves closed board reads without temp B-tree sort or table scan",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 132 });

        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name
          FROM sqlite_master
          WHERE type = 'index'
            AND name = 'director_items_closed_updated'
        `;
        assert.deepStrictEqual(
          indexes.map((row) => row.name),
          ["director_items_closed_updated"],
        );

        // Seed closed and open rows mirroring production skew (mostly closed).
        yield* sql.withTransaction(
          Effect.gen(function* () {
            for (let i = 0; i < 120; i += 1) {
              const state = i < 95 ? "done" : i < 108 ? "cancelled" : i < 114 ? "failed" : "queued";
              const minute = String(Math.floor(i / 60)).padStart(2, "0");
              const second = String(i % 60).padStart(2, "0");
              const updatedAt = `2026-12-10T00:${minute}:${second}.000Z`;
              yield* sql`
                INSERT INTO director_items (
                  id, title, spec, state, priority, origin, created_at, updated_at
                ) VALUES (
                  ${`item-${i}`}, ${`Item ${i}`}, 'Spec', ${state}, 'normal', 'director',
                  ${updatedAt}, ${updatedAt}
                )
              `;
            }
          }),
        );

        const assertIndexedPlan = Effect.gen(function* () {
          const plan = yield* sql<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT *
            FROM director_items INDEXED BY director_items_closed_updated
            WHERE state IN ('done', 'failed', 'cancelled')
            ORDER BY updated_at DESC
            LIMIT 50
          `;
          const details = plan.map((row) => row.detail).join(" | ");
          assert.isTrue(
            details.includes("USING INDEX director_items_closed_updated"),
            `Expected query to use director_items_closed_updated partial index, got: ${details}`,
          );
          assert.isFalse(
            details.includes("USE TEMP B-TREE FOR ORDER BY"),
            `Expected query to avoid temp B-tree sort, got: ${details}`,
          );
          assert.isFalse(
            /\bSCAN director_items\b(?! USING INDEX director_items_closed_updated)/.test(details),
            `Expected query to avoid full-table scan, got: ${details}`,
          );
        });

        // Verify both without sqlite_stat1 (production default) and after ANALYZE.
        yield* assertIndexedPlan;
        yield* sql`ANALYZE`;
        yield* assertIndexedPlan;
      }),
  );
});
