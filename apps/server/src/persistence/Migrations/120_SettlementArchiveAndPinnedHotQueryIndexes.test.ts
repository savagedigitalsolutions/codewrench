import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(SqlitePersistenceMemory);

layer("120_SettlementArchiveAndPinnedHotQueryIndexes", (it) => {
  it.effect(
    "uses partial indexes for settlement, archive, inherited-pin, and deleted-thread queries",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;

        const settlePlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT t.thread_id, t.payload_json
          FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NULL
            AND json_extract(t.payload_json, '$.archivedAt') IS NULL
            AND json_extract(t.payload_json, '$.pinnedAt') IS NULL
            AND json_extract(t.payload_json, '$.settledOverride') IS NULL
            AND json_extract(t.payload_json, '$.autoSettleDisabledAt') IS NULL
          ORDER BY t.updated_at ASC, t.thread_id ASC
        `;
        assert.ok(
          settlePlan.some((row) =>
            row.detail.includes("orchestration_v2_projection_threads_settle_candidates_idx"),
          ),
          `Expected getSettlementCandidates to use settle_candidates_idx, got: ${settlePlan.map((r) => r.detail).join(" | ")}`,
        );
        assert.isFalse(
          settlePlan.some((row) => row.detail.includes("USE TEMP B-TREE FOR ORDER BY")),
          `Expected getSettlementCandidates to avoid temp B-tree sort, got: ${settlePlan.map((r) => r.detail).join(" | ")}`,
        );

        const archivePlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT t.thread_id, t.payload_json
          FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NULL
            AND json_extract(t.payload_json, '$.archivedAt') IS NULL
            AND json_extract(t.payload_json, '$.pinnedAt') IS NULL
            AND json_extract(t.payload_json, '$.settledOverride') = 'settled'
            AND json_extract(t.payload_json, '$.settledAt') IS NOT NULL
            AND json_extract(t.payload_json, '$.settledAt') < '2026-11-16T00:00:00.000Z'
            AND json_extract(t.payload_json, '$.createdBy') IN ('agent', 'system')
          ORDER BY +t.updated_at ASC, t.thread_id ASC
        `;
        assert.ok(
          archivePlan.some((row) =>
            row.detail.includes("orchestration_v2_projection_threads_archive_candidates_idx"),
          ),
          `Expected getArchiveCandidates to range-seek archive_candidates_idx, got: ${archivePlan.map((r) => r.detail).join(" | ")}`,
        );

        const pinnedPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT thread_id
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND json_extract(payload_json, '$.pinnedAt') IS NOT NULL
            AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
        `;
        assert.ok(
          pinnedPlan.some((row) =>
            row.detail.includes("orchestration_v2_projection_threads_pinned_lineage_idx"),
          ),
          `Expected getInheritedPinThreadIds to use pinned_lineage_idx, got: ${pinnedPlan.map((r) => r.detail).join(" | ")}`,
        );

        const deletedPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT t.payload_json
          FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NOT NULL
        `;
        assert.ok(
          deletedPlan.some((row) =>
            row.detail.includes("orchestration_v2_projection_threads_deleted_idx"),
          ),
          `Expected deleted-thread cleanup query to use deleted_idx, got: ${deletedPlan.map((r) => r.detail).join(" | ")}`,
        );
      }),
  );
});
