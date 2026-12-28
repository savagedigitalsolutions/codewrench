import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(SqlitePersistenceMemory);

const formatPlan = (rows: ReadonlyArray<{ readonly detail: string }>) =>
  rows.map((row) => row.detail).join(" | ");

layer("134_ProviderAutoUpdateAndThreadSearchIndexes", (it) => {
  it.effect(
    "creates partial indexes safely over malformed JSON and serves both hot queries via indexed plans pre- and post-ANALYZE",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 133 });

        // Seed realistic background rows (including malformed JSON) BEFORE migration 134
        // to prove index creation never throws on invalid payload_json.
        for (let i = 0; i < 5; i += 1) {
          yield* sql`
            INSERT INTO projection_projects (
              project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
            ) VALUES (
              ${`proj:${i}`}, ${`Project ${i}`}, ${`/work/proj-${i}`}, '[]',
              '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', NULL
            )
          `;
        }

        for (let i = 0; i < 100; i += 1) {
          const status = i % 2 === 0 ? "stopped" : "ready";
          yield* sql`
            INSERT INTO orchestration_v2_projection_provider_sessions (
              provider_session_id, thread_id, provider, driver, provider_instance_id,
              status, model, updated_at, payload_json
            ) VALUES (
              ${`sess:idle-${i}`}, 'thread:active-0', 'codex', 'codex', 'codex',
              ${status}, NULL, '2026-12-01T00:00:00.000Z',
              ${i === 0 ? "{corrupt-json" : '{"providerInstanceId":"codex"}'}
            )
          `;
        }
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_sessions (
            provider_session_id, thread_id, provider, driver, provider_instance_id,
            status, model, updated_at, payload_json
          ) VALUES
            ('sess:busy-col', 'thread:active-0', 'claudeAgent', 'claudeAgent', 'claudeAgent', 'running', NULL, '2026-12-01T00:01:00.000Z', '{"providerInstanceId":"claudeAgent"}'),
            ('sess:busy-null-col', 'thread:active-0', 'claude-work', 'claudeAgent', NULL, 'starting', NULL, '2026-12-01T00:01:00.000Z', '{"providerInstanceId":"claude-work"}')
        `;

        for (let i = 0; i < 80; i += 1) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id,
              status, requested_at, completed_at, payload_json
            ) VALUES (
              ${`run:done-${i}`}, 'thread:active-0', ${i + 1}, 'codex', 'codex', NULL,
              'completed', '2026-12-01T00:00:00.000Z', '2026-12-01T00:01:00.000Z', '{}'
            )
          `;
        }
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id,
            status, requested_at, completed_at, payload_json
          ) VALUES (
            'run:busy-1', 'thread:active-0', 1000, 'cursor', 'cursor', NULL,
            'running', '2026-12-01T00:02:00.000Z', NULL, '{}'
          )
        `;

        // 120 archived non-user threads (the ~95% table bulk) + 3 active + 2 archived user + malformed JSON rows.
        for (let i = 0; i < 120; i += 1) {
          const createdBy = i % 2 === 0 ? "system" : "agent";
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              payload_json, created_at, updated_at, archived_at, deleted_at
            ) VALUES (
              ${`thread:archived-bg-${i}`}, ${`proj:${i % 5}`}, ${`Background ${i}`},
              'codex', 'full-access', 'default',
              ${`{"createdBy":"${createdBy}"}`},
              '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z',
              '2026-12-01T00:05:00.000Z', NULL
            )
          `;
        }
        for (let i = 0; i < 3; i += 1) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              payload_json, created_at, updated_at, archived_at, deleted_at
            ) VALUES (
              ${`thread:active-${i}`}, ${`proj:${i}`}, ${`Active ${i}`},
              'codex', 'full-access', 'default',
              '{"createdBy":"user"}',
              '2026-12-01T00:00:00.000Z', '2026-12-01T00:10:00.000Z',
              NULL, NULL
            )
          `;
        }
        for (let i = 0; i < 2; i += 1) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              payload_json, created_at, updated_at, archived_at, deleted_at
            ) VALUES (
              ${`thread:archived-user-${i}`}, ${`proj:${i}`}, ${`Archived user ${i}`},
              'codex', 'full-access', 'default',
              '{"createdBy":"user"}',
              '2026-12-01T00:00:00.000Z', '2026-12-01T00:09:00.000Z',
              '2026-12-01T00:09:00.000Z', NULL
            )
          `;
        }
        // Seed a deleted malformed-JSON thread (earlier partial indexes reject non-deleted
        // malformed JSON on insert) plus an archived thread with omitted createdBy (defaults to user).
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            payload_json, created_at, updated_at, archived_at, deleted_at
          ) VALUES
            ('thread:deleted-malformed', 'proj:0', 'Malformed deleted', 'codex', 'full-access', 'default', '{not-json', '2026-12-01T00:00:00.000Z', '2026-12-01T00:08:00.000Z', '2026-12-01T00:08:00.000Z', '2026-12-01T00:08:00.000Z'),
            ('thread:archived-default-user', 'proj:0', 'Archived default user', 'codex', 'full-access', 'default', '{}', '2026-12-01T00:00:00.000Z', '2026-12-01T00:08:30.000Z', '2026-12-01T00:08:30.000Z', NULL)
        `;

        yield* sql`
          INSERT INTO workbench_agents (id, revision, document)
          VALUES ('agent:malformed', 1, '{not-json')
        `;
        for (let i = 0; i < 10; i += 1) {
          yield* sql`
            INSERT INTO workbench_agents (id, revision, document)
            VALUES (
              ${`agent:${i}`},
              1,
              ${`{"primaryThreadId":"thread:agent-${i}","threadIds":["thread:agent-${i}"]}`}
            )
          `;
        }

        // Apply migration 134 and verify both indexes exist.
        yield* runMigrations({ toMigrationInclusive: 134 });

        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name
          FROM sqlite_master
          WHERE type = 'index'
            AND name IN (
              'orchestration_v2_projection_provider_sessions_busy_idx',
              'orchestration_v2_projection_threads_search_archived_user_idx'
            )
          ORDER BY name ASC
        `;
        assert.deepStrictEqual(
          indexes.map((row) => row.name),
          [
            "orchestration_v2_projection_provider_sessions_busy_idx",
            "orchestration_v2_projection_threads_search_archived_user_idx",
          ],
        );

        const assertPlans = (phase: "pre-ANALYZE" | "post-ANALYZE") =>
          Effect.gen(function* () {
            // 1. providerAutoUpdate.readBusyInstanceIdsFromProjections
            const busyPlan = yield* sql<{ readonly detail: string }>`
              EXPLAIN QUERY PLAN
              SELECT provider_instance_id AS instance_id
              FROM orchestration_v2_projection_runs
              WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                AND status IN ('starting', 'running')
              UNION
              SELECT provider_instance_id AS instance_id
              FROM orchestration_v2_projection_provider_sessions
              WHERE status IN ('starting', 'running')
                AND provider_instance_id IS NOT NULL
              UNION
              SELECT CASE WHEN json_valid(payload_json)
                THEN json_extract(payload_json, '$.providerInstanceId')
              END AS instance_id
              FROM orchestration_v2_projection_provider_sessions
              WHERE status IN ('starting', 'running')
                AND provider_instance_id IS NULL
            `;
            const busyDetails = formatPlan(busyPlan);
            assert.isTrue(
              busyDetails.includes(
                "USING COVERING INDEX orchestration_v2_projection_provider_sessions_busy_idx",
              ),
              `[${phase}] Expected covering partial index on provider_sessions, got: ${busyDetails}`,
            );
            assert.isFalse(
              busyPlan.some((row) =>
                row.detail.startsWith("SCAN orchestration_v2_projection_provider_sessions"),
              ),
              `[${phase}] Unexpected full table scan on provider_sessions: ${busyDetails}`,
            );
            assert.isFalse(
              busyPlan.some((row) =>
                row.detail.startsWith("SCAN orchestration_v2_projection_runs"),
              ),
              `[${phase}] Unexpected full table scan on runs: ${busyDetails}`,
            );

            // 2. ThreadSearch eligible_threads + hashed agent_owned_threads NOT IN
            const searchPlan = yield* sql<{ readonly detail: string }>`
              EXPLAIN QUERY PLAN
              WITH agent_owned_threads AS MATERIALIZED (
                SELECT json_extract(wa.document, '$.primaryThreadId') AS thread_id
                FROM workbench_agents AS wa
                WHERE json_valid(wa.document)
                  AND json_type(wa.document, '$.primaryThreadId') = 'text'
                UNION
                SELECT jt.value AS thread_id
                FROM workbench_agents AS wa,
                     json_each(
                       CASE
                         WHEN json_valid(wa.document)
                           AND json_type(wa.document, '$.threadIds') = 'array'
                         THEN json_extract(wa.document, '$.threadIds')
                         ELSE '[]'
                       END
                     ) AS jt
                WHERE jt.type = 'text'
              ),
              eligible_thread_candidates AS (
                SELECT
                  threads.thread_id,
                  threads.project_id,
                  threads.title,
                  threads.payload_json,
                  threads.updated_at,
                  0 AS archived_rank
                FROM orchestration_v2_projection_threads AS threads
                WHERE threads.deleted_at IS NULL
                  AND threads.archived_at IS NULL
                UNION ALL
                SELECT
                  threads.thread_id,
                  threads.project_id,
                  threads.title,
                  threads.payload_json,
                  threads.updated_at,
                  1 AS archived_rank
                FROM orchestration_v2_projection_threads AS threads
                WHERE threads.deleted_at IS NULL
                  AND threads.archived_at IS NOT NULL
                  AND CASE WHEN json_valid(threads.payload_json)
                    THEN coalesce(json_extract(threads.payload_json, '$.createdBy'), 'user') = 'user'
                    ELSE 0 END
              ),
              eligible_threads AS MATERIALIZED (
                SELECT
                  threads.thread_id,
                  threads.project_id,
                  threads.title,
                  threads.updated_at AS thread_updated_at,
                  threads.archived_rank
                FROM eligible_thread_candidates AS threads
                CROSS JOIN projection_projects AS projects
                  ON projects.project_id = threads.project_id
                WHERE projects.deleted_at IS NULL
                  AND CASE WHEN json_valid(threads.payload_json)
                    THEN coalesce(json_extract(threads.payload_json, '$.lineage.relationshipToParent'), '')
                    ELSE '' END <> 'subagent'
                  AND threads.thread_id NOT LIKE 'director-worker:%'
                  AND threads.thread_id NOT IN (
                    SELECT thread_id
                    FROM agent_owned_threads
                    WHERE thread_id IS NOT NULL
                  )
              )
              SELECT thread_id, archived_rank
              FROM eligible_threads
            `;
            const searchDetails = formatPlan(searchPlan);
            assert.isTrue(
              searchDetails.includes("orchestration_v2_projection_threads_search_active_idx"),
              `[${phase}] Expected active partial index in ThreadSearch plan, got: ${searchDetails}`,
            );
            assert.isTrue(
              searchDetails.includes(
                "orchestration_v2_projection_threads_search_archived_user_idx",
              ),
              `[${phase}] Expected archived-user partial index in ThreadSearch plan, got: ${searchDetails}`,
            );
            assert.isTrue(
              searchDetails.includes("LIST SUBQUERY"),
              `[${phase}] Expected hashed LIST SUBQUERY for agent_owned_threads NOT IN, got: ${searchDetails}`,
            );
            assert.isFalse(
              searchDetails.includes("CORRELATED SCALAR SUBQUERY"),
              `[${phase}] Unexpected correlated subquery in ThreadSearch plan: ${searchDetails}`,
            );
            assert.isFalse(
              searchPlan.some((row) => /^SCAN threads\b(?! USING INDEX )/.test(row.detail)),
              `[${phase}] Unexpected full table scan on threads: ${searchDetails}`,
            );
            assert.isFalse(
              searchDetails.includes("orchestration_v2_projection_threads_project_updated_idx"),
              `[${phase}] Unexpected full project_updated index scan on threads: ${searchDetails}`,
            );
          });

        // Verify the archived-user predicate safely evaluates to 0 on malformed JSON without throwing.
        const [guardCheck] = yield* sql<{ readonly ok: number }>`
          SELECT CASE WHEN json_valid('{not-json')
            THEN coalesce(json_extract('{not-json', '$.createdBy'), 'user') = 'user'
            ELSE 0 END AS ok
        `;
        assert.strictEqual(guardCheck?.ok, 0);

        yield* assertPlans("pre-ANALYZE");
        yield* sql`ANALYZE`;
        yield* assertPlans("post-ANALYZE");
      }),
  );
});
