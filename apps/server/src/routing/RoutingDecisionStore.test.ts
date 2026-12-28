import { ProviderInstanceId, type RoutingDecision } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Statement from "effect/unstable/sql/Statement";
import * as SqlitePersistence from "../persistence/Layers/Sqlite.ts";
import * as RoutingDecisionStore from "./RoutingDecisionStore.ts";

const memory = RoutingDecisionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.SqlitePersistenceMemory),
);
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const now = "2026-10-22T12:00:00.000Z";
const decision = (id: string): RoutingDecision => ({
  commandId: id,
  threadId: "thread",
  messageId: `message:${id}`,
  decidedAt: now,
  mode: "automatic",
  judge: "local",
  capability: "standard",
  effort: "medium",
  fromInstanceId: ProviderInstanceId.make("old"),
  fromModel: "old",
  fromEffort: null,
  toInstanceId: ProviderInstanceId.make("account"),
  toModel: "model",
  toEffort: null,
  applied: true,
  reason: "test",
  overridden: false,
});
const attempt = (
  id: string,
  status: string,
  ordinal: number,
  failureClass?: string,
  selection = { instanceId: "account", model: "model" },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const payload = encode({
      userMessageId: `message:${id}`,
      id,
      activeAttemptId: id,
      modelSelection: selection,
    });
    yield* sql`INSERT INTO orchestration_events
      (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json,application_event_version)
      VALUES (${id},'thread','thread',${ordinal},'run.created',${now},'server',${payload},'{}',2)`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
    (run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
    VALUES (${id},'thread',${ordinal},${selection.instanceId},${selection.instanceId},${status},${now},${payload})`;
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
    (attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_instance_id,provider_thread_id,status,payload_json)
    VALUES (${id},'thread',${id},1,${id},${selection.instanceId},${selection.instanceId},'native',${status},${encode({ completedAt: now })})`;
    if (failureClass) {
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id,thread_id,run_id,node_id,ordinal,type,status,updated_at,payload_json)
      VALUES (${id},'thread',${id},${id},${ordinal},'error','completed',${now},${encode({ failure: { class: failureClass, code: null } })})`;
    }
  });

it.effect(
  "derives replay-safe attempts without treating completion or infrastructure as quality",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const store = yield* RoutingDecisionStore.RoutingDecisionStore;
      for (const [index, status] of [
        "completed",
        "failed",
        "failed",
        "cancelled",
        "failed",
      ].entries()) {
        const id = String(index);
        yield* store.record(decision(id));
        yield* store.record(decision(id));
        yield* attempt(
          id,
          status,
          index + 1,
          index === 2 ? "transport_error" : index === 4 ? "usage_limit" : undefined,
        );
      }
      yield* store.markOverridden("1");
      expect((yield* store.daily).outcomes).toEqual({
        provider_completion: 1,
        verified_success: 0,
        user_correction: 0,
        cancellation: 1,
        quota_failure: 1,
        auth_failure: 0,
        infrastructure_failure: 1,
        task_quality_failure: 0,
        unknown: 1,
      });
      expect(yield* store.daily).toEqual(yield* store.daily);
      expect(yield* store.modelRecords("2026-10-01")).toEqual([
        { instanceId: "account", model: "model", picks: 5, problems: 0 },
      ]);
      yield* store.recordOutcomeEvidence({
        attemptId: "0",
        kind: "verified_success",
        evidenceId: "validation:1",
      });
      yield* store.recordOutcomeEvidence({
        attemptId: "0",
        kind: "user_correction",
        evidenceId: "feedback:1",
      });
      yield* store.recordOutcomeEvidence({
        attemptId: "0",
        kind: "user_correction",
        evidenceId: "feedback:1",
      });
      yield* store.recordOutcomeEvidence({
        attemptId: "0",
        kind: "verified_success",
        evidenceId: "validation:1",
      });
      expect((yield* store.daily).outcomes).toMatchObject({
        provider_completion: 0,
        verified_success: 0,
        user_correction: 1,
      });
      expect((yield* store.modelRecords("2026-10-01"))[0]?.problems).toBe(1);
    }).pipe(Effect.provide(memory)),
);

it.effect("keeps more than 500 recent unchanged decisions and reads legacy JSON", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const store = yield* RoutingDecisionStore.RoutingDecisionStore;
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (let index = 0; index < 520; index++) {
          yield* store.record({
            ...decision(String(index)),
            fromInstanceId: ProviderInstanceId.make("account"),
            fromModel: "model",
          });
        }
      }),
    );
    const { messageId: _messageId, ...legacy } = decision("legacy");
    yield* store.record(legacy);
    expect((yield* store.scorecard).total).toBe(521);
    expect(yield* store.daily).toMatchObject({ decisions: 521, withoutDiagnostics: 521 });
    expect((yield* store.forThread("thread")).length).toBe(50);
    yield* TestClock.setTime(Date.parse(now) + 31 * 24 * 60 * 60 * 1000);
    yield* store.record({ ...decision("next"), decidedAt: "2026-11-22T12:00:00.000Z" });
    expect((yield* store.scorecard).total).toBe(2);
    expect((yield* store.daily).decisions).toBe(1);
  }).pipe(Effect.provide(memory)),
);

it.effect("counts diagnostics from persisted decisions and excludes shadow changes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const store = yield* RoutingDecisionStore.RoutingDecisionStore;
    const diagnostics = (reasonCode: string, classificationMs: number) => ({
      policyVersion: "test",
      classificationMs,
      classificationSource: "local" as const,
      reasonCode,
      candidates: [],
    });
    yield* store.record({
      ...decision("failover"),
      diagnostics: diagnostics("usage_limit_failover", 3),
    });
    yield* store.record({
      ...decision("escalation"),
      diagnostics: diagnostics("quality_escalation", 7),
    });
    yield* store.record({
      ...decision("shadow"),
      applied: false,
      diagnostics: diagnostics("quality_escalation", 2),
    });
    yield* store.record({
      ...decision("timeout"),
      fromModel: "model",
      fromInstanceId: ProviderInstanceId.make("account"),
      diagnostics: { ...diagnostics("classification_timeout", 4), classificationSource: "timeout" },
    });
    expect(yield* store.daily).toMatchObject({
      decisions: 4,
      retained: 1,
      modelChanges: 2,
      accountFailovers: 1,
      escalations: 1,
      classificationMs: 16,
      timeouts: 1,
      withoutDiagnostics: 0,
    });
    expect((yield* store.scorecard).daily).toEqual(yield* store.daily);
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "attributes quality evidence to the exact message and account, never other picks on a thread",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const store = yield* RoutingDecisionStore.RoutingDecisionStore;
      yield* store.record(decision("one"));
      yield* store.record(decision("two"));
      yield* attempt("one", "failed", 1);
      yield* store.recordOutcomeEvidence({
        attemptId: "one",
        kind: "task_quality_failure",
        evidenceId: "explicit-review:one",
      });
      expect((yield* store.modelRecords("2026-10-01"))[0]).toMatchObject({ picks: 2, problems: 1 });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_run_attempts SET provider_instance_id='different' WHERE attempt_id='one'`;
      expect((yield* store.modelRecords("2026-10-01"))[0]?.problems).toBe(0);
      expect((yield* store.daily).outcomes.task_quality_failure).toBe(0);
    }).pipe(Effect.provide(memory)),
);

it.effect(
  "records only exact Try Stronger feedback against the latest completed attempt, once",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const store = yield* RoutingDecisionStore.RoutingDecisionStore;
      yield* store.record(decision("first"));
      yield* attempt("first", "completed", 1);
      yield* store.record(decision("second"));
      yield* attempt("second", "completed", 2);
      const input = {
        threadId: "thread",
        messageId: "message:retry",
        text: "That didn't work. Please try that again.",
      };
      expect(yield* store.recordUserCorrection({ ...input, text: "Use a stronger model" })).toBe(
        false,
      );
      expect(
        yield* store.recordUserCorrection({ ...input, text: `${input.text} More details.` }),
      ).toBe(false);
      yield* store.markOverridden("second");
      expect((yield* store.daily).outcomes.user_correction).toBe(0);
      expect(yield* store.recordUserCorrection(input)).toBe(true);
      expect((yield* store.qualityHistoryForThread("thread")).outcomes).toEqual([
        { taskId: "thread", turnId: "first", kind: "provider_completion" },
        {
          taskId: "thread",
          turnId: "second",
          kind: "user_correction",
          evidence: "user-correction:message:retry",
        },
      ]);
      yield* store.record(decision("retry"));
      yield* attempt("retry", "completed", 3);
      expect(yield* store.recordUserCorrection(input)).toBe(true);
      expect((yield* store.daily).outcomes.user_correction).toBe(1);
      expect((yield* store.qualityHistoryForThread("thread")).outcomes.at(-1)?.kind).toBe(
        "provider_completion",
      );
    }).pipe(Effect.provide(memory)),
);

it.effect("does not look behind a failed or unlinked latest turn for a correction target", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const store = yield* RoutingDecisionStore.RoutingDecisionStore;
    yield* store.record(decision("first"));
    yield* attempt("first", "completed", 1);
    yield* store.record(decision("second"));
    yield* attempt("second", "failed", 2);
    const input = {
      threadId: "thread",
      messageId: "message:retry",
      text: "That didn't work. Please try that again.",
    };
    expect(yield* store.recordUserCorrection(input)).toBe(false);
    yield* attempt("unlinked", "completed", 3);
    expect(yield* store.recordUserCorrection(input)).toBe(false);
    expect((yield* store.daily).outcomes.user_correction).toBe(0);
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "keeps history chronological, breaks failure streaks, and persists the shadow escalation budget",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const store = yield* RoutingDecisionStore.RoutingDecisionStore;
      yield* store.record(decision("first"));
      yield* attempt("first", "completed", 1);
      yield* store.recordUserCorrection({
        threadId: "thread",
        messageId: "message:feedback",
        text: "That didn't work. Please try that again.",
      });
      yield* attempt("failed", "failed", 2, "transport_error");
      const escalated = {
        ...decision("shadow"),
        diagnostics: {
          policyVersion: "test",
          classificationMs: 0,
          classificationSource: "local" as const,
          reasonCode: "legacy_selection",
          candidates: [],
          shadow: {
            model: "stronger",
            instanceId: "account",
            reason: "quality_escalation",
            changed: true,
          },
        },
      };
      yield* store.record(escalated);
      yield* store.record(escalated);
      expect(yield* store.qualityHistoryForThread("thread")).toMatchObject({
        outcomes: [{ kind: "user_correction" }, { kind: "infrastructure_failure" }],
        escalationsForTask: 1,
      });
    }).pipe(Effect.provide(memory)),
);

it.effect(
  "preserves attempt attribution when steering rewrites the same run's message and model",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const store = yield* RoutingDecisionStore.RoutingDecisionStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.record(decision("original"));
      yield* attempt("original", "completed", 1);
      yield* store.recordOutcomeEvidence({
        attemptId: "original",
        kind: "task_quality_failure",
        evidenceId: "review:original",
      });
      yield* store.record({ ...decision("steer"), toModel: "stronger" });
      const restarted = encode({
        id: "original",
        activeAttemptId: "attempt:steer",
        userMessageId: "message:steer",
        modelSelection: { instanceId: "account", model: "stronger" },
      });
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json=${restarted} WHERE run_id='original'`;
      yield* sql`INSERT INTO orchestration_events
    (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json,application_event_version)
    VALUES ('steer','thread','thread',2,'run.updated',${now},'server',${restarted},'{}',2)`;
      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
    (attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_instance_id,provider_thread_id,status,payload_json)
    VALUES ('attempt:steer','thread','original',2,'node:steer','account','account','native','completed',${encode({ completedAt: now })})`;
      expect((yield* store.daily).outcomes).toMatchObject({
        task_quality_failure: 1,
        provider_completion: 1,
      });
      expect(yield* store.modelRecords("2026-10-01")).toEqual([
        { instanceId: "account", model: "model", picks: 1, problems: 1 },
        { instanceId: "account", model: "stronger", picks: 1, problems: 0 },
      ]);
    }).pipe(Effect.provide(memory)),
);

it.effect(
  "retains task identities and a task's escalation guard beyond the recent-decision slice and retention window",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const store = yield* RoutingDecisionStore.RoutingDecisionStore;
      const diagnostics = (taskId: string, reason = "task_stable") => ({
        taskId,
        policyVersion: "test",
        classificationMs: 0,
        classificationSource: "local" as const,
        reasonCode: "legacy_selection",
        candidates: [],
        shadow: { model: "stronger", instanceId: "account", reason, changed: true },
      });
      yield* store.record({ ...decision("old-task"), diagnostics: diagnostics("task:old") });
      yield* attempt("old-task", "completed", 1);
      yield* store.recordUserCorrection({
        threadId: "thread",
        messageId: "feedback:old",
        text: "That didn't work. Please try that again.",
      });
      yield* store.record({
        ...decision("new-task"),
        diagnostics: diagnostics("task:new", "quality_escalation"),
        fromModel: "model",
        fromInstanceId: ProviderInstanceId.make("account"),
      });
      yield* attempt("new-task", "completed", 2);
      yield* store.recordUserCorrection({
        threadId: "thread",
        messageId: "feedback:new",
        text: "That didn't work. Please try that again.",
      });
      for (let index = 0; index < 55; index++)
        yield* store.record({
          ...decision(`later-${index}`),
          diagnostics: diagnostics("task:later"),
        });
      const history = yield* store.qualityHistoryForThread("thread", "task:new");
      expect(history.outcomes.map((outcome) => [outcome.taskId, outcome.kind])).toEqual([
        ["task:old", "user_correction"],
        ["task:new", "user_correction"],
      ]);
      expect(history.escalationsForTask).toBe(1);
      expect(
        (yield* store.qualityHistoryForThread("thread", "task:later")).escalationsForTask,
      ).toBe(0);
      yield* TestClock.setTime(Date.parse(now) + 31 * 24 * 60 * 60 * 1000);
      yield* store.record({ ...decision("prune"), decidedAt: "2026-11-22T12:00:00.000Z" });
      expect((yield* store.qualityHistoryForThread("thread", "task:new")).escalationsForTask).toBe(
        1,
      );
    }).pipe(Effect.provide(memory)),
);

it.effect(
  "charges held-turn corrections once to the standing route, not once per held message",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const store = yield* RoutingDecisionStore.RoutingDecisionStore;
      yield* store.record(decision("route"));
      yield* attempt("route", "completed", 1);
      for (const [index, id] of ["held-one", "held-two"].entries()) {
        yield* store.record({
          ...decision(id),
          fromInstanceId: ProviderInstanceId.make("account"),
          fromModel: "model",
        });
        yield* attempt(id, "completed", index + 2);
        yield* store.recordUserCorrection({
          threadId: "thread",
          messageId: `feedback:${id}`,
          text: "That didn't work. Please try that again.",
        });
        expect(yield* store.modelRecords("2026-10-01")).toEqual([
          { instanceId: "account", model: "model", picks: 1, problems: 1 },
        ]);
      }
    }).pipe(Effect.provide(memory)),
);

it.effect(
  "ends standing-route attribution at a manual model/account change, including a later return",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const store = yield* RoutingDecisionStore.RoutingDecisionStore;
      yield* store.record(decision("route"));
      yield* attempt("route", "completed", 1);
      // Pinned/manual selections can have no routing decision at all.
      yield* attempt("manual", "completed", 2, undefined, {
        instanceId: "other-account",
        model: "other-model",
      });
      yield* store.recordOutcomeEvidence({
        attemptId: "manual",
        kind: "user_correction",
        evidenceId: "manual-feedback",
      });
      yield* store.record({
        ...decision("return"),
        fromInstanceId: ProviderInstanceId.make("account"),
        fromModel: "model",
      });
      yield* attempt("return", "completed", 3);
      yield* store.recordUserCorrection({
        threadId: "thread",
        messageId: "return-feedback",
        text: "That didn't work. Please try that again.",
      });
      expect(yield* store.modelRecords("2026-10-01")).toEqual([
        { instanceId: "account", model: "model", picks: 1, problems: 0 },
      ]);
    }).pipe(Effect.provide(memory)),
);

it.effect(
  "qualityHistoryForThread scopes provenance lookup via the expression index instead of scanning all threads",
  () =>
    Effect.gen(function* () {
      const store = yield* RoutingDecisionStore.RoutingDecisionStore;
      const sql = yield* SqlClient.SqlClient;
      yield* store.record({
        ...decision("c-fast"),
        diagnostics: {
          taskId: "task-fast",
          policyVersion: "quality-shadow-v1",
          classificationMs: 1,
          classificationSource: "local",
          reasonCode: "legacy_selection",
          candidates: [],
        },
      });
      yield* attempt("c-fast", "completed", 1);

      const history = yield* store.qualityHistoryForThread("thread");
      expect(history).toEqual({
        outcomes: [{ kind: "provider_completion", taskId: "task-fast", turnId: "c-fast" }],
        escalationsForTask: 0,
      });

      // Confirm the expression index matches all three key columns (stream_id, run id, attempt id)
      // when unary `+` clears TEXT affinity on the CTE columns.
      const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN
        WITH recent AS MATERIALIZED (
          SELECT a.attempt_id,a.run_id,a.thread_id
          FROM orchestration_v2_projection_run_attempts a
          JOIN orchestration_v2_projection_runs r ON r.run_id=a.run_id
          WHERE a.thread_id=${"thread"}
            AND a.status IN ('completed','failed','interrupted','cancelled','superseded')
          ORDER BY r.ordinal DESC,a.attempt_ordinal DESC LIMIT 50
        )
        SELECT recent.attempt_id,
          (SELECT initial.sequence FROM orchestration_events initial
           WHERE initial.stream_id=recent.thread_id
             AND initial.event_type IN ('run.created','run.updated')
             AND json_extract(initial.payload_json,'$.id')=+recent.run_id
             AND json_extract(initial.payload_json,'$.activeAttemptId')=+recent.attempt_id
           ORDER BY initial.sequence LIMIT 1)
        FROM recent`;
      const details = plan.map((row) => row.detail).join("\n");
      expect(details).toContain(
        "SEARCH initial USING INDEX workbench_routing_attempt_event (stream_id=? AND <expr>=? AND <expr>=?)",
      );
      expect(details).not.toContain("workbench_routing_attempt_provenance");
    }).pipe(Effect.provide(memory)),
);

it.effect(
  "modelRecords drives problem_attempts from filtered_evidence instead of scanning run_attempts",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const store = yield* RoutingDecisionStore.RoutingDecisionStore;
      const sql = yield* SqlClient.SqlClient;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let index = 0; index < 200; index++) {
            const id = `bulk-${index}`;
            const threadId = `thread-${index % 20}`;
            const payload = encode({
              userMessageId: `message:${id}`,
              id,
              activeAttemptId: id,
              modelSelection: { instanceId: "account", model: "model" },
            });
            yield* sql`INSERT INTO orchestration_events
              (event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json,application_event_version)
              VALUES (${id},'thread',${threadId},${index + 1},'run.created',${now},'server',${payload},'{}',2)`;
            yield* sql`INSERT INTO orchestration_v2_projection_runs
              (run_id,thread_id,ordinal,provider,provider_instance_id,status,requested_at,payload_json)
              VALUES (${id},${threadId},${index + 1},'account','account','completed',${now},${payload})`;
            yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
              (attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_instance_id,provider_thread_id,status,payload_json)
              VALUES (${id},${threadId},${id},1,${id},'account','account','native','completed',${encode({ completedAt: now })})`;
          }
        }),
      );
      yield* store.record({ ...decision("bulk-0"), threadId: "thread-0" });
      yield* store.record({ ...decision("bulk-1"), threadId: "thread-1" });
      yield* store.recordOutcomeEvidence({
        attemptId: "bulk-0",
        kind: "user_correction",
        evidenceId: "feedback:bulk-0",
      });
      yield* store.recordOutcomeEvidence({
        attemptId: "bulk-1",
        kind: "verified_success",
        evidenceId: "verified:bulk-1",
      });

      const queries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const record: Statement.Transformer = (statement) =>
        Effect.sync(() => {
          queries.push(statement.compile());
          return statement;
        });

      const records = yield* store
        .modelRecords("2026-10-01")
        .pipe(Effect.provideService(Statement.CurrentTransformer, record));
      expect(records).toEqual([{ instanceId: "account", model: "model", picks: 2, problems: 1 }]);

      const modelRecordsQuery = queries.find(([query]) => query.includes("problem_attempts"));
      expect(modelRecordsQuery).toBeDefined();

      const assertNoAttemptScan = Effect.gen(function* () {
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${modelRecordsQuery![0]}`,
          modelRecordsQuery![1],
        );
        const details = plan.map((row) => row.detail).join("\n");
        expect(details).not.toMatch(
          /\bSCAN (?:a|started|boundary_attempt|orchestration_v2_projection_run_attempts)\b/,
        );
        expect(details).toContain("MATERIALIZE filtered_evidence");
        expect(details).toContain(
          "SEARCH a USING INDEX sqlite_autoindex_orchestration_v2_projection_run_attempts_1 (attempt_id=?)",
        );
      });

      // Check both without sqlite_stat1 (production default) and after ANALYZE.
      yield* assertNoAttemptScan;
      yield* sql`ANALYZE`;
      yield* assertNoAttemptScan;
    }).pipe(Effect.provide(memory)),
);
