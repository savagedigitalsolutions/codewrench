import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";
import { runMigrations } from "../Migrations.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const layer = it.layer(SqlitePersistenceMemory);

layer("135_RestartStoppedRecoveryIndex", (it) => {
  it.effect(
    "creates partial indexes and serves restart-stopped recovery without scanning runs or threads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 135 });

        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name
          FROM sqlite_master
          WHERE type = 'index'
            AND name IN (
              'orchestration_v2_projection_runs_interrupted_recovery_idx',
              'orchestration_v2_projection_turn_items_restart_interrupt_idx'
            )
          ORDER BY name ASC
        `;
        assert.deepStrictEqual(
          indexes.map((row) => row.name),
          [
            "orchestration_v2_projection_runs_interrupted_recovery_idx",
            "orchestration_v2_projection_turn_items_restart_interrupt_idx",
          ],
        );

        // Seed realistic skew: many completed runs and turn items, few interrupted runs,
        // and only one server-restart interrupt request plus one manual interrupt and malformed JSON.
        yield* sql.withTransaction(
          Effect.gen(function* () {
            for (let i = 0; i < 80; i += 1) {
              const threadId = `thread-${i}`;
              const updatedAt = `2026-12-12T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
              yield* sql`
                INSERT INTO orchestration_v2_projection_threads (
                  thread_id, project_id, title, default_provider, runtime_mode,
                  interaction_mode, created_at, updated_at, archived_at, deleted_at, payload_json
                ) VALUES (
                  ${threadId}, 'project-1', ${`Thread ${i}`}, 'codex', 'full-access',
                  'default', ${updatedAt}, ${updatedAt}, NULL, NULL,
                  ${encodeJson({ id: threadId })}
                )
              `;

              const isInterrupted = i === 10 || i === 20 || i === 30;
              const status = isInterrupted ? "interrupted" : "completed";
              const runId = `run-${i}-1`;
              yield* sql`
                INSERT INTO orchestration_v2_projection_runs (
                  run_id, thread_id, ordinal, provider, status,
                  requested_at, completed_at, payload_json
                ) VALUES (
                  ${runId}, ${threadId}, 1, 'codex', ${status},
                  ${updatedAt}, ${updatedAt}, ${encodeJson({ id: runId })}
                )
              `;

              if (i === 10) {
                yield* sql`
                  INSERT INTO orchestration_v2_projection_turn_items (
                    turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
                  ) VALUES (
                    ${`item-${i}-restart`}, ${threadId}, ${runId}, 1,
                    'run_interrupt_request', 'completed', ${updatedAt},
                    ${encodeJson({ type: "run_interrupt_request", forServerRestart: true })}
                  )
                `;
              } else if (i === 20) {
                yield* sql`
                  INSERT INTO orchestration_v2_projection_turn_items (
                    turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
                  ) VALUES (
                    ${`item-${i}-manual`}, ${threadId}, ${runId}, 1,
                    'run_interrupt_request', 'completed', ${updatedAt},
                    ${encodeJson({ type: "run_interrupt_request", forServerRestart: false })}
                  )
                `;
              } else if (i === 30) {
                yield* sql`
                  INSERT INTO orchestration_v2_projection_turn_items (
                    turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
                  ) VALUES (
                    ${`item-${i}-malformed`}, ${threadId}, ${runId}, 1,
                    'run_interrupt_request', 'completed', ${updatedAt},
                    '{not-valid-json'
                  )
                `;
              } else {
                yield* sql`
                  INSERT INTO orchestration_v2_projection_turn_items (
                    turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
                  ) VALUES (
                    ${`item-${i}-msg`}, ${threadId}, ${runId}, 1,
                    'assistant_message', 'completed', ${updatedAt},
                    ${encodeJson({ type: "assistant_message" })}
                  )
                `;
              }
            }
          }),
        );

        const assertIndexedPlanAndResult = Effect.gen(function* () {
          const rows = yield* sql<{ readonly thread_id: string }>`
            WITH restart_threads AS MATERIALIZED (
              SELECT DISTINCT run.thread_id
              FROM orchestration_v2_projection_runs AS run
              WHERE run.status = 'interrupted'
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items AS item
                  WHERE item.run_id = run.run_id
                    AND item.type = 'run_interrupt_request'
                    AND CASE WHEN json_valid(item.payload_json)
                      THEN json_extract(item.payload_json, '$.forServerRestart') = 1
                      ELSE 0 END
                )
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS later
                  WHERE later.thread_id = run.thread_id
                    AND later.ordinal > run.ordinal
                    AND later.status <> 'queued'
                )
            )
            SELECT t.thread_id
            FROM restart_threads AS candidate
            CROSS JOIN orchestration_v2_projection_threads AS t
              ON t.thread_id = candidate.thread_id
            WHERE t.deleted_at IS NULL
              AND t.archived_at IS NULL
            ORDER BY t.updated_at ASC, t.thread_id ASC
          `;
          assert.deepStrictEqual(
            rows.map((row) => row.thread_id),
            ["thread-10"],
          );

          const plan = yield* sql<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            WITH restart_threads AS MATERIALIZED (
              SELECT DISTINCT run.thread_id
              FROM orchestration_v2_projection_runs AS run
              WHERE run.status = 'interrupted'
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items AS item
                  WHERE item.run_id = run.run_id
                    AND item.type = 'run_interrupt_request'
                    AND CASE WHEN json_valid(item.payload_json)
                      THEN json_extract(item.payload_json, '$.forServerRestart') = 1
                      ELSE 0 END
                )
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS later
                  WHERE later.thread_id = run.thread_id
                    AND later.ordinal > run.ordinal
                    AND later.status <> 'queued'
                )
            )
            SELECT t.thread_id
            FROM restart_threads AS candidate
            CROSS JOIN orchestration_v2_projection_threads AS t
              ON t.thread_id = candidate.thread_id
            WHERE t.deleted_at IS NULL
              AND t.archived_at IS NULL
            ORDER BY t.updated_at ASC, t.thread_id ASC
          `;
          const details = plan.map((row) => row.detail).join("\n");
          assert.isTrue(
            details.includes(
              "USING COVERING INDEX orchestration_v2_projection_runs_interrupted_recovery_idx",
            ),
            `Expected interrupted partial covering index, got:\n${details}`,
          );
          assert.match(
            details,
            /USING (?:COVERING )?INDEX orchestration_v2_projection_turn_items_restart_interrupt_idx/,
            `Expected restart interrupt partial index, got:\n${details}`,
          );
          assert.isFalse(
            /\bSCAN run\b(?! USING COVERING INDEX orchestration_v2_projection_runs_interrupted_recovery_idx)/.test(
              details,
            ),
            `Unexpected full-table scan on orchestration_v2_projection_runs:\n${details}`,
          );
          assert.isFalse(
            /\bSCAN (?:item|later|t|orchestration_v2_projection_threads|orchestration_v2_projection_turn_items)\b/.test(
              details,
            ),
            `Unexpected full-table scan in query plan:\n${details}`,
          );
        });

        // Verify both without sqlite_stat1 (production default) and after ANALYZE.
        yield* assertIndexedPlanAndResult;
        yield* sql`ANALYZE`;
        yield* assertIndexedPlanAndResult;
      }),
  );
});
