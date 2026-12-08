import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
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
  "id" | "projectId" | "archivedAt" | "interactionMode" | "activeRunId" | "activeProviderThreadId"
>;
// Context tokens the active provider thread last reported; absent means unknown.
type Usage = ReadonlyMap<string, number | undefined>;

const harness = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const shells = yield* Ref.make<ReadonlyMap<string, Shell>>(new Map());
  const dispatches = yield* Ref.make<ReadonlyArray<string>>([]);
  const usage = yield* Ref.make<Usage>(new Map());
  const context = yield* Layer.build(
    ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Layer.mock(AgentWorkspace.AgentWorkspace)({ list: Effect.succeed([]) }),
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
                return {
                  providerThreads:
                    shell?.activeProviderThreadId == null
                      ? []
                      : [
                          {
                            id: shell.activeProviderThreadId,
                            contextUsage: usedTokens === undefined ? null : { usedTokens },
                          },
                        ],
                } as never;
              }),
            sendToThread: (request) =>
              Ref.update(dispatches, (all) => [...all, `send:${request.threadId}`]).pipe(
                Effect.as({} as never),
              ),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () =>
              Effect.gen(function* () {
                const threadId = ThreadId.make(`thread-${(yield* Ref.get(shells)).size + 1}`);
                yield* Ref.update(shells, (all) =>
                  new Map(all).set(threadId, {
                    id: threadId,
                    projectId,
                    archivedAt: null,
                    interactionMode: "default",
                    activeRunId: null,
                    activeProviderThreadId: ProviderThreadId.make(`provider-${threadId}`),
                  }),
                );
                yield* Ref.update(usage, (all) => new Map(all).set(threadId, 12_000));
                yield* Ref.update(dispatches, (all) => [...all, `launch:${threadId}`]);
                return { threadId } as never;
              }),
          }),
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void, open: Effect.void }),
        ),
      ),
    ),
  );
  const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);
  return {
    dispatches: Ref.get(dispatches),
    remembered: sql<{ run_thread_id: string | null; thread_id: string | null }>`
      SELECT run_thread_id, thread_id FROM scheduled_tasks WHERE task_id = ${input.id!}
    `.pipe(Effect.map((rows) => rows[0])),
    changeShell: (threadId: string, change: Partial<Shell>) =>
      Ref.update(shells, (all) => new Map(all).set(threadId, { ...all.get(threadId)!, ...change })),
    setContextTokens: (threadId: string, usedTokens: number | undefined) =>
      Ref.update(usage, (all) => new Map(all).set(threadId, usedTokens)),
    // Acceptance leaves the schedule 'running' until its run is reconciled;
    // these runs have no provider, so the test records the finish itself.
    run: Effect.gen(function* () {
      yield* service.runNow({ id: input.id! });
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'succeeded' WHERE task_id = ${input.id!}`;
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
  ["under the limit", ScheduledTaskService.SCHEDULED_RUN_THREAD_MAX_CONTEXT_TOKENS - 1, true],
  ["at the limit", ScheduledTaskService.SCHEDULED_RUN_THREAD_MAX_CONTEXT_TOKENS, false],
  ["over the limit", 150_000, false],
  ["unknown", undefined, false],
] as ReadonlyArray<readonly [string, number | undefined, boolean]>)(
  "reuses the last thread only while its context size is known and small: %s",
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
