import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type * as SqlError from "effect/unstable/sql/SqlError";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../Migrations.ts";
import Migration0137 from "./137_DeduplicateLinkedPullRequestNumbers.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const formatSqlError = (error: SqlError.SqlError): string => {
  const reason = error.reason;
  const underlying = "cause" in reason ? reason.cause : undefined;
  return `${String(error)} ${String(underlying ?? "")}`;
};

const upsertThread = (
  sql: SqlClient.SqlClient,
  threadId: string,
  payloadJson: string,
  ts: string,
  deletedAt: string | null = null,
) => sql`
  INSERT INTO orchestration_v2_projection_threads (
    thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
    payload_json, created_at, updated_at, archived_at, deleted_at
  ) VALUES (
    ${threadId}, 'proj:1', ${threadId}, 'codex', 'full-access', 'default',
    ${payloadJson}, ${ts}, ${ts}, NULL, ${deletedAt}
  )
  ON CONFLICT(thread_id)
  DO UPDATE SET
    title = excluded.title,
    payload_json = excluded.payload_json,
    updated_at = excluded.updated_at,
    deleted_at = excluded.deleted_at
`;

it.effect(
  "reproduces Migration 131 UPSERT crash on duplicate PR numbers and deduplicates both triggers in Migration 137",
  () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 136 });
      const sql = yield* SqlClient.SqlClient;
      const ts = "2026-12-13T05:00:00.000Z";
      const tsUpdated = "2026-12-13T05:05:00.000Z";

      const singlePrPayload = encodeJson({
        pullRequests: [
          {
            host: "github.com",
            repository: "org/repo-a",
            number: 1719,
            url: "https://github.com/org/repo-a/pull/1719",
            source: "manual",
            linkedAt: ts,
            snapshot: null,
            stack: null,
          },
        ],
      });
      const collidingMultiRepoPayload = encodeJson({
        pullRequests: [
          {
            host: "github.com",
            repository: "org/repo-a",
            number: 1719,
            url: "https://github.com/org/repo-a/pull/1719",
            source: "manual",
            linkedAt: ts,
            snapshot: null,
            stack: null,
          },
          {
            host: "github.com",
            repository: "org/repo-b",
            number: 1719,
            url: "https://github.com/org/repo-b/pull/1719",
            source: "created",
            linkedAt: tsUpdated,
            snapshot: null,
            stack: null,
          },
        ],
      });

      const indexRows = (threadId?: string) =>
        threadId === undefined
          ? sql<{ readonly number: number; readonly thread_id: string }>`
              SELECT number, thread_id
              FROM orchestration_v2_projection_thread_pull_request_numbers
              ORDER BY number ASC, thread_id ASC
            `
          : sql<{ readonly number: number; readonly thread_id: string }>`
              SELECT number, thread_id
              FROM orchestration_v2_projection_thread_pull_request_numbers
              WHERE thread_id = ${threadId}
              ORDER BY number ASC, thread_id ASC
            `;

      // Seed an existing thread before Migration 137 so ON CONFLICT takes the DO UPDATE path.
      yield* upsertThread(sql, "t:multi-repo", singlePrPayload, ts);
      assert.deepStrictEqual(yield* indexRows("t:multi-repo"), [
        { number: 1719, thread_id: "t:multi-repo" },
      ]);

      // Before Migration 137, UPSERT taking the DO UPDATE path with colliding PR numbers across
      // repositories fails because SQLite overrides OR IGNORE inside AFTER UPDATE triggers with ABORT.
      const preFixUpdateError = yield* Effect.flip(
        upsertThread(sql, "t:multi-repo", collidingMultiRepoPayload, tsUpdated),
      );
      assert.include(formatSqlError(preFixUpdateError), "UNIQUE constraint failed");

      // Apply Migration 137.
      const executed = yield* runMigrations();
      assert.isTrue(
        executed.some(([id, name]) => id === 137 && name === "DeduplicateLinkedPullRequestNumbers"),
      );

      // Verify both AFTER INSERT and AFTER UPDATE triggers now use SELECT DISTINCT.
      const triggerDefs = yield* sql<{ readonly name: string; readonly sql: string }>`
        SELECT name, sql
        FROM sqlite_master
        WHERE type = 'trigger'
          AND name IN (
            'orchestration_v2_projection_thread_pr_numbers_ai',
            'orchestration_v2_projection_thread_pr_numbers_au'
          )
        ORDER BY name ASC
      `;
      assert.lengthOf(triggerDefs, 2);
      for (const trigger of triggerDefs) {
        assert.include(
          trigger.sql,
          "SELECT DISTINCT CAST(json_extract(link.value, '$.number') AS INTEGER)",
        );
      }

      // Re-running Migration 137 directly and calling runMigrations() again must be idempotent.
      yield* Migration0137;
      assert.deepStrictEqual(yield* runMigrations(), []);

      // UPSERT taking the DO UPDATE path now succeeds with a single (1719, thread_id) index row.
      yield* upsertThread(sql, "t:multi-repo", collidingMultiRepoPayload, tsUpdated);
      assert.deepStrictEqual(yield* indexRows("t:multi-repo"), [
        { number: 1719, thread_id: "t:multi-repo" },
      ]);

      // UPSERT taking the INSERT path (new thread) with colliding PR numbers also succeeds.
      yield* upsertThread(sql, "t:multi-repo-new", collidingMultiRepoPayload, tsUpdated);
      assert.deepStrictEqual(yield* indexRows("t:multi-repo-new"), [
        { number: 1719, thread_id: "t:multi-repo-new" },
      ]);

      // Distinct numbers alongside duplicate integer/real representations collapse cleanly,
      // while stack-dismissed, fractional, non-numeric, and non-object entries stay filtered out.
      const mixedCollidingPayload = encodeJson({
        pullRequests: [
          { number: 1719, repository: "org/repo-a", source: "manual" },
          { number: 1719.0, repository: "org/repo-b", source: "created" },
          { number: 1720, repository: "org/repo-c", source: "manual" },
          { number: 1721, repository: "org/repo-d", source: "stack-dismissed" },
          { number: 1722.5, repository: "org/repo-e", source: "manual" },
          { number: "1723", repository: "org/repo-f", source: "manual" },
          null,
          "not-an-object",
        ],
      });
      yield* upsertThread(sql, "t:multi-repo", mixedCollidingPayload, "2026-12-13T05:10:00.000Z");
      assert.deepStrictEqual(yield* indexRows("t:multi-repo"), [
        { number: 1719, thread_id: "t:multi-repo" },
        { number: 1720, thread_id: "t:multi-repo" },
      ]);

      // Soft-delete removes rows; restoring re-populates deduplicated rows via UPSERT.
      yield* upsertThread(
        sql,
        "t:multi-repo",
        collidingMultiRepoPayload,
        "2026-12-13T05:15:00.000Z",
        "2026-12-13T05:15:00.000Z",
      );
      assert.deepStrictEqual(yield* indexRows("t:multi-repo"), []);

      yield* upsertThread(
        sql,
        "t:multi-repo",
        collidingMultiRepoPayload,
        "2026-12-13T05:20:00.000Z",
        null,
      );
      assert.deepStrictEqual(yield* indexRows("t:multi-repo"), [
        { number: 1719, thread_id: "t:multi-repo" },
      ]);

      // Malformed deleted JSON rows remain safe (json_valid guard preserved).
      yield* upsertThread(sql, "t:corrupt-deleted", "{not-json", ts, ts);
      assert.deepStrictEqual(yield* indexRows("t:corrupt-deleted"), []);

      // Legacy linkedPullRequest fallback remains intact when $.pullRequests is absent,
      // and clears once $.pullRequests is explicitly present (empty or null).
      const legacyPayload = encodeJson({
        linkedPullRequest: {
          number: 88,
          repository: "org/legacy",
          url: "https://github.com/org/legacy/pull/88",
        },
      });
      yield* upsertThread(sql, "t:legacy", legacyPayload, ts);
      assert.deepStrictEqual(yield* indexRows("t:legacy"), [{ number: 88, thread_id: "t:legacy" }]);

      yield* upsertThread(
        sql,
        "t:legacy",
        encodeJson({
          linkedPullRequest: {
            number: 88,
            repository: "org/legacy",
            url: "https://github.com/org/legacy/pull/88",
          },
          pullRequests: [],
        }),
        tsUpdated,
      );
      assert.deepStrictEqual(yield* indexRows("t:legacy"), []);

      // Unrelated column update does not clear or disturb existing index entries.
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET title = 'Renamed Thread', updated_at = '2026-12-13T05:25:00.000Z'
        WHERE thread_id = 't:multi-repo'
      `;
      assert.deepStrictEqual(yield* indexRows("t:multi-repo"), [
        { number: 1719, thread_id: "t:multi-repo" },
      ]);

      // Hard delete removes index entries via the existing AFTER DELETE trigger.
      yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 't:multi-repo'`;
      assert.deepStrictEqual(yield* indexRows("t:multi-repo"), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
