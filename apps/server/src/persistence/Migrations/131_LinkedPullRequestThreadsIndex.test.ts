import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(SqlitePersistenceMemory);

layer("131_LinkedPullRequestThreadsIndex", (it) => {
  it.effect(
    "backfills pull request number index on migration and maintains it via triggers across writes",
    () =>
      Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: 130 });
        const sql = yield* SqlClient.SqlClient;
        const ts = "2026-12-01T00:00:00.000Z";

        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            payload_json, created_at, updated_at, archived_at, deleted_at
          ) VALUES
            ('t:active', 'proj:1', 'Active', 'codex', 'full-access', 'default',
              '{"pullRequests":[{"number":10,"source":"manual"},{"number":11,"source":"created"},{"number":12,"source":"stack-dismissed"}]}',
              ${ts}, ${ts}, NULL, NULL),
            ('t:archived', 'proj:1', 'Archived', 'codex', 'full-access', 'default',
              '{"pullRequests":[{"number":10,"source":"manual"}]}',
              ${ts}, ${ts}, ${ts}, NULL),
            ('t:deleted', 'proj:1', 'Deleted', 'codex', 'full-access', 'default',
              '{"pullRequests":[{"number":10,"source":"manual"}]}',
              ${ts}, ${ts}, NULL, ${ts}),
            ('t:legacy', 'proj:1', 'Legacy', 'codex', 'full-access', 'default',
              '{"linkedPullRequest":{"number":13,"repository":"acme/web","url":"https://github.com/acme/web/pull/13"}}',
              ${ts}, ${ts}, NULL, NULL),
            ('t:unlinked-legacy', 'proj:1', 'Unlinked', 'codex', 'full-access', 'default',
              '{"linkedPullRequest":{"number":13},"pullRequests":[]}',
              ${ts}, ${ts}, NULL, NULL),
            ('t:corrupt-deleted', 'proj:1', 'Corrupt', 'codex', 'full-access', 'default',
              '{not-json',
              ${ts}, ${ts}, NULL, ${ts}),
            ('t:mixed-array', 'proj:1', 'Mixed', 'codex', 'full-access', 'default',
              '{"pullRequests":[null,123,"bad",{"number":"14","source":"manual"},{"number":14.5,"source":"manual"},{"number":15.0,"source":"manual"}]}',
              ${ts}, ${ts}, NULL, NULL)
        `;

        yield* runMigrations();

        const indexRows = () =>
          sql<{ readonly number: number; readonly thread_id: string }>`
            SELECT number, thread_id
            FROM orchestration_v2_projection_thread_pull_request_numbers
            ORDER BY number ASC, thread_id ASC
          `;

        assert.deepStrictEqual(yield* indexRows(), [
          { number: 10, thread_id: "t:active" },
          { number: 10, thread_id: "t:archived" },
          { number: 11, thread_id: "t:active" },
          { number: 13, thread_id: "t:legacy" },
          { number: 15, thread_id: "t:mixed-array" },
        ]);

        // Deleted malformed JSON rows and non-object pullRequests elements must remain insertable.
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            payload_json, created_at, updated_at, archived_at, deleted_at
          ) VALUES
            ('t:corrupt-after', 'proj:1', 'Corrupt After', 'codex', 'full-access', 'default',
              '{still-not-json', ${ts}, ${ts}, NULL, ${ts}),
            ('t:new-pr', 'proj:1', 'New PR', 'codex', 'full-access', 'default',
              '{"pullRequests":["not-an-object",{"number":20,"source":"manual"}]}',
              ${ts}, ${ts}, NULL, NULL)
        `;
        assert.deepStrictEqual(
          (yield* indexRows()).filter(
            (row) => row.thread_id === "t:corrupt-after" || row.thread_id === "t:new-pr",
          ),
          [{ number: 20, thread_id: "t:new-pr" }],
        );

        // INSERT OR REPLACE must clear prior numbers even with recursive_triggers disabled.
        yield* sql`
          INSERT OR REPLACE INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            payload_json, created_at, updated_at, archived_at, deleted_at
          ) VALUES (
            't:new-pr', 'proj:1', 'Replaced', 'codex', 'full-access', 'default',
            '{"pullRequests":[]}', ${ts}, ${ts}, NULL, NULL
          )
        `;
        assert.deepStrictEqual(
          (yield* indexRows()).filter((row) => row.thread_id === "t:new-pr"),
          [],
        );

        // Soft-delete removes index entries; restoring re-adds them.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET deleted_at = ${ts}
          WHERE thread_id = 't:active'
        `;
        assert.deepStrictEqual(
          (yield* indexRows()).filter((row) => row.thread_id === "t:active"),
          [],
        );

        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET deleted_at = NULL
          WHERE thread_id = 't:active'
        `;
        assert.deepStrictEqual(
          (yield* indexRows()).filter((row) => row.thread_id === "t:active"),
          [
            { number: 10, thread_id: "t:active" },
            { number: 11, thread_id: "t:active" },
          ],
        );

        // Dismissing a link removes only that number; updating unrelated columns preserves entries.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = '{"pullRequests":[{"number":10,"source":"stack-dismissed"},{"number":11,"source":"created"}]}'
          WHERE thread_id = 't:active'
        `;
        assert.deepStrictEqual(
          (yield* indexRows()).filter((row) => row.thread_id === "t:active"),
          [{ number: 11, thread_id: "t:active" }],
        );

        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET title = 'Renamed', updated_at = '2026-12-02T00:00:00.000Z'
          WHERE thread_id = 't:active'
        `;
        assert.deepStrictEqual(
          (yield* indexRows()).filter((row) => row.thread_id === "t:active"),
          [{ number: 11, thread_id: "t:active" }],
        );

        // Transitioning legacy linkedPullRequest to explicit null pullRequests removes it.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = '{"linkedPullRequest":{"number":13},"pullRequests":null}'
          WHERE thread_id = 't:legacy'
        `;
        assert.deepStrictEqual(
          (yield* indexRows()).filter((row) => row.thread_id === "t:legacy"),
          [],
        );

        // Hard delete removes index entries.
        yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 't:active'`;
        assert.deepStrictEqual(
          (yield* indexRows()).filter((row) => row.thread_id === "t:active"),
          [],
        );

        // Verify query plan uses indexed lookups on both branches without scanning threads.
        const assertIndexedPlan = Effect.gen(function* () {
          const plan = yield* sql<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT t.thread_id
            FROM orchestration_v2_projection_thread_pull_request_numbers AS idx
            CROSS JOIN orchestration_v2_projection_threads AS t
              ON t.thread_id = idx.thread_id
            JOIN json_each(
              CASE
                WHEN json_valid(t.payload_json)
                  AND json_type(t.payload_json, '$.pullRequests') = 'array'
                THEN t.payload_json
                ELSE '{"pullRequests":[]}'
              END,
              '$.pullRequests'
            ) AS link
            WHERE idx.number = 10
              AND t.deleted_at IS NULL
            UNION ALL
            SELECT t.thread_id
            FROM orchestration_v2_projection_thread_pull_request_numbers AS idx
            CROSS JOIN orchestration_v2_projection_threads AS t
              ON t.thread_id = idx.thread_id
            WHERE idx.number = 10
              AND t.deleted_at IS NULL
          `;
          const details = plan.map((row) => row.detail).join("\n");
          const idxSearches = details.match(
            /SEARCH idx USING (?:COVERING )?PRIMARY KEY \(number=\?\)/g,
          );
          assert.strictEqual(
            idxSearches?.length,
            2,
            `Expected both UNION ALL branches to seek idx primary key, got:\n${details}`,
          );
          assert.ok(
            !/\bSCAN (?:t|idx|orchestration_v2_projection_threads)\b/.test(details),
            `Unexpected full-table scan in query plan:\n${details}`,
          );
        });

        yield* assertIndexedPlan;
        yield* sql`ANALYZE`;
        yield* assertIndexedPlan;

        // Unfiltered DELETE (as used by ProjectionMaintenance.rebuild) must clear the index table.
        yield* sql`DELETE FROM orchestration_v2_projection_threads`;
        assert.deepStrictEqual(yield* indexRows(), []);
      }),
  );
});
