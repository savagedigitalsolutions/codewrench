import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const now = "2026-11-10T10:00:00.000Z";
const projectId = ProjectId.make("project");
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const input: ScheduledTaskUpsertInput = {
  id: ScheduledTaskId.make("schedule"),
  title: "Inbox",
  prompt: "Review inbox",
  projectId,
  threadId: null,
  enabled: true,
  schedule: { type: "interval", everyMs: 3_600_000 },
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
};
type Shell = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "archivedAt"
  | "interactionMode"
  | "activeRunId"
  | "activeProviderThreadId"
  | "status"
  | "lastError"
  | "stoppedByRestart"
  | "itemCount"
>;
type RunSummary = Pick<OrchestrationV2Run, "id" | "ordinal" | "status">;
type ProviderThreadStatus = OrchestrationV2ProviderThread["status"];
// Context tokens the active provider thread last reported; absent means unknown.
type Usage = ReadonlyMap<string, number | undefined>;

const harness = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const poll = yield* Ref.make(Effect.void);
  const shells = yield* Ref.make<ReadonlyMap<string, Shell>>(new Map());
  const runsByThread = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<RunSummary>>>(new Map());
  const providerThreadStatus = yield* Ref.make<ReadonlyMap<string, ProviderThreadStatus>>(
    new Map(),
  );
  const dispatches = yield* Ref.make<ReadonlyArray<string>>([]);
  const usage = yield* Ref.make<Usage>(new Map());
  const recordProjectionRun = (
    threadId: string,
    messageId: string | undefined,
    scheduledTaskId: string | undefined,
  ) =>
    Effect.gen(function* () {
      if (messageId === undefined) return;
      const runId = `run:${messageId}`;
      const priorRuns = (yield* Ref.get(runsByThread)).get(threadId) ?? [];
      const ordinal = priorRuns.length + 1;
      yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${messageId}, ${threadId}, ${runId}, NULL, 'user', 0, ${now}, ${now},
          ${encodeJson({ scheduledTaskId: scheduledTaskId ?? null })})`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, completed_at, payload_json)
        VALUES (${runId}, ${threadId}, ${ordinal}, 'codex', NULL, 'running', ${now}, NULL,
          '{"providerInstanceId":"codex"}')`;
    }).pipe(Effect.orDie);

  const context = yield* Layer.build(
    ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Layer.mock(AgentWorkspace.AgentWorkspace)({
            threadAgent: () => Effect.succeed(null),
            list: Effect.succeed([]),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Ref.get(shells).pipe(
                Effect.map(
                  (all) => (all.get(threadId) ?? null) as OrchestrationV2ThreadShell | null,
                ),
              ),
            getThreadRecords: (threadId) =>
              Effect.gen(function* () {
                const shell = (yield* Ref.get(shells)).get(threadId);
                const usedTokens = (yield* Ref.get(usage)).get(threadId);
                const runs = (yield* Ref.get(runsByThread)).get(threadId) ?? [];
                const status = (yield* Ref.get(providerThreadStatus)).get(threadId) ?? "idle";
                return {
                  providerThreads:
                    shell?.activeProviderThreadId == null
                      ? []
                      : [
                          {
                            id: shell.activeProviderThreadId,
                            status,
                            contextUsage: usedTokens === undefined ? null : { usedTokens },
                          },
                        ],
                  runs,
                } as never;
              }),
            sendToThread: (request) =>
              Effect.gen(function* () {
                yield* recordProjectionRun(
                  request.threadId,
                  request.messageId,
                  request.scheduledTaskId,
                );
                yield* Ref.update(runsByThread, (all) => {
                  const prior = all.get(request.threadId) ?? [];
                  const ordinal = prior.length + 1;
                  return new Map(all).set(request.threadId, [
                    ...prior,
                    {
                      id: RunId.make(`run-${request.threadId}-${ordinal}`),
                      ordinal,
                      status: "completed",
                    },
                  ]);
                });
                yield* Ref.update(dispatches, (all) => [...all, `send:${request.threadId}`]);
                return {} as never;
              }),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (request) =>
              Effect.gen(function* () {
                const threadId = ThreadId.make(`thread-${(yield* Ref.get(shells)).size + 1}`);
                yield* recordProjectionRun(
                  threadId,
                  request.initialMessage?.messageId,
                  request.initialMessage?.scheduledTaskId,
                );
                yield* Ref.update(shells, (all) =>
                  new Map(all).set(threadId, {
                    id: threadId,
                    projectId,
                    archivedAt: null,
                    interactionMode: "default",
                    activeRunId: null,
                    activeProviderThreadId: ProviderThreadId.make(`provider-${threadId}`),
                    status: "completed",
                    lastError: null,
                    stoppedByRestart: false,
                    itemCount: 4,
                  }),
                );
                yield* Ref.update(runsByThread, (all) =>
                  new Map(all).set(threadId, [
                    {
                      id: RunId.make(`run-${threadId}-1`),
                      ordinal: 1,
                      status: "completed",
                    },
                  ]),
                );
                yield* Ref.update(usage, (all) => new Map(all).set(threadId, 12_000));
                yield* Ref.update(dispatches, (all) => [...all, `launch:${threadId}`]);
                return { threadId } as never;
              }),
          }),
          Layer.succeed(Scheduler.Scheduler, {
            register: <E, R>(_name: string, effect: Effect.Effect<void, E, R>) =>
              Effect.gen(function* () {
                const env = yield* Effect.context<R>();
                yield* Ref.set(poll, effect.pipe(Effect.provideContext(env), Effect.orDie));
              }),
            open: Effect.void,
          }),
        ),
      ),
    ),
  );
  const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);
  return {
    poll: Ref.get(poll).pipe(Effect.flatten),
    dispatches: Ref.get(dispatches),
    remembered: sql<{ run_thread_id: string | null; thread_id: string | null }>`
      SELECT run_thread_id, thread_id FROM scheduled_tasks WHERE task_id = ${input.id!}
    `.pipe(Effect.map((rows) => rows[0])),
    changeShell: (threadId: string, change: Partial<Shell>) =>
      Ref.update(shells, (all) => new Map(all).set(threadId, { ...all.get(threadId)!, ...change })),
    setRuns: (threadId: string, runs: ReadonlyArray<RunSummary>) =>
      Ref.update(runsByThread, (all) => new Map(all).set(threadId, runs)),
    setProviderThreadStatus: (threadId: string, status: ProviderThreadStatus) =>
      Ref.update(providerThreadStatus, (all) => new Map(all).set(threadId, status)),
    setContextTokens: (threadId: string, usedTokens: number | undefined) =>
      Ref.update(usage, (all) => new Map(all).set(threadId, usedTokens)),
    // Acceptance leaves the schedule 'running' until its run is reconciled;
    // these runs have no provider, so the test records the finish itself.
    run: Effect.gen(function* () {
      yield* service.runNow({ id: input.id! });
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = ${now} WHERE status = 'running'`;
      yield* Ref.get(poll).pipe(Effect.flatten);
      yield* TestClock.adjust("1 second");
    }),
    service,
  };
});

it.effect("an unbound schedule keeps working in the thread its first run started", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    yield* h.service.upsert(input);

    yield* h.run;
    yield* h.run;
    yield* h.run;

    assert.deepEqual(yield* h.dispatches, ["launch:thread-1", "send:thread-1", "send:thread-1"]);
    const [listed] = (yield* h.service.list()).tasks;
    assert.equal(listed?.runThreadId, "thread-1");
    assert.isNull(listed?.threadId);
    // The memory is separate from the conversation a person binds.
    assert.deepEqual(yield* h.remembered, { run_thread_id: "thread-1", thread_id: null });
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect.each([
  ["archived", { archivedAt: now }],
  ["busy", { activeRunId: "run-still-going" }],
  ["in Plan mode", { interactionMode: "plan" }],
  ["moved to another project", { projectId: ProjectId.make("elsewhere") }],
  ["failed shell status", { status: "failed" }],
  ["interrupted shell status", { status: "interrupted" }],
  ["cancelled shell status", { status: "cancelled" }],
  ["stopped by restart", { stoppedByRestart: true }],
  ["recorded shell error", { lastError: "Context limit exceeded" }],
] as ReadonlyArray<readonly [string, Record<string, unknown>]>)(
  "starts and remembers a new thread when the last one is %s",
  ([, change]) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const h = yield* harness;
      yield* h.service.upsert(input);
      yield* h.run;
      yield* h.changeShell("thread-1", change as Partial<Shell>);

      yield* h.run;
      yield* h.run;

      assert.deepEqual(yield* h.dispatches, [
        "launch:thread-1",
        "launch:thread-2",
        "send:thread-2",
      ]);
      assert.equal((yield* h.remembered)?.run_thread_id, "thread-2");
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("starts a new thread when the remembered one was deleted", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    yield* h.service.upsert(input);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE scheduled_tasks SET run_thread_id = 'gone' WHERE task_id = ${input.id!}`;

    yield* h.run;

    assert.deepEqual(yield* h.dispatches, ["launch:thread-1"]);
    assert.equal((yield* h.remembered)?.run_thread_id, "thread-1");
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect.each([
  ["small known non-zero", 12_000, true],
  ["under the limit", ScheduledTaskService.SCHEDULED_RUN_THREAD_MAX_CONTEXT_TOKENS - 1, true],
  ["at the limit", ScheduledTaskService.SCHEDULED_RUN_THREAD_MAX_CONTEXT_TOKENS, false],
  ["over the limit", 150_000, false],
  ["zero (unmeasured local provider)", 0, false],
  ["unknown", undefined, false],
] as ReadonlyArray<readonly [string, number | undefined, boolean]>)(
  "reuses the last thread only while its context size is known, positive, and small: %s",
  ([, usedTokens, reused]) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const h = yield* harness;
      yield* h.service.upsert(input);
      yield* h.run;
      yield* h.setContextTokens("thread-1", usedTokens);

      yield* h.run;

      assert.deepEqual(
        yield* h.dispatches,
        reused ? ["launch:thread-1", "send:thread-1"] : ["launch:thread-1", "launch:thread-2"],
      );
      assert.equal((yield* h.remembered)?.run_thread_id, reused ? "thread-1" : "thread-2");
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "local thread reporting usedTokens === 0 with existing history fails closed and starts a fresh thread",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const h = yield* harness;
      yield* h.service.upsert({
        ...input,
        modelSelection: {
          instanceId: ProviderInstanceId.make("local-qwen"),
          model: "qwen3.5-35b-a3b",
        },
      });
      yield* h.run;
      yield* h.changeShell("thread-1", { itemCount: 229, status: "completed" });
      yield* h.setRuns("thread-1", [
        { id: RunId.make("run-1"), ordinal: 1, status: "completed" },
        { id: RunId.make("run-2"), ordinal: 2, status: "completed" },
      ]);
      yield* h.setContextTokens("thread-1", 0);

      yield* h.run;

      assert.deepEqual(yield* h.dispatches, ["launch:thread-1", "launch:thread-2"]);
      assert.equal((yield* h.remembered)?.run_thread_id, "thread-2");
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect.each(["failed", "interrupted", "cancelled", "rolled_back"] as const)(
  "starts a fresh thread when the latest run on run_thread_id ended as %s",
  (runStatus) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const h = yield* harness;
      yield* h.service.upsert(input);
      yield* h.run;
      yield* h.setRuns("thread-1", [
        { id: RunId.make("run-1"), ordinal: 1, status: "completed" },
        { id: RunId.make("run-2"), ordinal: 2, status: runStatus },
      ]);

      yield* h.run;

      assert.deepEqual(yield* h.dispatches, ["launch:thread-1", "launch:thread-2"]);
      assert.equal((yield* h.remembered)?.run_thread_id, "thread-2");
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("starts a fresh thread when the active provider thread is in error state", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    yield* h.service.upsert(input);
    yield* h.run;
    yield* h.setProviderThreadStatus("thread-1", "error");

    yield* h.run;

    assert.deepEqual(yield* h.dispatches, ["launch:thread-1", "launch:thread-2"]);
    assert.equal((yield* h.remembered)?.run_thread_id, "thread-2");
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "settleFailedSlot clears run_thread_id so the next scheduled slot starts on a fresh thread",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const sql = yield* SqlClient.SqlClient;
      const h = yield* harness;
      yield* h.service.upsert({ ...input, jobKind: "sweep" });

      yield* h.service.runNow({ id: input.id! });
      assert.equal((yield* h.remembered)?.run_thread_id, "thread-1");

      // Reconcile a failed run through settleFailedSlot; even if the mocked
      // shell still looks healthy, run_thread_id must be cleared in SQLite.
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed', completed_at = ${now}`;
      yield* h.poll;

      const [afterFailure] = (yield* h.service.list()).tasks;
      assert.equal(afterFailure?.lastRunStatus, "failed");
      assert.equal(afterFailure?.enabled, true);
      assert.isNull(afterFailure?.runThreadId);
      assert.deepEqual(yield* h.remembered, { run_thread_id: null, thread_id: null });

      // Next scheduled slot launches a brand-new thread instead of reusing thread-1.
      yield* TestClock.adjust("1 hour");
      yield* h.poll;

      assert.deepEqual(yield* h.dispatches, ["launch:thread-1", "launch:thread-2"]);
      assert.equal((yield* h.remembered)?.run_thread_id, "thread-2");
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "retryStoppedRun clears run_thread_id on an interrupted run so the retry launches a fresh thread",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const sql = yield* SqlClient.SqlClient;
      const h = yield* harness;
      yield* h.service.upsert(input);

      yield* h.service.runNow({ id: input.id! });
      assert.equal((yield* h.remembered)?.run_thread_id, "thread-1");

      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'interrupted', completed_at = ${now}`;
      yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json)
        SELECT 'interrupt:' || run_id, thread_id, run_id, NULL, NULL, NULL, NULL, 1,
          'run_interrupt_request', 'completed', ${now}, ${encodeJson({ forServerRestart: true })}
        FROM orchestration_v2_projection_runs`;
      yield* h.poll;

      const [waiting] = (yield* h.service.list()).tasks;
      assert.equal(waiting?.lastRunStatus, "waiting");
      assert.equal(waiting?.execution?.failureClass, "interrupted");
      assert.isNull(waiting?.runThreadId);
      assert.deepEqual(yield* h.remembered, { run_thread_id: null, thread_id: null });

      // When the short retry fires, it launches thread-2 rather than reusing thread-1.
      yield* TestClock.adjust("2 minutes");
      yield* h.poll;

      assert.deepEqual(yield* h.dispatches, ["launch:thread-1", "launch:thread-2"]);
      assert.equal((yield* h.remembered)?.run_thread_id, "thread-2");
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "bounded retry after a failed run clears run_thread_id so the retry starts on a fresh thread",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const sql = yield* SqlClient.SqlClient;
      const h = yield* harness;
      yield* h.service.upsert(input);

      yield* h.service.runNow({ id: input.id! });
      assert.equal((yield* h.remembered)?.run_thread_id, "thread-1");

      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed', completed_at = ${now}`;
      yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json)
        SELECT 'error:' || run_id, thread_id, run_id, NULL, NULL, NULL, NULL, 1, 'error', 'failed', ${now},
          ${encodeJson({ failure: { class: "transport_error", message: "Stream dropped", code: null, retryable: true } })}
        FROM orchestration_v2_projection_runs`;
      yield* h.poll;

      const [waiting] = (yield* h.service.list()).tasks;
      assert.equal(waiting?.lastRunStatus, "waiting");
      assert.equal(waiting?.execution?.failureClass, "transport_error");
      assert.isNull(waiting?.runThreadId);
      assert.deepEqual(yield* h.remembered, { run_thread_id: null, thread_id: null });

      yield* TestClock.adjust("2 minutes");
      yield* h.poll;

      assert.deepEqual(yield* h.dispatches, ["launch:thread-1", "launch:thread-2"]);
      assert.equal((yield* h.remembered)?.run_thread_id, "thread-2");
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("starts a new thread when the last one has no active provider thread", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness;
    yield* h.service.upsert(input);
    yield* h.run;
    yield* h.changeShell("thread-1", { activeProviderThreadId: null });

    yield* h.run;

    assert.deepEqual(yield* h.dispatches, ["launch:thread-1", "launch:thread-2"]);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);
