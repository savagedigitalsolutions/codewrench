import {
  RoutingDecision,
  type RoutingOutcomeKind,
  type RoutingDailyDiagnostics,
  type RoutingScorecard,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import { deriveAttemptOutcome, emptyOutcomeCounts } from "./routingOutcomes.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export class RoutingDecisionStoreError extends Schema.TaggedError<RoutingDecisionStoreError>()(
  "RoutingDecisionStoreError",
  {},
) {}

/** One standing pick and what its thread ran afterwards, split the way prices are. */
export interface MovedThread {
  readonly decidedAt: string;
  readonly fromModel: string;
  readonly toModel: string;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
}

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const RECENT = 10;
const encode = Schema.encodeEffect(Schema.fromJsonString(RoutingDecision));
const decode = Schema.decodeEffect(Schema.fromJsonString(RoutingDecision));
const storage = () => new RoutingDecisionStoreError();

export class RoutingDecisionStore extends Context.Service<
  RoutingDecisionStore,
  {
    /** Explicit evidence only; replay of the same attempt/evidence is idempotent. */
    readonly recordOutcomeEvidence: (input: {
      readonly attemptId: string;
      readonly kind: "verified_success" | "user_correction" | "task_quality_failure";
      readonly evidenceId: string;
    }) => Effect.Effect<void, RoutingDecisionStoreError>;
    /** Exact Try Stronger prompt only; called before routing the submitted user message. */
    readonly recordUserCorrection: (input: {
      readonly threadId: string;
      readonly messageId: string;
      readonly text: string;
    }) => Effect.Effect<boolean, RoutingDecisionStoreError>;
    readonly qualityHistoryForThread: (
      threadId: string,
      taskId?: string,
    ) => Effect.Effect<
      {
        readonly outcomes: ReadonlyArray<{
          readonly taskId: string;
          readonly turnId: string;
          readonly kind: RoutingOutcomeKind;
          readonly evidence?: string;
        }>;
        /** Counts all retained escalation decisions for this task, never the 50-row UI slice. */
        readonly escalationsForTask: number;
      },
      RoutingDecisionStoreError
    >;
    readonly daily: Effect.Effect<RoutingDailyDiagnostics, RoutingDecisionStoreError>;
    /** Idempotent per command, so a replayed dispatch does not count twice. */
    readonly record: (decision: RoutingDecision) => Effect.Effect<void, RoutingDecisionStoreError>;
    readonly lastForThread: (
      threadId: string,
    ) => Effect.Effect<RoutingDecision | null, RoutingDecisionStoreError>;
    readonly forThread: (
      threadId: string,
    ) => Effect.Effect<ReadonlyArray<RoutingDecision>, RoutingDecisionStoreError>;
    readonly markOverridden: (commandId: string) => Effect.Effect<void, RoutingDecisionStoreError>;
    readonly scorecard: Effect.Effect<RoutingScorecard, RoutingDecisionStoreError>;
    /**
     * Every applied pick that moved a thread to another model and still stands, with the tokens
     * the thread then ran on that model, and what Jev has been paid in all.
     */
    readonly movedThreads: Effect.Effect<
      { readonly moves: ReadonlyArray<MovedThread>; readonly jevMicroUsd: number },
      RoutingDecisionStoreError
    >;
    /**
     * For each account and model Auto-Pilot sent threads to since `since`: how many picks, and how
     * many have explicit task-quality evidence. Infrastructure and overrides are not quality.
     */
    readonly modelRecords: (since: string) => Effect.Effect<
      ReadonlyArray<{
        readonly instanceId: string;
        readonly model: string;
        readonly picks: number;
        readonly problems: number;
      }>,
      RoutingDecisionStoreError
    >;
    /** Applied picks that moved a thread since `since`, for the weekly summary. */
    readonly movesSince: (since: string) => Effect.Effect<
      ReadonlyArray<{
        readonly commandId: string;
        readonly fromInstanceId: string;
        readonly toInstanceId: string;
      }>,
      RoutingDecisionStoreError
    >;
    /** Threads Trial Run would have moved, with the tokens they ran where they were. */
    readonly trialThreads: Effect.Effect<ReadonlyArray<MovedThread>, RoutingDecisionStoreError>;
  }
>()("t3/routing/RoutingDecisionStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const read = (row: { decision_json: string; overridden: number }) =>
    decode(row.decision_json).pipe(
      Effect.map((decision) => ({ ...decision, overridden: row.overridden === 1 })),
      Effect.mapError(storage),
    );
  const record = Effect.fn("RoutingDecisionStore.record")(function* (decision: RoutingDecision) {
    const body = yield* encode(decision).pipe(Effect.mapError(storage));
    const changed =
      decision.fromInstanceId !== decision.toInstanceId ||
      decision.fromModel !== decision.toModel ||
      decision.fromEffort !== decision.toEffort;
    yield* sql`INSERT OR IGNORE INTO workbench_routing_decisions(command_id,thread_id,decided_at,changed,decision_json)
      VALUES (${decision.commandId},${decision.threadId},${decision.decidedAt},${changed ? 1 : 0},${body})`.pipe(
      Effect.mapError(storage),
    );
    // Time-bound retention preserves every decision in the recent 24h even above 500/day.
    // Changed decisions still back lifetime savings; only unchanged detail is pruned.
    const cutoff = DateTime.formatIso(
      DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - RETENTION_MS),
    );
    yield* sql`DELETE FROM workbench_routing_decisions WHERE changed=0 AND decided_at < ${cutoff}
      AND coalesce(json_extract(decision_json,'$.diagnostics.shadow.reason'),'')<>'quality_escalation'
      AND coalesce(json_extract(decision_json,'$.diagnostics.reasonCode'),'')<>'quality_escalation'`.pipe(
      Effect.mapError(storage),
    );
  });
  const lastForThread = Effect.fn("RoutingDecisionStore.lastForThread")(function* (
    threadId: string,
  ) {
    const [row] = yield* sql<{ decision_json: string; overridden: number }>`
      SELECT decision_json,overridden FROM workbench_routing_decisions
      WHERE thread_id=${threadId} ORDER BY decided_at DESC LIMIT 1`.pipe(Effect.mapError(storage));
    return row ? yield* read(row) : null;
  });
  const forThread = Effect.fn("RoutingDecisionStore.forThread")(function* (threadId: string) {
    const rows = yield* sql<{ decision_json: string; overridden: number }>`
      SELECT decision_json,overridden FROM workbench_routing_decisions
      WHERE thread_id=${threadId} ORDER BY decided_at DESC LIMIT 50`.pipe(Effect.mapError(storage));
    return yield* Effect.forEach(rows, read);
  });
  const markOverridden = Effect.fn("RoutingDecisionStore.markOverridden")(function* (
    commandId: string,
  ) {
    yield* sql`UPDATE workbench_routing_decisions SET overridden=1 WHERE command_id=${commandId}`.pipe(
      Effect.mapError(storage),
    );
  });
  const recordOutcomeEvidence = Effect.fn("RoutingDecisionStore.recordOutcomeEvidence")(
    function* (input: {
      readonly attemptId: string;
      readonly kind: "verified_success" | "user_correction" | "task_quality_failure";
      readonly evidenceId: string;
    }) {
      if (input.evidenceId.trim().length === 0 || input.evidenceId.length > 256) {
        return yield* storage();
      }
      const now = yield* Clock.currentTimeMillis;
      const cutoff = DateTime.formatIso(DateTime.makeUnsafe(now - RETENTION_MS));
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM workbench_routing_outcome_evidence WHERE observed_at < ${cutoff}`;
            // Require a real attempt. Corrections can supersede verification; replay cannot erase them.
            yield* sql`INSERT INTO workbench_routing_outcome_evidence
        (attempt_id,kind,evidence_id,observed_at)
        SELECT attempt_id,${input.kind},${input.evidenceId},${DateTime.formatIso(DateTime.makeUnsafe(now))}
        FROM orchestration_v2_projection_run_attempts WHERE attempt_id=${input.attemptId}
        ON CONFLICT(attempt_id) DO UPDATE SET kind=excluded.kind,
          evidence_id=excluded.evidence_id, observed_at=excluded.observed_at
        WHERE workbench_routing_outcome_evidence.kind='verified_success'
          AND excluded.kind IN ('user_correction','task_quality_failure')`;
          }),
        )
        .pipe(Effect.mapError(storage));
    },
  );
  const recordUserCorrection = Effect.fn("RoutingDecisionStore.recordUserCorrection")(
    function* (input: {
      readonly threadId: string;
      readonly messageId: string;
      readonly text: string;
    }) {
      if (
        input.text !== "That didn't work. Please try that again." ||
        input.messageId.length === 0 ||
        input.messageId.length > 200
      )
        return false;
      const evidenceId = `user-correction:${input.messageId}`;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [existing] = yield* sql<{ attempt_id: string }>`
        SELECT e.attempt_id FROM workbench_routing_outcome_evidence e
        JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id=e.attempt_id
        WHERE e.evidence_id=${evidenceId} AND a.thread_id=${input.threadId}`;
            if (existing) return true;
            // Choose the immediately preceding run, not an older success behind a failed/active run.
            // A replay after this message has started uses its durable ordinal as the boundary.
            // Scope provenance lookups to this thread instead of joining the global view, which
            // otherwise forces SQLite to materialize every attempt across all threads.
            const [previous] = yield* sql<{ attempt_id: string }>`
        WITH current_boundary AS (
          SELECT current.ordinal FROM orchestration_v2_projection_runs current
          JOIN orchestration_v2_projection_run_attempts current_a ON current_a.run_id=current.run_id
          JOIN orchestration_events ce ON ce.sequence=(
            SELECT initial.sequence FROM orchestration_events initial
            WHERE initial.stream_id=${input.threadId}
              AND initial.event_type IN ('run.created','run.updated')
              AND json_extract(initial.payload_json,'$.id')=+current_a.run_id
              AND json_extract(initial.payload_json,'$.activeAttemptId')=+current_a.attempt_id
            ORDER BY initial.sequence LIMIT 1)
          WHERE current.thread_id=${input.threadId}
            AND json_extract(ce.payload_json,'$.userMessageId')=${input.messageId}
          LIMIT 1
        ),
        prior_attempt AS MATERIALIZED (
          SELECT r.thread_id,a.attempt_id,a.run_id,a.provider_instance_id
          FROM orchestration_v2_projection_runs r
          JOIN orchestration_v2_projection_run_attempts a ON a.run_id=r.run_id
          WHERE r.run_id=(SELECT prior.run_id FROM orchestration_v2_projection_runs prior
            WHERE prior.thread_id=${input.threadId}
              AND prior.ordinal < coalesce((SELECT ordinal FROM current_boundary),9223372036854775807)
            ORDER BY prior.ordinal DESC LIMIT 1)
            AND r.status='completed' AND a.status='completed'
            AND a.attempt_ordinal=(SELECT max(latest.attempt_ordinal)
              FROM orchestration_v2_projection_run_attempts latest WHERE latest.run_id=r.run_id)
        )
        SELECT pa.attempt_id FROM prior_attempt pa
        JOIN orchestration_events e ON e.sequence=(
          SELECT initial.sequence FROM orchestration_events initial
          WHERE initial.stream_id=pa.thread_id
            AND initial.event_type IN ('run.created','run.updated')
            AND json_extract(initial.payload_json,'$.id')=+pa.run_id
            AND json_extract(initial.payload_json,'$.activeAttemptId')=+pa.attempt_id
          ORDER BY initial.sequence LIMIT 1)
        WHERE EXISTS (SELECT 1 FROM workbench_routing_decisions d
          WHERE d.thread_id=pa.thread_id AND json_extract(d.decision_json,'$.applied')=1
            AND json_extract(d.decision_json,'$.messageId')=json_extract(e.payload_json,'$.userMessageId')
            AND json_extract(d.decision_json,'$.toInstanceId')=json_extract(e.payload_json,'$.modelSelection.instanceId')
            AND json_extract(e.payload_json,'$.modelSelection.instanceId')=pa.provider_instance_id
            AND json_extract(d.decision_json,'$.toModel')=json_extract(e.payload_json,'$.modelSelection.model'))`;
            if (!previous) return false;
            yield* recordOutcomeEvidence({
              attemptId: previous.attempt_id,
              kind: "user_correction",
              evidenceId,
            });
            return true;
          }),
        )
        .pipe(Effect.mapError(storage));
    },
  );
  const qualityHistoryForThread = Effect.fn("RoutingDecisionStore.qualityHistoryForThread")(
    function* (threadId: string, taskId = threadId) {
      // Materialize only this thread's latest 50 attempts first so SQLite looks up event
      // provenance for <= 50 rows via workbench_routing_attempt_event instead of materializing
      // workbench_routing_attempt_provenance across every attempt in the entire database.
      const rows = yield* sql<{
        attempt_id: string;
        task_id: string | null;
        status: string;
        evidence: RoutingOutcomeKind | null;
        evidence_id: string | null;
        failure_class: string | null;
        failure_code: string | null;
      }>`WITH recent AS MATERIALIZED (
        SELECT a.attempt_id,a.run_id,a.thread_id,a.root_node_id,a.provider_turn_id,a.status,
          r.ordinal,a.attempt_ordinal
        FROM orchestration_v2_projection_run_attempts a
        JOIN orchestration_v2_projection_runs r ON r.run_id=a.run_id
        WHERE a.thread_id=${threadId}
          AND a.status IN ('completed','failed','interrupted','cancelled','superseded')
        ORDER BY r.ordinal DESC,a.attempt_ordinal DESC LIMIT 50
      ),
      prov AS (
        SELECT recent.attempt_id,
          json_extract(e.payload_json,'$.userMessageId') AS message_id,
          json_extract(e.payload_json,'$.modelSelection.instanceId') AS instance_id,
          json_extract(e.payload_json,'$.modelSelection.model') AS model
        FROM recent
        JOIN orchestration_events e ON e.sequence=(
          SELECT initial.sequence FROM orchestration_events initial
          WHERE initial.stream_id=recent.thread_id
            AND initial.event_type IN ('run.created','run.updated')
            AND json_extract(initial.payload_json,'$.id')=+recent.run_id
            AND json_extract(initial.payload_json,'$.activeAttemptId')=+recent.attempt_id
          ORDER BY initial.sequence LIMIT 1)
      )
      SELECT a.attempt_id,a.status,e.kind AS evidence,e.evidence_id,
      (SELECT coalesce(json_extract(d.decision_json,'$.diagnostics.taskId'),d.thread_id)
        FROM workbench_routing_decisions d
        WHERE d.thread_id=a.thread_id AND json_extract(d.decision_json,'$.applied')=1
          AND json_extract(d.decision_json,'$.messageId')=p.message_id
          AND json_extract(d.decision_json,'$.toInstanceId')=p.instance_id
          AND json_extract(d.decision_json,'$.toModel')=p.model
        ORDER BY d.decided_at,d.command_id LIMIT 1) AS task_id,
      json_extract(i.payload_json,'$.failure.class') AS failure_class,
      json_extract(i.payload_json,'$.failure.code') AS failure_code
      FROM recent a
      LEFT JOIN prov p ON p.attempt_id=a.attempt_id
      LEFT JOIN workbench_routing_outcome_evidence e ON e.attempt_id=a.attempt_id
      LEFT JOIN orchestration_v2_projection_turn_items i ON i.turn_item_id=(
        SELECT ti.turn_item_id FROM orchestration_v2_projection_turn_items ti
        WHERE ti.thread_id=a.thread_id AND ti.type='error'
          AND +ti.run_id=a.run_id AND ti.node_id=a.root_node_id
          AND (ti.provider_turn_id=a.provider_turn_id OR a.provider_turn_id IS NULL)
        ORDER BY ti.updated_at DESC,ti.turn_item_id DESC LIMIT 1)
      ORDER BY a.ordinal DESC,a.attempt_ordinal DESC`.pipe(Effect.mapError(storage));
      const [escalations] = yield* sql<{ count: number }>`SELECT count(*) AS count
      FROM workbench_routing_decisions WHERE thread_id=${threadId}
        AND coalesce(json_extract(decision_json,'$.diagnostics.taskId'),thread_id)=${taskId}
        AND (json_extract(decision_json,'$.diagnostics.shadow.reason')='quality_escalation'
          OR json_extract(decision_json,'$.diagnostics.reasonCode')='quality_escalation')`.pipe(
        Effect.mapError(storage),
      );
      return {
        outcomes: rows.toReversed().map((row) => ({
          taskId: row.task_id ?? threadId,
          turnId: row.attempt_id,
          kind:
            row.evidence ??
            deriveAttemptOutcome({
              status: row.status,
              failureClass: row.failure_class,
              failureCode: row.failure_code,
            }),
          ...(row.evidence_id === null ? {} : { evidence: row.evidence_id }),
        })),
        escalationsForTask: escalations?.count ?? 0,
      };
    },
  );
  const daily = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const since = DateTime.formatIso(DateTime.makeUnsafe(now - 24 * 60 * 60 * 1000));
    const until = DateTime.formatIso(DateTime.makeUnsafe(now));
    const [counts] = yield* sql<{
      decisions: number;
      changed: number;
      applied: number;
      without_diagnostics: number;
      retained: number;
      model_changes: number;
      account_failovers: number;
      escalations: number;
      classification_ms: number;
      timeouts: number;
    }>`SELECT count(*) AS decisions, coalesce(sum(changed),0) AS changed,
      coalesce(sum(json_extract(decision_json,'$.applied')=1),0) AS applied,
      coalesce(sum(json_type(decision_json,'$.diagnostics') IS NULL),0) AS without_diagnostics,
      coalesce(sum(json_extract(decision_json,'$.fromModel')=json_extract(decision_json,'$.toModel')
        AND json_extract(decision_json,'$.fromInstanceId')=json_extract(decision_json,'$.toInstanceId')),0) AS retained,
      coalesce(sum(json_extract(decision_json,'$.applied')=1
        AND json_extract(decision_json,'$.fromModel')<>json_extract(decision_json,'$.toModel')),0) AS model_changes,
      coalesce(sum(json_extract(decision_json,'$.applied')=1
        AND json_extract(decision_json,'$.fromInstanceId')<>json_extract(decision_json,'$.toInstanceId')
        AND json_extract(decision_json,'$.diagnostics.reasonCode')='usage_limit_failover'),0) AS account_failovers,
      coalesce(sum(json_extract(decision_json,'$.applied')=1 AND changed=1
        AND json_extract(decision_json,'$.diagnostics.reasonCode')='quality_escalation'),0) AS escalations,
      coalesce(sum(max(0,coalesce(json_extract(decision_json,'$.diagnostics.classificationMs'),0))),0) AS classification_ms,
      coalesce(sum(json_extract(decision_json,'$.diagnostics.classificationSource')='timeout'
        OR json_extract(decision_json,'$.diagnostics.reasonCode')='classification_timeout'),0) AS timeouts
      FROM workbench_routing_decisions WHERE decided_at >= ${since} AND decided_at <= ${until}`.pipe(
      Effect.mapError(storage),
    );
    // One row per durable attempt, independent of provider-turn retries or event replay.
    // Only exact user-message/account/model matches can attribute a run to a pick.
    // Materialize the 24-hour window on routed threads first via the completedAt index so
    // provenance lookup only touches the handful of completed attempts in range.
    const rows = yield* sql<{
      status: string;
      evidence: RoutingOutcomeKind | null;
      failure_class: string | null;
      failure_code: string | null;
    }>`WITH completed AS MATERIALIZED (
        SELECT a.attempt_id, a.run_id, a.thread_id, a.root_node_id, a.provider_turn_id,
          a.provider_instance_id, a.status
        FROM orchestration_v2_projection_run_attempts a
        WHERE json_extract(a.payload_json,'$.completedAt') >= ${since}
          AND json_extract(a.payload_json,'$.completedAt') <= ${until}
          AND EXISTS (
            SELECT 1 FROM workbench_routing_decisions d
            WHERE d.thread_id=a.thread_id AND json_extract(d.decision_json,'$.applied')=1
          )
      ),
      prov AS (
        SELECT completed.attempt_id,
          json_extract(e.payload_json,'$.userMessageId') AS message_id,
          json_extract(e.payload_json,'$.modelSelection.instanceId') AS instance_id,
          json_extract(e.payload_json,'$.modelSelection.model') AS model
        FROM completed
        JOIN orchestration_events e ON e.sequence=(
          SELECT initial.sequence FROM orchestration_events initial
          WHERE initial.stream_id=completed.thread_id
            AND initial.event_type IN ('run.created','run.updated')
            AND json_extract(initial.payload_json,'$.id')=+completed.run_id
            AND json_extract(initial.payload_json,'$.activeAttemptId')=+completed.attempt_id
          ORDER BY initial.sequence LIMIT 1)
      )
      SELECT a.status, e.kind AS evidence,
      json_extract(i.payload_json,'$.failure.class') AS failure_class,
      json_extract(i.payload_json,'$.failure.code') AS failure_code
      FROM completed a
      JOIN orchestration_v2_projection_runs r ON r.run_id=a.run_id
      JOIN prov p ON p.attempt_id=a.attempt_id
      LEFT JOIN workbench_routing_outcome_evidence e ON e.attempt_id=a.attempt_id
      LEFT JOIN orchestration_v2_projection_turn_items i ON i.turn_item_id=(
        SELECT ti.turn_item_id FROM orchestration_v2_projection_turn_items ti
        WHERE ti.thread_id=a.thread_id AND ti.type='error'
          AND +ti.run_id=a.run_id AND ti.node_id=a.root_node_id
          AND (ti.provider_turn_id=a.provider_turn_id OR a.provider_turn_id IS NULL)
        ORDER BY ti.updated_at DESC,ti.turn_item_id DESC LIMIT 1)
      WHERE p.instance_id=a.provider_instance_id
        AND EXISTS (SELECT 1 FROM workbench_routing_decisions d
          WHERE d.thread_id=r.thread_id AND json_extract(d.decision_json,'$.applied')=1
            AND json_extract(d.decision_json,'$.messageId')=p.message_id
            AND json_extract(d.decision_json,'$.toInstanceId')=p.instance_id
            AND json_extract(d.decision_json,'$.toModel')=p.model)`.pipe(Effect.mapError(storage));
    const outcomes = emptyOutcomeCounts();
    for (const row of rows) {
      const kind =
        row.evidence ??
        deriveAttemptOutcome({
          status: row.status,
          failureClass: row.failure_class,
          failureCode: row.failure_code,
        });
      outcomes[kind]++;
    }
    return {
      since,
      decisions: counts?.decisions ?? 0,
      changed: counts?.changed ?? 0,
      applied: counts?.applied ?? 0,
      retained: counts?.retained ?? 0,
      modelChanges: counts?.model_changes ?? 0,
      accountFailovers: counts?.account_failovers ?? 0,
      escalations: counts?.escalations ?? 0,
      classificationMs: counts?.classification_ms ?? 0,
      timeouts: counts?.timeouts ?? 0,
      withoutDiagnostics: counts?.without_diagnostics ?? 0,
      outcomes,
    };
  });
  const scorecard = Effect.gen(function* () {
    const [totals] = yield* sql<{
      total: number;
      changed: number | null;
      overridden: number | null;
      split: number | null;
    }>`
      SELECT count(*) AS total, sum(changed) AS changed, sum(overridden) AS overridden,
        sum(json_extract(decision_json,'$.split') IS NOT NULL) AS split
      FROM workbench_routing_decisions`.pipe(Effect.mapError(storage));
    const rows = yield* sql<{ decision_json: string; overridden: number }>`
      SELECT decision_json,overridden FROM workbench_routing_decisions
      ORDER BY decided_at DESC LIMIT ${RECENT}`.pipe(Effect.mapError(storage));
    return {
      total: totals?.total ?? 0,
      changed: totals?.changed ?? 0,
      overridden: totals?.overridden ?? 0,
      split: totals?.split ?? 0,
      recent: yield* Effect.forEach(rows, read),
      daily: yield* daily,
    };
  });
  // Picks that were applied ran on the model Auto-Pilot chose; Trial Run picks ran on the model
  // the thread arrived on. Either way the thread's own tokens are priced both ways.
  const threadsMoved = (applied: boolean) =>
    Effect.gen(function* () {
      const moves = yield* sql<{
        decided_at: string;
        from_model: string;
        to_model: string;
        input_tokens: number | null;
        cached_tokens: number | null;
        output_tokens: number | null;
      }>`
        WITH picked AS (
          SELECT d.command_id, d.decided_at, d.thread_id,
            json_extract(d.decision_json,'$.fromModel') AS from_model,
            json_extract(d.decision_json,'$.toModel') AS to_model,
            json_extract(d.decision_json, ${applied ? "$.toModel" : "$.fromModel"}) AS target_model
          FROM workbench_routing_decisions d
          WHERE d.changed=1 AND d.overridden=0
            AND json_extract(d.decision_json,'$.applied')=${applied ? 1 : 0}
            AND json_extract(d.decision_json,'$.fromModel')<>json_extract(d.decision_json,'$.toModel')
        ),
        usage AS (
          SELECT p.command_id,
            sum(COALESCE(json_extract(t.payload_json,'$.turnTokenUsage.inputTokens'),
              json_extract(t.payload_json,'$.tokenUsage.inputTokens'))) AS input_tokens,
            sum(COALESCE(json_extract(t.payload_json,'$.turnTokenUsage.cachedInputTokens'),
              json_extract(t.payload_json,'$.tokenUsage.cachedInputTokens'))) AS cached_tokens,
            sum(COALESCE(json_extract(t.payload_json,'$.turnTokenUsage.outputTokens'),
              json_extract(t.payload_json,'$.tokenUsage.outputTokens'))) AS output_tokens
          FROM picked p
          JOIN orchestration_v2_projection_runs r ON r.thread_id=p.thread_id
            AND json_extract(r.payload_json,'$.modelSelection.model')=p.target_model
          JOIN orchestration_v2_projection_run_attempts a ON a.run_id=r.run_id
          JOIN orchestration_v2_projection_provider_turns t ON t.run_attempt_id=a.attempt_id
          GROUP BY p.command_id
        )
        SELECT p.decided_at, p.from_model, p.to_model,
          u.input_tokens, u.cached_tokens, u.output_tokens
        FROM picked p
        LEFT JOIN usage u ON u.command_id=p.command_id
        ORDER BY p.decided_at`.pipe(Effect.mapError(storage));
      return moves.map((row) => ({
        decidedAt: row.decided_at,
        fromModel: row.from_model,
        toModel: row.to_model,
        inputTokens: row.input_tokens ?? 0,
        cachedInputTokens: row.cached_tokens ?? 0,
        outputTokens: row.output_tokens ?? 0,
      }));
    });
  const movedThreads = Effect.gen(function* () {
    const moves = yield* threadsMoved(true);
    const [paid] = yield* sql<{ total: number | null }>`
      SELECT sum(actual_micro_usd) AS total FROM workbench_selection_charges
      WHERE state='settled'`.pipe(Effect.mapError(storage));
    return { moves, jevMicroUsd: paid?.total ?? 0 };
  });
  const trialThreads = threadsMoved(false);
  // A standing pick owns later held turns until another applied pick or an actual
  // account/model switch. Event sequence handles steering and equal timestamps; EXISTS
  // caps each standing pick at one problem even when several held turns are corrected.
  // Materialize filtered_evidence and lock join order with CROSS JOIN so SQLite drives
  // problem_attempts from the small evidence set instead of scanning run_attempts.
  const modelRecords = (since: string) =>
    sql<{ instance_id: string; model: string; picks: number; problems: number }>`
      WITH filtered_evidence AS MATERIALIZED (
        SELECT DISTINCT attempt_id
        FROM workbench_routing_outcome_evidence
        WHERE kind IN ('user_correction','task_quality_failure')
      ),
      problem_attempts AS MATERIALIZED (
        SELECT DISTINCT
          a.thread_id,
          p.instance_id,
          p.model,
          p.event_sequence
        FROM filtered_evidence e
        CROSS JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = e.attempt_id
        CROSS JOIN workbench_routing_attempt_provenance p
          ON p.attempt_id = a.attempt_id
          AND p.instance_id = a.provider_instance_id
      ),
      problem_threads AS MATERIALIZED (
        SELECT DISTINCT thread_id FROM problem_attempts
      )
      SELECT instance_id, model, count(*) AS picks, sum(CASE WHEN bad THEN 1 ELSE 0 END) AS problems
      FROM (
        SELECT json_extract(d.decision_json,'$.toInstanceId') AS instance_id,
          json_extract(d.decision_json,'$.toModel') AS model,
          CASE WHEN pt.thread_id IS NULL THEN 0 ELSE EXISTS (
            SELECT 1 FROM problem_attempts pa
            INNER JOIN orchestration_v2_projection_run_attempts started
              ON started.thread_id = pa.thread_id
            INNER JOIN workbench_routing_attempt_provenance origin
              ON origin.attempt_id = started.attempt_id
            WHERE pa.thread_id = d.thread_id
              AND origin.message_id = json_extract(d.decision_json,'$.messageId')
              AND origin.instance_id = json_extract(d.decision_json,'$.toInstanceId')
              AND origin.instance_id = started.provider_instance_id
              AND origin.model = json_extract(d.decision_json,'$.toModel')
              AND pa.instance_id = origin.instance_id
              AND pa.model = origin.model
              AND pa.event_sequence >= origin.event_sequence
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_run_attempts boundary_attempt
                JOIN workbench_routing_attempt_provenance boundary
                  ON boundary.attempt_id = boundary_attempt.attempt_id
                WHERE boundary_attempt.thread_id = d.thread_id
                  AND boundary.event_sequence > origin.event_sequence
                  AND boundary.event_sequence <= pa.event_sequence
                  AND (boundary.instance_id <> origin.instance_id OR boundary.model <> origin.model
                    OR EXISTS (
                      SELECT 1 FROM workbench_routing_decisions next
                      WHERE next.thread_id = d.thread_id AND next.command_id <> d.command_id
                        AND next.changed = 1 AND json_extract(next.decision_json,'$.applied') = 1
                        AND json_extract(next.decision_json,'$.messageId') = boundary.message_id
                        AND json_extract(next.decision_json,'$.toInstanceId') = boundary.instance_id
                        AND json_extract(next.decision_json,'$.toModel') = boundary.model
                    ))
              )
          ) END AS bad
        FROM workbench_routing_decisions d
        LEFT JOIN problem_threads pt ON pt.thread_id = d.thread_id
        WHERE d.changed=1 AND d.decided_at >= ${since}
          AND json_extract(d.decision_json,'$.applied')=1
      )
      GROUP BY instance_id, model`.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          instanceId: row.instance_id,
          model: row.model,
          picks: row.picks,
          problems: row.problems,
        })),
      ),
      Effect.mapError(storage),
    );
  const movesSince = (since: string) =>
    sql<{ command_id: string; from_instance_id: string; to_instance_id: string }>`
      SELECT d.command_id,
        json_extract(d.decision_json,'$.fromInstanceId') AS from_instance_id,
        json_extract(d.decision_json,'$.toInstanceId') AS to_instance_id
      FROM workbench_routing_decisions d
      WHERE d.changed=1 AND d.decided_at >= ${since}
        AND json_extract(d.decision_json,'$.applied')=1
        AND json_extract(d.decision_json,'$.fromInstanceId')<>json_extract(d.decision_json,'$.toInstanceId')`.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          commandId: row.command_id,
          fromInstanceId: row.from_instance_id,
          toInstanceId: row.to_instance_id,
        })),
      ),
      Effect.mapError(storage),
    );
  return RoutingDecisionStore.of({
    record,
    recordOutcomeEvidence,
    recordUserCorrection,
    qualityHistoryForThread,
    daily,
    lastForThread,
    forThread,
    markOverridden,
    scorecard,
    movedThreads,
    trialThreads,
    modelRecords,
    movesSince,
  });
});

export const layer = Layer.effect(RoutingDecisionStore, make);
