import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // ProjectionStore.getSettlementCandidates runs every minute over unarchived,
  // unpinned threads that are not yet settled and have auto-settle enabled.
  // Narrowing the partial index beyond threads_settlement_idx skips settled
  // threads (~90% of active threads) while preserving ORDER BY updated_at, thread_id.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_settle_candidates_idx
    ON orchestration_v2_projection_threads(updated_at ASC, thread_id ASC)
    WHERE deleted_at IS NULL
      AND json_extract(payload_json, '$.archivedAt') IS NULL
      AND json_extract(payload_json, '$.pinnedAt') IS NULL
      AND json_extract(payload_json, '$.settledOverride') IS NULL
      AND json_extract(payload_json, '$.autoSettleDisabledAt') IS NULL
  `;

  // ProjectionStore.getArchiveCandidates runs every minute filtering settled
  // agent/system threads with settledAt < cutoff. Indexing settledAt lets
  // SQLite range-seek only overdue candidates instead of scanning all active threads.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_archive_candidates_idx
    ON orchestration_v2_projection_threads(
      json_extract(payload_json, '$.settledAt') ASC,
      thread_id ASC
    )
    WHERE deleted_at IS NULL
      AND json_extract(payload_json, '$.archivedAt') IS NULL
      AND json_extract(payload_json, '$.pinnedAt') IS NULL
      AND json_extract(payload_json, '$.settledOverride') = 'settled'
      AND json_extract(payload_json, '$.settledAt') IS NOT NULL
      AND json_extract(payload_json, '$.createdBy') IN ('agent', 'system')
  `;

  // ProjectionStore.getInheritedPinThreadIds queries pinned threads that have
  // a parent thread. A tiny partial index avoids a full table scan on pin/unpin.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_pinned_lineage_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NULL
      AND json_extract(payload_json, '$.pinnedAt') IS NOT NULL
      AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
  `;

  // StorageCleanup.cleanWorktrees queries soft-deleted threads. A sparse partial
  // index avoids a full table scan over all threads when checking deleted worktrees.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_deleted_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NOT NULL
  `;
});
