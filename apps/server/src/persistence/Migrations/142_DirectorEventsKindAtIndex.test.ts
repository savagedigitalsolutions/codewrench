import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(SqlitePersistenceMemory);

layer("142_DirectorEventsKindAtIndex", (it) => {
  it.effect(
    "creates director_events_kind_at_item_idx and serves DirectorStore dispatch-window queries via range seek without regressing kind_sequence_idx",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 142 });

        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name
          FROM sqlite_master
          WHERE type = 'index'
            AND name IN (
              'director_events_kind_at_item_idx',
              'director_events_kind_sequence_idx'
            )
          ORDER BY name ASC
        `;
        assert.deepStrictEqual(
          indexes.map((row) => row.name),
          ["director_events_kind_at_item_idx", "director_events_kind_sequence_idx"],
        );

        // Seed realistic skew: many historical item.dispatch events outside the 7-day window,
        // a handful of recent item.dispatch events inside the window, and lane.account_assigned
        // events for the negative control.
        yield* sql.withTransaction(
          Effect.gen(function* () {
            for (let i = 0; i < 200; i += 1) {
              const itemId = `item-${i}`;
              const isRecent = i >= 190;
              const at = isRecent
                ? `2026-12-23T00:${String(i - 190).padStart(2, "0")}:00.000Z`
                : `2026-11-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
              yield* sql`
                INSERT INTO director_items (
                  id, title, spec, state, priority, origin, created_at, updated_at
                ) VALUES (
                  ${itemId}, ${`Item ${i}`}, 'Spec', 'done', 'normal', 'director', ${at}, ${at}
                )
              `;
              yield* sql`
                INSERT INTO director_events (
                  at, kind, actor, item_id, summary
                ) VALUES (
                  ${at}, 'item.dispatch', 'kernel', ${itemId}, 'Dispatched'
                )
              `;
            }
            for (let i = 0; i < 40; i += 1) {
              const at = `2026-12-20T00:${String(i).padStart(2, "0")}:00.000Z`;
              yield* sql`
                INSERT INTO director_events (
                  at, kind, actor, lane_agent_id, summary, detail_json
                ) VALUES (
                  ${at}, 'lane.account_assigned', 'kernel', ${`lane-${i % 4}`}, 'Moved', '{}'
                )
              `;
            }
          }),
        );

        const assertPlans = Effect.gen(function* () {
          // 1. Positive control: exact DirectorStore.kernelState dispatch-window query
          const dispatchPlan = yield* sql<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT i.lane_agent_id, i.job_kind, o.goal_id,
              i.depends_on_json <> '[]' AS checks_work, count(*) AS launches
            FROM director_events e JOIN director_items i ON i.id = e.item_id
            LEFT JOIN director_initiatives o ON o.id = i.initiative_id
            WHERE e.kind = 'item.dispatch' AND e.at >= '2026-12-17T00:00:00.000Z'
              AND i.priority <> 'urgent' AND i.owner_approved_at IS NULL
              AND i.origin = 'director'
            GROUP BY i.lane_agent_id, i.job_kind, o.goal_id, checks_work
          `;
          const dispatchDetails = dispatchPlan.map((row) => row.detail).join(" | ");
          assert.isTrue(
            dispatchDetails.includes("director_events_kind_at_item_idx"),
            `Expected dispatch-window query to use director_events_kind_at_item_idx, got: ${dispatchDetails}`,
          );
          assert.isTrue(
            /director_events_kind_at_item_idx \(kind=\? AND at>=?\?\)/.test(dispatchDetails),
            `Expected range search on (kind=? AND at>=?), got: ${dispatchDetails}`,
          );

          // 2. Negative control: AccountPlacement.readLastMoves still uses
          // director_events_kind_sequence_idx with no temp B-tree sort.
          const lastMovesPlan = yield* sql<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT lane_agent_id, detail_json
            FROM director_events
            WHERE kind = 'lane.account_assigned'
            ORDER BY sequence
          `;
          const lastMovesDetails = lastMovesPlan.map((row) => row.detail).join(" | ");
          assert.isTrue(
            lastMovesDetails.includes("director_events_kind_sequence_idx"),
            `Expected AccountPlacement.readLastMoves to keep using director_events_kind_sequence_idx, got: ${lastMovesDetails}`,
          );
          assert.isFalse(
            lastMovesDetails.includes("USE TEMP B-TREE FOR ORDER BY"),
            `Expected AccountPlacement.readLastMoves to avoid temp B-tree sort, got: ${lastMovesDetails}`,
          );
        });

        // Verify both without sqlite_stat1 (production default) and after ANALYZE.
        yield* assertPlans;
        yield* sql`ANALYZE`;
        yield* assertPlans;
      }),
  );
});
