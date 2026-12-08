import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Partial indexes for hot queries that otherwise scan full projection tables:
 * - ScheduledTaskRuns.list filters user messages by payload_json $.scheduledTaskId
 *   (only a tiny fraction of all user messages belong to scheduled tasks).
 * - Runtime recovery queries active nodes by (thread_id, status) where status is
 *   non-terminal (pending/starting/running/waiting).
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_scheduled_task_idx
    ON orchestration_v2_projection_messages(
      json_extract(payload_json, '$.scheduledTaskId'),
      created_at DESC,
      message_id DESC
    )
    WHERE role = 'user'
      AND json_extract(payload_json, '$.scheduledTaskId') IS NOT NULL
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_nodes_active_idx
    ON orchestration_v2_projection_nodes(thread_id, status)
    WHERE status IN ('pending', 'starting', 'running', 'waiting')
  `;
});
