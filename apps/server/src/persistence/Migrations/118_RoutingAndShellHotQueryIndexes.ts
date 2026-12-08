import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Targeted covering/partial indexes and provenance view fix for routing analytics:
 * - `workbench_routing_decisions_summary_idx`: covering expression index for
 *   `RoutingDecisionStore.scorecard` totals so SQLite avoids scanning tens of
 *   megabytes of `decision_json` overflow pages.
 * - `workbench_routing_decisions_changed_applied_idx`: partial index for
 *   `RoutingDecisionStore.threadsMoved` and `modelRecords` over changed picks.
 * - `orchestration_v2_projection_run_attempts_completed_at_idx`: partial
 *   expression index for `RoutingDecisionStore.daily`'s 24-hour completed-attempt
 *   window.
 * - `workbench_routing_attempt_provenance` view update: apply unary `+` to
 *   `a.run_id` and `a.attempt_id` so SQLite's TEXT-vs-NONE affinity mismatch no
 *   longer prevents using the 2nd and 3rd expression columns of
 *   `workbench_routing_attempt_event`.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS workbench_routing_decisions_summary_idx
    ON workbench_routing_decisions(
      changed,
      overridden,
      (json_extract(decision_json, '$.split') IS NOT NULL)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS workbench_routing_decisions_changed_applied_idx
    ON workbench_routing_decisions(
      overridden,
      json_extract(decision_json, '$.applied'),
      decided_at
    )
    WHERE changed = 1
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_run_attempts_completed_at_idx
    ON orchestration_v2_projection_run_attempts(
      json_extract(payload_json, '$.completedAt')
    )
    WHERE json_extract(payload_json, '$.completedAt') IS NOT NULL
  `;

  yield* sql`DROP VIEW IF EXISTS workbench_routing_attempt_provenance`;
  yield* sql`
    CREATE VIEW workbench_routing_attempt_provenance AS
    SELECT a.attempt_id, e.sequence AS event_sequence,
      json_extract(e.payload_json, '$.userMessageId') AS message_id,
      json_extract(e.payload_json, '$.modelSelection.instanceId') AS instance_id,
      json_extract(e.payload_json, '$.modelSelection.model') AS model
    FROM orchestration_v2_projection_run_attempts a
    JOIN orchestration_events e ON e.sequence = (
      SELECT initial.sequence FROM orchestration_events initial
      WHERE initial.stream_id = a.thread_id
        AND initial.event_type IN ('run.created', 'run.updated')
        AND json_extract(initial.payload_json, '$.id') = +a.run_id
        AND json_extract(initial.payload_json, '$.activeAttemptId') = +a.attempt_id
      ORDER BY initial.sequence LIMIT 1
    )
  `;
});
