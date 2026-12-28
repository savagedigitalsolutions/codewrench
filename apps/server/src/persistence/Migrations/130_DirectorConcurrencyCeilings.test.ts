import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { runMigrations } from "../Migrations.ts";

it.effect(
  "raises director concurrency CHECK ceilings without losing existing board or lane rows",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 129 });

      const now = "2026-12-09T00:00:00.000Z";
      yield* sql`
      UPDATE director_board
      SET paused = 1,
          global_concurrency = 6,
          daily_budget_usd = 25.5,
          host_memory_admission_percent = 88,
          hold_reason = ${"paused"},
          director_agent_id = ${"director"},
          updated_at = ${now}
      WHERE id = 1
    `;
      yield* sql`
      INSERT INTO director_lanes (
        agent_id,
        max_concurrent,
        daily_cap_usd,
        paused,
        computer_id,
        updated_at
      ) VALUES (
        ${"org:engineering"},
        2,
        12.5,
        0,
        ${"comp-1"},
        ${now}
      )
    `;

      yield* runMigrations();

      const boardRows = yield* sql<{
        readonly id: number;
        readonly paused: number;
        readonly global_concurrency: number;
        readonly daily_budget_usd: number | null;
        readonly host_memory_admission_percent: number;
        readonly hold_reason: string | null;
        readonly director_agent_id: string | null;
        readonly updated_at: string;
      }>`SELECT id, paused, global_concurrency, daily_budget_usd, host_memory_admission_percent, hold_reason, director_agent_id, updated_at FROM director_board`;
      assert.deepEqual(boardRows, [
        {
          id: 1,
          paused: 1,
          global_concurrency: 6,
          daily_budget_usd: 25.5,
          host_memory_admission_percent: 88,
          hold_reason: "paused",
          director_agent_id: "director",
          updated_at: now,
        },
      ]);

      const laneRows = yield* sql<{
        readonly agent_id: string;
        readonly max_concurrent: number;
        readonly daily_cap_usd: number | null;
        readonly paused: number;
        readonly computer_id: string | null;
        readonly updated_at: string;
      }>`SELECT agent_id, max_concurrent, daily_cap_usd, paused, computer_id, updated_at FROM director_lanes`;
      assert.deepEqual(laneRows, [
        {
          agent_id: "org:engineering",
          max_concurrent: 2,
          daily_cap_usd: 12.5,
          paused: 0,
          computer_id: "comp-1",
          updated_at: now,
        },
      ]);

      // Raised ceilings succeed
      yield* sql`UPDATE director_board SET global_concurrency = 12 WHERE id = 1`;
      yield* sql`UPDATE director_lanes SET max_concurrent = 6 WHERE agent_id = ${"org:engineering"}`;

      const updatedBoard = yield* sql<{ readonly global_concurrency: number }>`
      SELECT global_concurrency FROM director_board WHERE id = 1
    `;
      const updatedLane = yield* sql<{ readonly max_concurrent: number }>`
      SELECT max_concurrent FROM director_lanes WHERE agent_id = ${"org:engineering"}
    `;
      assert.deepEqual(updatedBoard, [{ global_concurrency: 12 }]);
      assert.deepEqual(updatedLane, [{ max_concurrent: 6 }]);

      // Values above the new ceilings still fail CHECK constraints
      const overBoard = yield* Effect.exit(
        sql`UPDATE director_board SET global_concurrency = 13 WHERE id = 1`,
      );
      const overLane = yield* Effect.exit(
        sql`UPDATE director_lanes SET max_concurrent = 7 WHERE agent_id = ${"org:engineering"}`,
      );
      assert.isTrue(Exit.isFailure(overBoard));
      assert.isTrue(Exit.isFailure(overLane));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
