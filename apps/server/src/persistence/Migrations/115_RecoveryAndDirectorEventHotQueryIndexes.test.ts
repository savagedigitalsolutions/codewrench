import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../Layers/Sqlite.ts";
import { runMigrations } from "../Migrations.ts";

const layer = it.layer(SqlitePersistenceMemory);

layer("115_RecoveryAndDirectorEventHotQueryIndexes", (it) => {
  it.effect(
    "creates director_events, pending provider_threads, and active provider_sessions indexes and serves hot queries via indexed plans",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 115 });

        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name
          FROM sqlite_master
          WHERE type = 'index'
            AND name IN (
              'director_events_kind_sequence_idx',
              'orchestration_v2_projection_provider_threads_pending_recovery_idx',
              'orchestration_v2_projection_provider_sessions_active_idx'
            )
          ORDER BY name ASC
        `;

        assert.deepStrictEqual(
          indexes.map((row) => row.name),
          [
            "director_events_kind_sequence_idx",
            "orchestration_v2_projection_provider_sessions_active_idx",
            "orchestration_v2_projection_provider_threads_pending_recovery_idx",
          ],
        );

        // 1. AccountPlacement.readLastMoves uses director_events_kind_sequence_idx with no temp B-tree
        const directorEventsPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT lane_agent_id, detail_json
          FROM director_events
          WHERE kind = 'lane.account_assigned'
          ORDER BY sequence
        `;
        const directorEventsDetails = directorEventsPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          directorEventsDetails.includes("director_events_kind_sequence_idx"),
          `Expected director_events query to use kind_sequence_idx, got: ${directorEventsDetails}`,
        );
        assert.isFalse(
          directorEventsDetails.includes("USE TEMP B-TREE FOR ORDER BY"),
          `Expected director_events query to avoid temp B-tree sort, got: ${directorEventsDetails}`,
        );

        // 2. listRecoveryThreadIds pending_provider_threads CTE uses partial index
        const pendingProviderThreadsPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT provider_thread_id, thread_id, owner_node_id
          FROM orchestration_v2_projection_provider_threads
          WHERE status = 'active'
            OR CASE WHEN json_valid(payload_json)
              THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
              ELSE 0 END
        `;
        const pendingPtDetails = pendingProviderThreadsPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          pendingPtDetails.includes(
            "orchestration_v2_projection_provider_threads_pending_recovery_idx",
          ),
          `Expected pending_provider_threads query to use pending_recovery_idx, got: ${pendingPtDetails}`,
        );

        // 3. listRecoveryThreadIds runtime-reconcile session branch uses partial covering index
        const activeSessionsPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT MIN(bindings.thread_id)
          FROM orchestration_v2_projection_provider_sessions AS sessions
          CROSS JOIN orchestration_v2_projection_provider_session_bindings AS bindings
            ON bindings.provider_session_id = sessions.provider_session_id
          INNER JOIN orchestration_v2_projection_threads AS bound_thread
            ON bound_thread.thread_id = bindings.thread_id
            AND bound_thread.deleted_at IS NULL
          WHERE sessions.status NOT IN ('stopped', 'error')
          GROUP BY sessions.provider_session_id
        `;
        const activeSessionsDetails = activeSessionsPlan.map((row) => row.detail).join(" | ");
        assert.isTrue(
          activeSessionsDetails.includes(
            "orchestration_v2_projection_provider_sessions_active_idx",
          ),
          `Expected active sessions branch to use provider_sessions_active_idx, got: ${activeSessionsDetails}`,
        );
      }),
  );
});
