import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
interface CountRow {
  readonly thread_id: string;
  readonly total_count: number;
  readonly runless_count: number;
  readonly rolled_back_count: number;
}

it.effect(
  "backfills per-thread turn item counts on migration and keeps them in exact parity across all turn_items and runs mutations",
  () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 135 });
      const sql = yield* SqlClient.SqlClient;
      const ts = "2026-12-13T00:00:00.000Z";

      const insertThread = (
        threadId: string,
        opts?: { readonly archivedAt?: string | null; readonly deletedAt?: string | null },
      ) => sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            payload_json, created_at, updated_at, archived_at, deleted_at
          ) VALUES (
            ${threadId}, 'proj:1', ${threadId}, 'codex', 'full-access', 'default',
            ${encodeJson({ archivedAt: opts?.archivedAt ?? null })},
            ${ts}, ${ts}, ${opts?.archivedAt ?? null}, ${opts?.deletedAt ?? null}
          )
        `;

      const insertRun = (runId: string, threadId: string, ordinal: number, status: string) => sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, status, requested_at, payload_json, provider_instance_id
          ) VALUES (
            ${runId}, ${threadId}, ${ordinal}, 'codex', ${status}, ${ts}, '{}', 'codex'
          )
        `;

      const insertTurnItem = (
        turnItemId: string,
        threadId: string,
        runId: string | null,
        ordinal: number,
      ) => sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${turnItemId}, ${threadId}, ${runId}, ${ordinal}, 'tool_call', 'completed', ${ts}, '{}'
          )
        `;

      const readMaterializedCounts = () =>
        sql<CountRow>`
            SELECT thread_id, total_count, runless_count, rolled_back_count
            FROM orchestration_v2_projection_thread_item_counts
            ORDER BY thread_id ASC
          `;

      const readReferenceCounts = () =>
        sql<CountRow>`
            SELECT
              i.thread_id,
              COUNT(*) AS total_count,
              SUM(CASE WHEN i.run_id IS NULL THEN 1 ELSE 0 END) AS runless_count,
              COALESCE(
                (
                  SELECT COUNT(*)
                  FROM orchestration_v2_projection_runs r
                  CROSS JOIN orchestration_v2_projection_turn_items ri
                    ON ri.thread_id = r.thread_id AND ri.run_id = r.run_id
                  WHERE r.thread_id = i.thread_id
                    AND r.status = 'rolled_back'
                ),
                0
              ) AS rolled_back_count
            FROM orchestration_v2_projection_turn_items i
            GROUP BY i.thread_id
            ORDER BY i.thread_id ASC
          `;

      const assertParity = () =>
        Effect.gen(function* () {
          const actual = yield* readMaterializedCounts();
          const expected = yield* readReferenceCounts();
          assert.deepStrictEqual(actual, expected);
          return actual;
        });

      // Verify table does not exist yet before migration 136.
      const beforeTables = yield* sql<{ readonly name: string }>`
          SELECT name
          FROM sqlite_master
          WHERE type = 'table'
            AND name = 'orchestration_v2_projection_thread_item_counts'
        `;
      assert.deepStrictEqual(beforeTables, []);

      // Seed pre-migration threads, runs, and turn items across every case.
      yield* insertThread("t:empty");
      yield* insertThread("t:mixed");
      yield* insertThread("t:runless-only");
      yield* insertThread("t:all-rolled-back", { archivedAt: ts });

      yield* insertRun("r:mixed:1", "t:mixed", 1, "completed");
      yield* insertRun("r:mixed:2", "t:mixed", 2, "rolled_back");
      yield* insertRun("r:rolled:1", "t:all-rolled-back", 1, "rolled_back");

      yield* insertTurnItem("i:mixed:1", "t:mixed", "r:mixed:1", 1);
      yield* insertTurnItem("i:mixed:2", "t:mixed", "r:mixed:1", 2);
      yield* insertTurnItem("i:mixed:3", "t:mixed", "r:mixed:2", 3);
      yield* insertTurnItem("i:mixed:4", "t:mixed", null, 4);

      yield* insertTurnItem("i:runless:1", "t:runless-only", null, 1);
      yield* insertTurnItem("i:runless:2", "t:runless-only", null, 2);

      yield* insertTurnItem("i:rolled:1", "t:all-rolled-back", "r:rolled:1", 1);

      // Apply migration 136 and assert exact backfill parity.
      yield* runMigrations({ toMigrationInclusive: 136 });

      const backfilled = yield* assertParity();
      assert.deepStrictEqual(backfilled, [
        { thread_id: "t:all-rolled-back", total_count: 1, runless_count: 0, rolled_back_count: 1 },
        { thread_id: "t:mixed", total_count: 4, runless_count: 1, rolled_back_count: 1 },
        { thread_id: "t:runless-only", total_count: 2, runless_count: 2, rolled_back_count: 0 },
      ]);

      // 1. Insert new items post-migration (normal, runless, and into an already rolled-back run).
      yield* insertTurnItem("i:empty:1", "t:empty", null, 1);
      yield* insertTurnItem("i:mixed:5", "t:mixed", "r:mixed:1", 5);
      yield* insertTurnItem("i:mixed:6", "t:mixed", "r:mixed:2", 6);
      yield* assertParity();

      // 2. Streaming upsert (ON CONFLICT DO UPDATE keeping thread_id and run_id unchanged) must not drift.
      yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            'i:mixed:5', 't:mixed', 'r:mixed:1', 5, 'tool_call', 'completed', ${ts}, '{"updated":true}'
          )
          ON CONFLICT(turn_item_id) DO UPDATE SET
            thread_id = excluded.thread_id,
            run_id = excluded.run_id,
            status = excluded.status,
            payload_json = excluded.payload_json
        `;
      yield* assertParity();

      // 3. Reassign run_id: NULL -> normal run -> rolled_back run -> NULL.
      yield* sql`
          UPDATE orchestration_v2_projection_turn_items
          SET run_id = 'r:mixed:1'
          WHERE turn_item_id = 'i:mixed:4'
        `;
      yield* assertParity();

      yield* sql`
          UPDATE orchestration_v2_projection_turn_items
          SET run_id = 'r:mixed:2'
          WHERE turn_item_id = 'i:mixed:4'
        `;
      yield* assertParity();

      yield* sql`
          UPDATE orchestration_v2_projection_turn_items
          SET run_id = NULL
          WHERE turn_item_id = 'i:mixed:4'
        `;
      yield* assertParity();

      // 4. Move an item across threads (including emptying the source thread).
      yield* insertThread("t:destination");
      yield* sql`
          UPDATE orchestration_v2_projection_turn_items
          SET thread_id = 't:destination'
          WHERE turn_item_id = 'i:empty:1'
        `;
      const afterMove = yield* assertParity();
      assert.isUndefined(afterMove.find((row) => row.thread_id === "t:empty"));
      assert.deepStrictEqual(
        afterMove.find((row) => row.thread_id === "t:destination"),
        { thread_id: "t:destination", total_count: 1, runless_count: 1, rolled_back_count: 0 },
      );

      // 5. Run status transitions: completed -> rolled_back -> completed.
      yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET status = 'rolled_back'
          WHERE run_id = 'r:mixed:1'
        `;
      yield* assertParity();

      yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET status = 'completed'
          WHERE run_id = 'r:mixed:1'
        `;
      yield* assertParity();

      // 6. Out-of-order run insert with status = 'rolled_back', then INSERT OR REPLACE to 'completed'.
      yield* insertTurnItem("i:late:1", "t:destination", "r:late:1", 2);
      yield* assertParity();
      yield* insertRun("r:late:1", "t:destination", 1, "rolled_back");
      yield* assertParity();
      yield* sql`
          INSERT OR REPLACE INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, status, requested_at, payload_json, provider_instance_id
          ) VALUES (
            'r:late:1', 't:destination', 1, 'codex', 'completed', ${ts}, '{}', 'codex'
          )
        `;
      yield* assertParity();

      // 7. Delete a rolled_back run -> rolled_back_count returns to 0.
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'r:rolled:1'`;
      const afterRunDelete = yield* assertParity();
      assert.deepStrictEqual(
        afterRunDelete.find((row) => row.thread_id === "t:all-rolled-back"),
        { thread_id: "t:all-rolled-back", total_count: 1, runless_count: 0, rolled_back_count: 0 },
      );

      // 8. Delete single items down to zero -> row is cleaned up.
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'i:runless:1'`;
      yield* assertParity();
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'i:runless:2'`;
      const afterItemDelete = yield* assertParity();
      assert.isUndefined(afterItemDelete.find((row) => row.thread_id === "t:runless-only"));

      // 9. Bulk DELETE (as in ProjectionMaintenance.rebuild) empties counts, and re-insert rebuilds cleanly.
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items`;
      assert.deepStrictEqual(yield* assertParity(), []);

      yield* insertTurnItem("i:rebuilt:1", "t:mixed", "r:mixed:2", 1);
      yield* insertTurnItem("i:rebuilt:2", "t:mixed", null, 2);
      assert.deepStrictEqual(yield* assertParity(), [
        { thread_id: "t:mixed", total_count: 2, runless_count: 1, rolled_back_count: 1 },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "uses partial archived_at indexes and thread_item_counts PK lookup without scanning turn_items before and after ANALYZE",
  () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 136 });
      const sql = yield* SqlClient.SqlClient;

      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let i = 0; i < 120; i += 1) {
            const threadId = `thread-${i}`;
            const archivedAt = i < 100 ? "2026-12-12T00:00:00.000Z" : null;
            const updatedAt = `2026-12-13T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
            yield* sql`
                INSERT INTO orchestration_v2_projection_threads (
                  thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
                  payload_json, created_at, updated_at, archived_at, deleted_at
                ) VALUES (
                  ${threadId}, 'proj:1', ${threadId}, 'codex', 'full-access', 'default',
                  ${encodeJson({ archivedAt })},
                  ${updatedAt}, ${updatedAt}, ${archivedAt}, NULL
                )
              `;
            for (let j = 0; j < 5; j += 1) {
              yield* sql`
                  INSERT INTO orchestration_v2_projection_turn_items (
                    turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
                  ) VALUES (
                    ${`${threadId}:item:${j}`}, ${threadId}, ${j === 0 ? null : `${threadId}:run:1`},
                    ${j}, 'tool_call', 'completed', ${updatedAt}, '{}'
                  )
                `;
            }
          }
        }),
      );

      const assertPlans = () =>
        Effect.gen(function* () {
          const activePlan = yield* sql<{ readonly detail: string }>`
              EXPLAIN QUERY PLAN
              SELECT
                t.thread_id,
                COALESCE(item_counts.total_count - item_counts.rolled_back_count, 0) AS item_count,
                COALESCE(item_counts.runless_count, 0) AS runless_item_count
              FROM orchestration_v2_projection_threads t
              LEFT JOIN orchestration_v2_projection_thread_item_counts item_counts
                ON item_counts.thread_id = t.thread_id
              WHERE t.deleted_at IS NULL
                AND t.archived_at IS NULL
              ORDER BY t.updated_at ASC, t.thread_id ASC
            `;
          const activeDetails = activePlan.map((row) => row.detail).join("\n");
          assert.include(activeDetails, "orchestration_v2_projection_threads_search_active_idx");
          assert.include(activeDetails, "SEARCH item_counts USING PRIMARY KEY (thread_id=?)");
          assert.notInclude(activeDetails, "orchestration_v2_projection_turn_items");

          const archivePlan = yield* sql<{ readonly detail: string }>`
              EXPLAIN QUERY PLAN
              SELECT
                t.thread_id,
                COALESCE(item_counts.total_count - item_counts.rolled_back_count, 0) AS item_count,
                COALESCE(item_counts.runless_count, 0) AS runless_item_count
              FROM orchestration_v2_projection_threads t
              LEFT JOIN orchestration_v2_projection_thread_item_counts item_counts
                ON item_counts.thread_id = t.thread_id
              WHERE t.deleted_at IS NULL
                AND t.archived_at IS NOT NULL
              ORDER BY t.updated_at ASC, t.thread_id ASC
            `;
          const archiveDetails = archivePlan.map((row) => row.detail).join("\n");
          assert.include(archiveDetails, "SEARCH item_counts USING PRIMARY KEY (thread_id=?)");
          assert.notInclude(archiveDetails, "orchestration_v2_projection_turn_items");
        });

      // Verify query plans both before and after ANALYZE.
      yield* assertPlans();
      yield* sql`ANALYZE`;
      yield* assertPlans();
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
