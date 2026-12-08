import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** Only withdraw questions issued by the kernel. Worker questions use the same question kind. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE director_items ADD COLUMN handling_reason TEXT`;
  yield* sql`WITH legacy AS (
    SELECT i.id, CASE
      WHEN i.question GLOB '*" failed [0-9]* time*. *Run it again, or cancel it?' THEN 'final_failure'
      WHEN i.question GLOB '*" depends on work that did not finish. Run it anyway, or cancel it?' THEN 'dependency_failed'
      WHEN i.question GLOB '*" is stuck: * Run it again, or cancel it?' THEN 'evidence_blocked'
    END AS reason
    FROM director_items i
    JOIN director_events e ON e.sequence = (
      SELECT MAX(sequence) FROM director_events
      WHERE item_id = i.id AND kind IN ('item.escalate', 'item.escalated')
    )
    WHERE i.state = 'needs_owner' AND i.question_kind = 'run_again'
      AND e.kind = 'item.escalate' AND e.actor = 'kernel'
      AND json_extract(e.detail_json, '$.question') = i.question
      AND json_extract(e.detail_json, '$.error') IS NOT NULL
  )
  UPDATE director_items SET state = 'queued', handling_reason = legacy.reason,
    question = NULL, question_kind = NULL, question_choices_json = NULL, source_cleared_at = NULL,
    planner_requested_at = NULL, hold_reason = NULL, lease_expires_at = NULL, next_attempt_at = NULL,
    revision = revision + 1
  FROM legacy WHERE director_items.id = legacy.id AND legacy.reason IS NOT NULL`;
});
