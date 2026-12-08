import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // IF NOT EXISTS throughout: the Agents-tab release line ran this same migration as 85
  // (RoutingOutcomeEvidence), so a database from that line can reach here with these objects.
  // Only explicit quality evidence belongs here. Lifecycle outcomes are derived from durable
  // attempts, so restart/replay cannot duplicate observations or leave an observer behind.
  yield* sql`CREATE TABLE IF NOT EXISTS workbench_routing_outcome_evidence (
    attempt_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('verified_success','user_correction','task_quality_failure')),
    evidence_id TEXT NOT NULL,
    observed_at TEXT NOT NULL
  )`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS workbench_routing_outcome_evidence_id ON workbench_routing_outcome_evidence(evidence_id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS workbench_routing_outcome_evidence_time ON workbench_routing_outcome_evidence(observed_at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS workbench_routing_attempt_event ON orchestration_events(
    stream_id,json_extract(payload_json,'$.id'),json_extract(payload_json,'$.activeAttemptId'),sequence
  ) WHERE event_type IN ('run.created','run.updated')`;
  // A run can change message and model when steering restarts it. Its first event naming an
  // attempt is immutable provenance; the mutable run projection is not historical evidence.
  yield* sql`CREATE VIEW IF NOT EXISTS workbench_routing_attempt_provenance AS
    SELECT a.attempt_id,e.sequence AS event_sequence,
      json_extract(e.payload_json,'$.userMessageId') AS message_id,
      json_extract(e.payload_json,'$.modelSelection.instanceId') AS instance_id,
      json_extract(e.payload_json,'$.modelSelection.model') AS model
    FROM orchestration_v2_projection_run_attempts a
    JOIN orchestration_events e ON e.sequence=(
      SELECT initial.sequence FROM orchestration_events initial
      WHERE initial.stream_id=a.thread_id AND initial.event_type IN ('run.created','run.updated')
        AND json_extract(initial.payload_json,'$.id')=a.run_id
        AND json_extract(initial.payload_json,'$.activeAttemptId')=a.attempt_id
      ORDER BY initial.sequence LIMIT 1)`;
  yield* sql`CREATE INDEX IF NOT EXISTS workbench_routing_decisions_time ON workbench_routing_decisions(decided_at)`;
});
