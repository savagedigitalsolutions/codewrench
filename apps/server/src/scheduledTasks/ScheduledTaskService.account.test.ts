import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type DirectorJobKind,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type OrgModelGuide,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  ProviderThreadId,
  ScheduledTaskExecution,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as ModelGuide from "../director/ModelGuide.ts";
import * as ProviderQuotaStore from "../provider/ProviderQuotaStore.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as RoutingService from "../routing/RoutingService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

// Fresh scheduled runs start on the Claude plan with more room; the model stays (2026-11-12).
const now = "2026-11-12T10:00:00.000Z";
const projectId = ProjectId.make("project");
const main: ModelSelection = {
  instanceId: ProviderInstanceId.make("claude"),
  model: "claude-opus-5-5",
  options: [{ id: "effort", value: "high" }],
};
const roomier: ModelSelection = { ...main, instanceId: ProviderInstanceId.make("claude-2") };
const task = (threadId: ThreadId | null): ScheduledTaskUpsertInput => ({
  id: ScheduledTaskId.make("schedule"),
  title: "Report",
  prompt: "Write the daily report",
  projectId,
  threadId,
  enabled: true,
  schedule: { type: "interval", everyMs: 3_600_000 },
  workspaceStrategy: { type: "root" },
  modelSelection: main,
  runtimeMode: "full-access",
  interactionMode: "default",
});

const harness = (
  move: ModelSelection | null,
  threadProjectId: ProjectId = projectId,
  threadArchived = false,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const used = yield* Ref.make<ReadonlyArray<string>>([]);
    const sentTo = yield* Ref.make<ReadonlyArray<string>>([]);
    const launchedIn = yield* Ref.make<ReadonlyArray<string>>([]);
    const asked = yield* Ref.make(0);
    const context = yield* Layer.build(
      ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.mock(AgentWorkspace.AgentWorkspace)({
              list: Effect.succeed([]),
              threadAgent: () => Effect.succeed(null),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (threadId) =>
                Effect.succeed({
                  id: threadId,
                  projectId: threadProjectId,
                  archivedAt: threadArchived ? now : null,
                  interactionMode: "default",
                  activeRunId: null,
                } as unknown as OrchestrationV2ThreadShell),
              // Like the real send, a thread is only found in the project it is in now.
              sendToThread: (request) =>
                request.projectId !== threadProjectId
                  ? Effect.fail(
                      new ThreadManagementService.ThreadManagementThreadNotFoundError({
                        projectId: request.projectId,
                        threadId: request.threadId,
                      }),
                    )
                  : Ref.update(used, (all) => [
                      ...all,
                      `send:${request.modelSelection?.instanceId}`,
                    ]).pipe(
                      Effect.andThen(
                        Ref.update(sentTo, (all) => [
                          ...all,
                          `${request.threadId}@${request.projectId}`,
                        ]),
                      ),
                      Effect.as({} as never),
                    ),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: (request) =>
                Ref.update(used, (all) => [
                  ...all,
                  `launch:${request.modelSelection.instanceId}:${request.modelSelection.model}:${JSON.stringify(request.modelSelection.options)}`,
                ]).pipe(
                  Effect.andThen(Ref.update(launchedIn, (all) => [...all, request.projectId])),
                  Effect.as({ threadId: ThreadId.make("thread-1") } as never),
                ),
            }),
            Layer.mock(RoutingService.RoutingService)({
              admitTurn: () => Effect.succeed(null),
              scheduledRunAccount: () =>
                Ref.update(asked, (count) => count + 1).pipe(
                  Effect.as(move === null ? null : { selection: move, reason: "more room" }),
                ),
            }),
            Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void, open: Effect.void }),
          ),
        ),
      ),
    );
    const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);
    return {
      service,
      used: Ref.get(used),
      sentTo: Ref.get(sentTo),
      launchedIn: Ref.get(launchedIn),
      asked: Ref.get(asked),
      projectOf: (id: ScheduledTaskId) =>
        service
          .list()
          .pipe(Effect.map(({ tasks }) => tasks.find((saved) => saved.id === id)?.projectId)),
      run: (id: ScheduledTaskId) =>
        Effect.gen(function* () {
          yield* service.runNow({ id });
          yield* sql`UPDATE scheduled_tasks SET last_run_status = 'succeeded' WHERE task_id = ${id}`;
        }),
    };
  });

it.effect("a run that starts a new thread moves to the plan with more room, same model", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness(roomier);
    const fresh = task(null);
    yield* h.service.upsert(fresh);
    yield* h.run(fresh.id!);
    assert.deepEqual(yield* h.used, [
      'launch:claude-2:claude-opus-5-5:[{"id":"effort","value":"high"}]',
    ]);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a run with no roomier plan keeps the task's own account", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness(null);
    const fresh = task(null);
    yield* h.service.upsert(fresh);
    yield* h.run(fresh.id!);
    assert.deepEqual(yield* h.used, [
      'launch:claude:claude-opus-5-5:[{"id":"effort","value":"high"}]',
    ]);
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a run posting into a bound thread never moves", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness(roomier);
    const bound = task(ThreadId.make("bound-thread"));
    yield* h.service.upsert(bound);
    yield* h.run(bound.id!);
    assert.deepEqual(yield* h.used, ["send:claude"]);
    assert.deepEqual(yield* h.sentTo, ["bound-thread@project"]);
    assert.equal(yield* h.asked, 0);
    assert.equal(yield* h.projectOf(bound.id!), "project");
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

// A person moved the bound conversation to another project after binding it (2026-12-10);
// every run was then refused before any message existed and the schedule blocked.
it.effect("a run posting into a bound thread follows it to the project it was moved to", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness(null, ProjectId.make("moved-project"));
    const bound = task(ThreadId.make("bound-thread"));
    yield* h.service.upsert(bound);
    yield* h.run(bound.id!);
    assert.deepEqual(yield* h.used, ["send:claude"]);
    assert.deepEqual(yield* h.sentTo, ["bound-thread@moved-project"]);
    // The schedule moves too, so access checks and duplicate matching agree with the send.
    assert.equal(yield* h.projectOf(bound.id!), "moved-project");
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a run that starts a new thread keeps the schedule's own project", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness(null, ProjectId.make("moved-project"));
    const fresh = task(null);
    yield* h.service.upsert(fresh);
    yield* h.run(fresh.id!);
    assert.deepEqual(yield* h.launchedIn, ["project"]);
    assert.deepEqual(yield* h.sentTo, []);
    assert.equal(yield* h.projectOf(fresh.id!), "project");
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a moved bound thread that was archived gets nothing and the schedule stays put", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const h = yield* harness(null, ProjectId.make("moved-project"), true);
    const bound = task(ThreadId.make("bound-thread"));
    yield* h.service.upsert(bound);
    const refused = yield* Effect.exit(h.service.runNow({ id: bound.id! }));
    assert.equal(refused._tag, "Failure");
    assert.deepEqual(yield* h.used, []);
    assert.deepEqual(yield* h.sentTo, []);
    assert.equal(yield* h.projectOf(bound.id!), "project");
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

const guideForFallback: OrgModelGuide = {
  version: 1,
  accounts: {
    claudeAgent: { name: "Claude 1", effortOption: "effort" },
    codex: { name: "ChatGPT", effortOption: "reasoningEffort" },
  },
  models: {},
  jobs: {
    planning: {
      instanceId: "claudeAgent",
      model: "claude-fable-5-2",
      effort: "medium",
      fallback: { instanceId: "codex", model: "gpt-6.2-astra", effort: "high" },
      why: "planning",
    },
    build: {
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
      effort: "high",
      fallback: { instanceId: "codex", model: "gpt-6.2-astra", effort: "high" },
      why: "build",
    },
    review: { instanceId: "codex", model: "gpt-6.2-astra", effort: "high", why: "review" },
    copy: { instanceId: "codex", model: "gpt-6.2-astra", effort: "medium", why: "copy" },
    research: { instanceId: "codex", model: "gpt-6.2-astra", effort: "high", why: "research" },
    sweep: { instanceId: "codex", model: "gpt-6.2-astra", effort: "low", why: "sweep" },
  },
};

it.effect(
  "drops another account's model guide fallback for normal schedules and refuses a saved Finance cloud model without a job kind",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const seenFallbacks = yield* Ref.make<ReadonlyArray<ModelSelection | null | undefined>>([]);
      const launched = yield* Ref.make<ReadonlyArray<string>>([]);
      const codexFallback: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.2-astra",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      const context = yield* Layer.build(
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(AgentWorkspace.AgentWorkspace)({
                list: Effect.succeed([
                  {
                    profile: {
                      id: "org:finance-admin",
                      modelSelection: {
                        instanceId: ProviderInstanceId.make("claudeAgent"),
                        model: "claude-fable-5-2",
                      },
                    },
                    goals: [{ id: "org:finance-admin", status: "active" }],
                  },
                ] as never),
                attachWorker: () => Effect.succeed([]),
              }),
              Layer.succeed(ModelGuide.ModelGuide, {
                current: Effect.succeed(guideForFallback),
                set: () => Effect.void,
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(null),
                sendToThread: (request) =>
                  Ref.update(launched, (all) => [
                    ...all,
                    `send:${request.modelSelection?.instanceId}:${request.modelSelection?.model}`,
                  ]).pipe(Effect.as({} as never)),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (request) =>
                  (request.prepareOnly
                    ? Effect.void
                    : Ref.update(launched, (all) => [
                        ...all,
                        `${request.modelSelection.instanceId}:${request.modelSelection.model}`,
                      ])
                  ).pipe(Effect.as({ threadId: ThreadId.make("thread-fb") } as never)),
              }),
              Layer.mock(RoutingService.RoutingService)({
                admitTurn: () => Effect.succeed(null),
                scheduledRunAccount: (req) =>
                  Ref.update(seenFallbacks, (all) => [...all, req.fallback]).pipe(
                    Effect.as({ selection: codexFallback, reason: "fallback" }),
                  ),
              }),
              Layer.succeed(Scheduler.Scheduler, {
                register: () => Effect.void,
                open: Effect.void,
              }),
            ),
          ),
        ),
      );
      const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);

      const normal = task(null);
      yield* service.upsert(normal);
      yield* service.runNow({ id: normal.id! });

      const financeId = ScheduledTaskId.make("agent-goal:org:finance-admin");
      yield* service.upsert({
        ...task(null),
        id: financeId,
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-fable-5-2",
        },
      });
      const refused = yield* service.runNow({ id: financeId });
      assert.equal(refused.task.lastRunStatus, "waiting");

      // An ordinary schedule keeps only a stand-in on its own account (2026-12-20), so the
      // planning job's Codex fallback is not offered; the router may still move it. Finance's
      // saved cloud model is refused before any account is chosen.
      assert.deepEqual(yield* Ref.get(seenFallbacks), [undefined]);
      assert.deepEqual(yield* Ref.get(launched), ["codex:gpt-6.2-astra"]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "starts a fresh thread on an unblocked alternate account instead of reusing a quota-blocked run thread",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const sql = yield* SqlClient.SqlClient;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const blocked = yield* Ref.make(false);
      const rememberedThread = ThreadId.make("thread-1");
      const context = yield* Layer.build(
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(AgentWorkspace.AgentWorkspace)({
                list: Effect.succeed([]),
                threadAgent: () => Effect.succeed(null),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  { instanceId: ProviderInstanceId.make("claude") } as never,
                ]),
              }),
              Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
                inspect: (target) =>
                  Ref.get(blocked).pipe(
                    Effect.map((isBlocked) =>
                      isBlocked && target.instanceId === "claude"
                        ? { blocked: true, resetAt: "2026-11-12T15:00:00.000Z" }
                        : { blocked: false, resetAt: null },
                    ),
                  ),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (threadId) =>
                  Effect.succeed({
                    id: threadId,
                    projectId,
                    archivedAt: null,
                    interactionMode: "default",
                    activeRunId: null,
                    activeProviderThreadId: ProviderThreadId.make("pt-1"),
                  } as unknown as OrchestrationV2ThreadShell),
                getThreadRecords: () =>
                  Effect.succeed({
                    providerThreads: [
                      { id: ProviderThreadId.make("pt-1"), contextUsage: { usedTokens: 5_000 } },
                    ],
                  } as never),
                sendToThread: (request) =>
                  Ref.update(events, (all) => [
                    ...all,
                    `send:${request.threadId}:${request.modelSelection?.instanceId}`,
                  ]).pipe(Effect.as({} as never)),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (request) =>
                  Ref.update(events, (all) => [
                    ...all,
                    `launch:${request.modelSelection.instanceId}`,
                  ]).pipe(Effect.as({ threadId: rememberedThread } as never)),
              }),
              Layer.mock(RoutingService.RoutingService)({
                admitTurn: () => Effect.succeed(null),
                scheduledRunAccount: () =>
                  Ref.get(blocked).pipe(
                    Effect.map((isBlocked) =>
                      isBlocked ? { selection: roomier, reason: "held" } : null,
                    ),
                  ),
              }),
              Layer.succeed(Scheduler.Scheduler, {
                register: () => Effect.void,
                open: Effect.void,
              }),
            ),
          ),
        ),
      );
      const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);
      const fresh = task(null);
      yield* service.upsert(fresh);
      // Run 1 launches and remembers thread-1 on claude.
      yield* service.runNow({ id: fresh.id! });
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'succeeded' WHERE task_id = ${fresh.id!}`;
      // Run 2 while claude is healthy reuses thread-1.
      yield* service.runNow({ id: fresh.id! });
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'succeeded' WHERE task_id = ${fresh.id!}`;
      // Run 3 while claude is quota-blocked skips reusing thread-1 and launches on claude-2.
      yield* Ref.set(blocked, true);
      yield* service.runNow({ id: fresh.id! });

      assert.deepEqual(yield* Ref.get(events), [
        "launch:claude",
        "send:thread-1:claude",
        "launch:claude-2",
      ]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("releases a waiting unbound task when routing has an unblocked alternate account", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const sql = yield* SqlClient.SqlClient;
    const poll = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const launched = yield* Ref.make<ReadonlyArray<string>>([]);
    const context = yield* Layer.build(
      ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.mock(AgentWorkspace.AgentWorkspace)({
              list: Effect.succeed([]),
              threadAgent: () => Effect.succeed(null),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                { instanceId: ProviderInstanceId.make("claude") } as never,
              ]),
            }),
            Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
              inspect: (target) =>
                Effect.succeed(
                  target.instanceId === "claude"
                    ? { blocked: true, resetAt: "2026-11-12T15:00:00.000Z" }
                    : { blocked: false, resetAt: null },
                ),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(null),
              sendToThread: () => Effect.succeed({} as never),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: (request) =>
                Ref.update(launched, (all) => [
                  ...all,
                  `${request.modelSelection.instanceId}:${request.modelSelection.model}`,
                ]).pipe(Effect.as({ threadId: ThreadId.make("thread-alt") } as never)),
            }),
            Layer.mock(RoutingService.RoutingService)({
              admitTurn: () => Effect.succeed(null),
              scheduledRunAccount: () =>
                Effect.succeed({ selection: roomier, reason: "claude-2 has room" }),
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
    const fresh = task(null);
    yield* service.upsert(fresh);
    // Park the task in waiting on claude until 5 hours from now.
    yield* sql`
        UPDATE scheduled_tasks
        SET last_run_status = 'waiting',
            next_run_at = '2026-11-12T15:00:00.000Z',
            execution_json = ${'{"messageId":null,"failureClass":"usage_limit","quotaProviderId":"claude","checkedAt":"2026-11-12T10:00:00.000Z","checkpoint":null,"outstanding":[],"retryCount":0,"nextEligibleAt":"2026-11-12T15:00:00.000Z","reason":"Provider quota remains unavailable."}'}
        WHERE task_id = ${fresh.id!}
      `;
    // Poll immediately: even though claude is still held until 15:00, routing has claude-2,
    // so the task is released and dispatched right away instead of sitting parked for 5 hours.
    yield* Effect.flatten(Ref.get(poll));
    assert.deepEqual(yield* Ref.get(launched), ["claude-2:claude-opus-5-5"]);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "passes onlyWhenHeld in manual routing mode so held accounts fail over to alternate accounts",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const agPrimary: ModelSelection = {
        instanceId: ProviderInstanceId.make("antigravity_antigravity_rm_2"),
        model: "gemini-4-neon",
        options: [{ id: "effort", value: "high" }],
      };
      const agAlpha: ModelSelection = {
        ...agPrimary,
        instanceId: ProviderInstanceId.make("antigravity_antigravity_alpha"),
      };
      for (const mode of ["manual", "automatic"] as const) {
        const seenOnlyWhenHeld = yield* Ref.make<Array<boolean | undefined>>([]);
        const launched = yield* Ref.make<Array<string>>([]);
        const context = yield* Layer.build(
          ScheduledTaskService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeCrypto.layer,
                ServerSettingsService.layerTest({ routingMode: mode }),
                Layer.mock(AgentWorkspace.AgentWorkspace)({
                  list: Effect.succeed([]),
                  threadAgent: () => Effect.succeed(null),
                }),
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  getThreadShell: () => Effect.succeed(null),
                  sendToThread: () => Effect.succeed({} as never),
                }),
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  launch: (request) =>
                    Ref.update(launched, (all) => [
                      ...all,
                      `${request.modelSelection.instanceId}:${request.modelSelection.model}`,
                    ]).pipe(Effect.as({ threadId: ThreadId.make(`thread-${mode}`) } as never)),
                }),
                Layer.mock(RoutingService.RoutingService)({
                  admitTurn: () => Effect.succeed(null),
                  scheduledRunAccount: (req) =>
                    Ref.update(seenOnlyWhenHeld, (all) => [...all, req.onlyWhenHeld]).pipe(
                      Effect.as({ selection: agAlpha, reason: "alpha has room" }),
                    ),
                }),
                Layer.succeed(Scheduler.Scheduler, {
                  register: () => Effect.void,
                  open: Effect.void,
                }),
              ),
            ),
          ),
        );
        const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);
        const item: ScheduledTaskUpsertInput = {
          ...task(null),
          id: ScheduledTaskId.make(`schedule-${mode}`),
          modelSelection: agPrimary,
        };
        yield* service.upsert(item);
        yield* service.runNow({ id: item.id! });
        assert.deepEqual(yield* Ref.get(seenOnlyWhenHeld), [mode === "manual" ? true : undefined]);
        assert.deepEqual(yield* Ref.get(launched), ["antigravity_antigravity_alpha:gemini-4-neon"]);
      }
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

const makeBoundProvider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<string>,
  opts?: { enabled?: boolean; status?: "ready" | "error" | "warning" },
) => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver,
  enabled: opts?.enabled ?? true,
  installed: true,
  version: null,
  status: opts?.status ?? "ready",
  auth: { status: "authenticated" as const },
  checkedAt: now,
  models: models.map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
  })),
});

it.effect(
  "bound thread switches to an admitted same-provider sibling when its bound account is quota-held",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const sent = yield* Ref.make<Array<string>>([]);
      const resetAt = "2026-11-12T12:00:00.000Z";
      const providers = [
        makeBoundProvider("claude", "claudeAgent", ["claude-opus-5-5"]),
        makeBoundProvider("claude-2", "claudeAgent", ["claude-opus-5-5"]),
      ];
      const context = yield* Layer.build(
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(AgentWorkspace.AgentWorkspace)({
                list: Effect.succeed([]),
                threadAgent: () => Effect.succeed(null),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers as never),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (threadId) =>
                  Effect.succeed({
                    id: threadId,
                    projectId,
                    archivedAt: null,
                    interactionMode: "default",
                    activeRunId: null,
                  } as unknown as OrchestrationV2ThreadShell),
                sendToThread: (request) =>
                  Ref.update(sent, (all) => [
                    ...all,
                    `${request.threadId}:${request.modelSelection?.instanceId}:${request.modelSelection?.model}`,
                  ]).pipe(Effect.as({} as never)),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: () => Effect.die("bound schedule should not launch a new thread"),
              }),
              Layer.mock(RoutingService.RoutingService)({
                admitTurn: (input) =>
                  Effect.succeed(
                    input.instanceId === "claude"
                      ? {
                          title: "Provider usage limit reached",
                          failureClass: "usage_limit" as const,
                          code: "provider_quota_exhausted",
                          resetAt,
                          message: `claude / ${input.model} is exhausted. Available after ${resetAt}.`,
                        }
                      : null,
                  ),
                scheduledRunAccount: () =>
                  Effect.succeed({ selection: roomier, reason: "claude-2 has room" }),
              }),
              Layer.succeed(Scheduler.Scheduler, {
                register: () => Effect.void,
                open: Effect.void,
              }),
            ),
          ),
        ),
      );
      const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);
      const bound = task(ThreadId.make("bound-thread"));
      yield* service.upsert(bound);
      yield* service.runNow({ id: bound.id! });
      assert.deepEqual(yield* Ref.get(sent), ["bound-thread:claude-2:claude-opus-5-5"]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "bound thread rejects cross-provider failover and parks cleanly as waiting until resetAt when no same-provider sibling is admitted",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const sent = yield* Ref.make<Array<string>>([]);
      const resetAt = "2026-11-12T12:00:00.000Z";
      const heldAccounts = yield* Ref.make(new Set<string>(["claude", "claude-2"]));
      const poll = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      const providers = [
        makeBoundProvider("claude", "claudeAgent", ["claude-opus-5-5"]),
        makeBoundProvider("claude-2", "claudeAgent", ["claude-opus-5-5"]),
        makeBoundProvider("codex", "codex", ["claude-opus-5-5", "gpt-6.2-astra"]),
      ];
      const context = yield* Layer.build(
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(AgentWorkspace.AgentWorkspace)({
                list: Effect.succeed([]),
                threadAgent: () => Effect.succeed(null),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers as never),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (threadId) =>
                  Effect.succeed({
                    id: threadId,
                    projectId,
                    archivedAt: null,
                    interactionMode: "default",
                    activeRunId: null,
                  } as unknown as OrchestrationV2ThreadShell),
                sendToThread: (request) =>
                  Ref.update(sent, (all) => [
                    ...all,
                    `${request.threadId}:${request.modelSelection?.instanceId}:${request.modelSelection?.model}`,
                  ]).pipe(Effect.as({} as never)),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: () => Effect.die("bound schedule should not launch a new thread"),
              }),
              Layer.mock(RoutingService.RoutingService)({
                admitTurn: (input) =>
                  Ref.get(heldAccounts).pipe(
                    Effect.map((held) =>
                      held.has(input.instanceId)
                        ? {
                            title: "Provider usage limit reached",
                            failureClass: "usage_limit" as const,
                            code: "provider_quota_exhausted",
                            resetAt,
                            message: `${input.instanceId} / ${input.model} is exhausted. Available after ${resetAt}.`,
                          }
                        : null,
                    ),
                  ),
                // Even if routing suggests a cross-provider account, bound failover must reject it.
                scheduledRunAccount: () =>
                  Effect.succeed({
                    selection: {
                      ...main,
                      instanceId: ProviderInstanceId.make("codex"),
                    },
                    reason: "cross-provider candidate",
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
      const bound = task(ThreadId.make("bound-thread"));
      yield* service.upsert(bound);
      const result = yield* service.runNow({ id: bound.id! });

      // Parked cleanly as waiting until resetAt without firing into a known refusal.
      assert.deepEqual(yield* Ref.get(sent), []);
      assert.equal(result.task.enabled, true);
      assert.equal(result.task.lastRunStatus, "waiting");
      assert.equal(result.task.runCount, 0);
      assert.equal(result.task.nextRunAt, resetAt);
      assert.equal(result.task.execution?.nextEligibleAt, resetAt);
      assert.equal(result.task.execution?.failureClass, "usage_limit");
      assert.equal(result.task.execution?.quotaProviderId, "claude");
      assert.equal(result.waitingForCapacity, true);
      assert.equal(result.waitingUntil, resetAt);
      assert.equal(
        result.message,
        "Waiting for capacity until 7:00 AM EST. The run will start automatically once capacity is available.",
      );

      // Before resetAt, sibling claude-2 recovers -> reconcile releases and dispatches on claude-2!
      yield* Ref.set(heldAccounts, new Set<string>(["claude"]));
      yield* TestClock.adjust("5 minutes");
      yield* Effect.flatten(Ref.get(poll));
      assert.deepEqual(yield* Ref.get(sent), ["bound-thread:claude-2:claude-opus-5-5"]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "bound thread parked on quota hold resumes on its bound account once resetAt passes",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const sent = yield* Ref.make<Array<string>>([]);
      const resetAt = "2026-11-12T12:00:00.000Z";
      const held = yield* Ref.make(true);
      const poll = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      const providers = [makeBoundProvider("claude", "claudeAgent", ["claude-opus-5-5"])];
      const context = yield* Layer.build(
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(AgentWorkspace.AgentWorkspace)({
                list: Effect.succeed([]),
                threadAgent: () => Effect.succeed(null),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers as never),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (threadId) =>
                  Effect.succeed({
                    id: threadId,
                    projectId,
                    archivedAt: null,
                    interactionMode: "default",
                    activeRunId: null,
                  } as unknown as OrchestrationV2ThreadShell),
                sendToThread: (request) =>
                  Ref.update(sent, (all) => [
                    ...all,
                    `${request.threadId}:${request.modelSelection?.instanceId}:${request.modelSelection?.model}`,
                  ]).pipe(Effect.as({} as never)),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: () => Effect.die("bound schedule should not launch a new thread"),
              }),
              Layer.mock(RoutingService.RoutingService)({
                admitTurn: (input) =>
                  Ref.get(held).pipe(
                    Effect.map((isHeld) =>
                      isHeld
                        ? {
                            title: "Provider usage limit reached",
                            failureClass: "usage_limit" as const,
                            code: "provider_quota_exhausted",
                            resetAt,
                            message: `${input.instanceId} / ${input.model} is exhausted. Available after ${resetAt}.`,
                          }
                        : null,
                    ),
                  ),
                scheduledRunAccount: () => Effect.succeed(null),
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
      const bound = task(ThreadId.make("bound-thread"));
      yield* service.upsert(bound);
      const parked = yield* service.runNow({ id: bound.id! });
      assert.equal(parked.task.lastRunStatus, "waiting");
      assert.equal(parked.task.nextRunAt, resetAt);
      assert.deepEqual(yield* Ref.get(sent), []);

      // Still held before resetAt: stays parked.
      yield* TestClock.adjust("1 hour");
      yield* Effect.flatten(Ref.get(poll));
      assert.deepEqual(yield* Ref.get(sent), []);

      // Reset passes and primary account is admitted again: resumes on claude.
      yield* Ref.set(held, false);
      yield* TestClock.adjust("2 hours");
      yield* Effect.flatten(Ref.get(poll));
      assert.deepEqual(yield* Ref.get(sent), ["bound-thread:claude:claude-opus-5-5"]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "ordinary schedules can fail over while Finance waits for verified local admission and never switches providers",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const launched = yield* Ref.make<Array<string>>([]);
      const localSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make("local"),
        model: "qwen4-35b-a3b",
      };
      const claudePrimary: ModelSelection = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      };
      const guide: OrgModelGuide = {
        version: 1,
        accounts: {
          local: { name: "Local", effortOption: "effort" },
          antigravity_antigravity_alpha: { name: "Antigravity - Alpha" },
          claudeAgent: { name: "Claude 1" },
          "claude-2": { name: "Claude 2" },
          codex: { name: "ChatGPT" },
        },
        models: {
          "qwen4-35b-a3b": "Qwen4",
          "gemini-4-neon": "Gemini 4 Neon",
          "claude-opus-5-5": "Claude Opus",
          "gpt-6.2-astra": "GPT-6.2 Astra",
        },
        jobs: {
          sweep: {
            instanceId: "local",
            model: "qwen4-35b-a3b",
            effort: "high",
            fallback: {
              instanceId: "antigravity_antigravity_alpha",
              model: "gemini-4-neon",
            },
            why: "Sweep runs locally with Antigravity fallback.",
          },
          planning: {
            instanceId: "claudeAgent",
            model: "claude-opus-5-5",
            fallback: { instanceId: "codex", model: "gpt-6.2-astra" },
            why: "Planning prefers Claude.",
          },
          build: {
            instanceId: "claudeAgent",
            model: "claude-opus-5-5",
            fallback: { instanceId: "codex", model: "gpt-6.2-astra" },
            why: "Build prefers Claude.",
          },
          copy: {
            instanceId: "claudeAgent",
            model: "claude-opus-5-5",
            fallback: { instanceId: "codex", model: "gpt-6.2-astra" },
            why: "Copy prefers Claude.",
          },
          research: {
            instanceId: "claudeAgent",
            model: "claude-opus-5-5",
            fallback: { instanceId: "codex", model: "gpt-6.2-astra" },
            why: "Research prefers Claude.",
          },
          review: {
            instanceId: "claudeAgent",
            model: "claude-opus-5-5",
            fallback: { instanceId: "codex", model: "gpt-6.2-astra" },
            why: "Review prefers Claude.",
          },
        },
      };
      const providers = [
        makeBoundProvider("local", "claudeAgent", ["qwen4-35b-a3b"]),
        makeBoundProvider("antigravity_antigravity_alpha", "antigravity", ["gemini-4-neon"]),
        makeBoundProvider("claudeAgent", "claudeAgent", ["claude-opus-5-5"]),
        makeBoundProvider("claude-2", "claudeAgent", ["claude-opus-5-5"]),
        makeBoundProvider("codex", "codex", ["gpt-6.2-astra"]),
      ];
      const heldAccounts = yield* Ref.make(new Set<string>(["local", "claudeAgent", "claude-2"]));
      const boundThread = ThreadId.make("agent:org:finance-admin");
      const custom = ThreadId.make("custom-private-thread");
      const cloud = ThreadId.make("cloud-owned-finance");
      const endpointVerified = yield* Ref.make(true);
      const nextThread = yield* Ref.make(0);
      const context = yield* Layer.build(
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(ServerSettingsService)({
                getSettings: Effect.gen(function* () {
                  if (!(yield* Ref.get(endpointVerified))) return DEFAULT_SERVER_SETTINGS;
                  return {
                    ...DEFAULT_SERVER_SETTINGS,
                    providerInstances: {
                      [localSelection.instanceId]: {
                        driver: ProviderDriverKind.make("claudeAgent"),
                        environment: [
                          {
                            name: "ANTHROPIC_BASE_URL",
                            value: "http://127.0.0.1:8080",
                            sensitive: false,
                          },
                        ],
                      },
                    },
                  };
                }),
              }),
              Layer.mock(AgentWorkspace.AgentWorkspace)({
                threadAgent: (id) =>
                  Effect.succeed(
                    id === custom || id === cloud
                      ? { agentId: "org:finance-admin", archived: false }
                      : null,
                  ),
                list: Effect.succeed([
                  {
                    profile: {
                      id: "org:finance-admin",
                      modelSelection: claudePrimary,
                    },
                    goals: [{ id: "review-goal", status: "active" }],
                  },
                ] as never),
                attachWorker: () => Effect.succeed([]),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed(providers as never),
              }),
              Layer.succeed(ModelGuide.ModelGuide, {
                current: Effect.succeed(guide),
                set: () => Effect.void,
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: (id) =>
                  Effect.succeed(
                    id === boundThread || id === custom || id === cloud
                      ? ({
                          id,
                          projectId,
                          archivedAt: null,
                          interactionMode: "default",
                          activeRunId: null,
                          modelSelection: id === cloud ? claudePrimary : localSelection,
                        } as OrchestrationV2ThreadShell)
                      : null,
                  ),
                sendToThread: (request) =>
                  Ref.update(launched, (all) => [
                    ...all,
                    `send:${request.modelSelection?.instanceId}:${request.modelSelection?.model}:${request.modelSelection?.options?.[0]?.value}`,
                  ]).pipe(Effect.as({} as never)),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (request) =>
                  Ref.updateAndGet(nextThread, (n) => n + 1).pipe(
                    Effect.flatMap((n) =>
                      (request.prepareOnly
                        ? Effect.void
                        : Ref.update(launched, (all) => [
                            ...all,
                            `${request.modelSelection.instanceId}:${request.modelSelection.model}`,
                          ])
                      ).pipe(Effect.as({ threadId: ThreadId.make(`thread-${n}`) } as never)),
                    ),
                  ),
              }),
              Layer.mock(RoutingService.RoutingService)({
                scheduledRunAccount: () => Effect.succeed(null),
                admitTurn: (input) =>
                  Ref.get(heldAccounts).pipe(
                    Effect.map((held) =>
                      held.has(input.instanceId)
                        ? {
                            title: "Provider usage limit reached",
                            failureClass: "usage_limit" as const,
                            code: "provider_quota_exhausted",
                            resetAt: "2026-11-12T12:00:00.000Z",
                            message: `${input.instanceId} / ${input.model} is exhausted.`,
                          }
                        : null,
                    ),
                  ),
              }),
              Layer.succeed(Scheduler.Scheduler, {
                register: () => Effect.void,
                open: Effect.void,
              }),
            ),
          ),
        ),
      );
      const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);

      // 1. An ordinary sweep whose local primary fails admitTurn stays on its own account (its
      // Gemini fallback is on another account, which only department wakes may use) and parks
      // cleanly as waiting before claiming or launching a thread.
      const sweepTask = {
        ...task(null),
        id: ScheduledTaskId.make("sweep-local-failover"),
        jobKind: "sweep" as const,
        modelSelection: localSelection,
      };
      yield* service.upsert(sweepTask);
      const sweepHeld = yield* service.runNow({ id: sweepTask.id });
      assert.equal(sweepHeld.task.lastRunStatus, "waiting");
      assert.equal(sweepHeld.task.execution?.quotaProviderId, "local");
      assert.equal(sweepHeld.task.runCount, 0);

      // A cloud primary and an available cloud sibling cannot bypass a local hold.
      const financeTask = {
        ...task(null),
        id: ScheduledTaskId.make("agent-goal:review-goal"),
        jobKind: "review" as const,
        modelSelection: claudePrimary,
      };
      yield* service.upsert(financeTask);
      const held = yield* service.runNow({ id: financeTask.id });
      assert.equal(held.task.lastRunStatus, "waiting");
      yield* Ref.set(heldAccounts, new Set<string>(["local"]));
      const retry = yield* service.runNow({ id: financeTask.id });
      assert.equal(retry.task.lastRunStatus, "waiting");
      assert.equal(yield* Ref.get(nextThread), 0);
      yield* Ref.set(heldAccounts, new Set<string>());
      yield* service.runNow({ id: financeTask.id });

      const disabled = {
        ...task(boundThread),
        id: ScheduledTaskId.make("private-off"),
        enabled: false,
      };
      yield* service.upsert(disabled);
      const off = (yield* service.runNow({ id: disabled.id })).task;
      assert.isFalse(off.enabled);
      assert.isNull(off.nextRunAt);

      const adopted = { ...task(null), id: ScheduledTaskId.make("private-managed") };
      yield* service.upsert(adopted);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE agent_director SET config=json_set(config, '$.agentId', 'org:finance-admin', '$.enabled', json('true'))`;
      yield* sql`INSERT INTO agent_director_responsibilities(task_id,worker_thread_id,paused) VALUES (${adopted.id},'managed-worker',0)`;
      yield* Ref.set(endpointVerified, false);
      const waiting = (yield* service.runNow({ id: adopted.id })).task;
      yield* Ref.set(endpointVerified, true);
      assert.isTrue((yield* service.privateResponsibilities).has(adopted.id));
      assert.equal(waiting.lastRunStatus, "waiting");
      assert.equal(waiting.runCount, 0);
      assert.isEmpty(yield* sql`SELECT id FROM agent_director_runs WHERE task_id=${adopted.id}`);

      const bound = { ...task(boundThread), id: ScheduledTaskId.make("finance-bound") };
      yield* service.upsert(bound);
      assert.equal((yield* service.runNow({ id: bound.id })).task.lastRunStatus, "waiting");
      yield* service.upsert({ ...bound, modelSelection: localSelection });
      yield* Ref.set(endpointVerified, false);
      assert.equal((yield* service.runNow({ id: bound.id })).task.lastRunStatus, "waiting");
      yield* Ref.set(endpointVerified, true);
      yield* service.runNow({ id: bound.id });

      // Private ownership can come from the workspace index even without a canonical ID.
      for (const id of [custom, cloud]) {
        const other = {
          ...task(id),
          id: ScheduledTaskId.make("schedule-" + id),
          modelSelection: localSelection,
        };
        yield* service.upsert(other);
        yield* Ref.set(endpointVerified, false);
        assert.equal((yield* service.runNow({ id: other.id })).task.lastRunStatus, "waiting");
        yield* Ref.set(endpointVerified, true);
        const run = yield* service.runNow({ id: other.id });
        if (id === cloud) assert.equal(run.task.lastRunStatus, "waiting");
      }

      assert.deepEqual(yield* Ref.get(launched), [
        "send:local:qwen4-35b-a3b:high",
        "send:local:qwen4-35b-a3b:high",
        "send:local:qwen4-35b-a3b:high",
      ]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "a department wake may stand in on another account while the auditor, by any goal it holds, and an ordinary outreach schedule wait for their own",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const offered = yield* Ref.make<ReadonlyArray<string | null>>([]);
      const launched = yield* Ref.make<ReadonlyArray<string>>([]);
      const codex: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.3-astra",
      };
      const guide: OrgModelGuide = {
        version: 1,
        accounts: {
          codex: { name: "ChatGPT", effortOption: "reasoningEffort" },
          antigravity_antigravity_cs: { name: "Antigravity - CS" },
          antigravity_antigravity_alpha: { name: "Antigravity - Alpha" },
        },
        models: {},
        jobs: {
          planning: {
            instanceId: "codex",
            model: "gpt-6.3-astra",
            effort: "high",
            fallback: { instanceId: "antigravity_antigravity_cs", model: "gemini-4-neon" },
            why: "planning",
          },
          build: { instanceId: "codex", model: "gpt-6.3-astra", effort: "high", why: "build" },
          review: { instanceId: "codex", model: "gpt-6.3-astra", effort: "high", why: "review" },
          copy: {
            instanceId: "codex",
            model: "gpt-6.3-astra",
            effort: "medium",
            fallback: { instanceId: "antigravity_antigravity_alpha", model: "gemini-4-neon" },
            why: "copy",
          },
          research: {
            instanceId: "codex",
            model: "gpt-6.3-astra",
            effort: "high",
            why: "research",
          },
          sweep: { instanceId: "codex", model: "gpt-6.3-astra", effort: "low", why: "sweep" },
        },
      };
      const context = yield* Layer.build(
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(AgentWorkspace.AgentWorkspace)({
                list: Effect.succeed([
                  {
                    profile: { id: "org:acme-sales", modelSelection: codex },
                    goals: [{ id: "org:acme-sales", status: "active" }],
                  },
                  {
                    profile: { id: "org:system-auditor", modelSelection: codex },
                    goals: [
                      { id: "org:system-auditor", status: "active" },
                      { id: "goal:audit-extra", status: "active" },
                    ],
                  },
                ] as never),
                attachWorker: () => Effect.succeed([]),
              }),
              Layer.succeed(ModelGuide.ModelGuide, {
                current: Effect.succeed(guide),
                set: () => Effect.void,
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(null),
                sendToThread: (request) =>
                  Ref.update(launched, (all) => [
                    ...all,
                    `send:${request.modelSelection?.instanceId}:${request.modelSelection?.model}`,
                  ]).pipe(Effect.as({} as never)),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: (request) =>
                  (request.prepareOnly
                    ? Effect.void
                    : Ref.update(launched, (all) => [
                        ...all,
                        `${request.modelSelection.instanceId}:${request.modelSelection.model}`,
                      ])
                  ).pipe(Effect.as({ threadId: ThreadId.make("thread-standin") } as never)),
              }),
              // Codex is at its limit: routing takes the stand-in it is offered, and keeps the
              // run on Codex (where admission holds it) when it is offered none.
              Layer.mock(RoutingService.RoutingService)({
                admitTurn: () => Effect.succeed(null),
                scheduledRunAccount: (req) => {
                  const fallback = req.fallback ?? null;
                  return Ref.update(offered, (all) => [
                    ...all,
                    fallback === null ? null : `${fallback.instanceId}:${fallback.model}`,
                  ]).pipe(
                    Effect.as(
                      fallback === null ? null : { selection: fallback, reason: "codex is held" },
                    ),
                  );
                },
              }),
              Layer.succeed(Scheduler.Scheduler, {
                register: () => Effect.void,
                open: Effect.void,
              }),
            ),
          ),
        ),
      );
      const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);

      const wakeId = ScheduledTaskId.make("agent-goal:org:acme-sales");
      yield* service.upsert({
        ...task(null),
        id: wakeId,
        modelSelection: codex,
        jobKind: "planning",
      });
      yield* service.runNow({ id: wakeId });

      // The auditor runs only on its own account, even when its job's guide names a stand-in.
      const auditorId = ScheduledTaskId.make("agent-goal:org:system-auditor");
      yield* service.upsert({
        ...task(null),
        id: auditorId,
        modelSelection: codex,
        jobKind: "planning",
      });
      yield* service.runNow({ id: auditorId });
      // So does any other goal it holds, known by its owner.
      const auditExtraId = ScheduledTaskId.make("agent-goal:goal:audit-extra");
      yield* service.upsert({
        ...task(null),
        id: auditExtraId,
        modelSelection: codex,
        jobKind: "planning",
      });
      yield* service.runNow({ id: auditExtraId });

      const outreachId = ScheduledTaskId.make("vendor-outreach-send");
      yield* service.upsert({
        ...task(null),
        id: outreachId,
        modelSelection: codex,
        jobKind: "copy",
      });
      yield* service.runNow({ id: outreachId });

      assert.deepEqual(yield* Ref.get(offered), ["antigravity_antigravity_cs:gemini-4-neon", null]);
      assert.deepEqual(yield* Ref.get(launched), [
        "send:antigravity_antigravity_cs:gemini-4-neon",
        "send:codex:gpt-6.3-astra",
        "send:codex:gpt-6.3-astra",
        "codex:gpt-6.3-astra",
      ]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

// A wake refused at its account's limit, parked until that limit lifts.
const parkedOnLimit = (quotaProviderId: string) =>
  JSON.stringify({
    messageId: null,
    checkedAt: null,
    checkpoint: null,
    outstanding: [],
    retryCount: 0,
    nextEligibleAt: null,
    reason: "Provider quota remains unavailable.",
    failureClass: "usage_limit",
    quotaProviderId,
  });

it.effect(
  "held Finance and auditor wakes wait on their own accounts while another department's wake moves to the stand-in",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const sql = yield* SqlClient.SqlClient;
      const sent = yield* Ref.make<ReadonlyArray<string>>([]);
      const poll = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      const codex: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.3-astra",
      };
      const standIn = { instanceId: "antigravity_antigravity_cs", model: "gemini-4-neon" };
      const job = (why: string) => ({
        instanceId: "codex",
        model: "gpt-6.3-astra",
        effort: "high" as const,
        fallback: standIn,
        why,
      });
      const guide: OrgModelGuide = {
        version: 1,
        accounts: {
          codex: { name: "ChatGPT", effortOption: "reasoningEffort" },
          antigravity_antigravity_cs: { name: "Antigravity - CS" },
        },
        models: {},
        jobs: {
          planning: job("planning"),
          build: job("build"),
          review: job("review"),
          copy: job("copy"),
          research: job("research"),
          sweep: job("sweep"),
        },
      };
      const context = yield* Layer.build(
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              // Finance holds a goal whose id does not name its lane, so only its owner shows
              // that the wake is private.
              Layer.mock(AgentWorkspace.AgentWorkspace)({
                list: Effect.succeed([
                  {
                    profile: { id: "org:acme-sales", modelSelection: codex },
                    goals: [{ id: "org:acme-sales", status: "active" }],
                  },
                  {
                    profile: { id: "org:finance-admin", modelSelection: codex },
                    goals: [{ id: "goal:weekly-books", status: "active" }],
                  },
                  {
                    profile: { id: "org:system-auditor", modelSelection: codex },
                    goals: [{ id: "goal:audit-extra", status: "active" }],
                  },
                ] as never),
                attachWorker: () => Effect.succeed([]),
              }),
              Layer.succeed(ModelGuide.ModelGuide, {
                current: Effect.succeed(guide),
                set: () => Effect.void,
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(null),
                sendToThread: (request) =>
                  Ref.update(sent, (all) => [
                    ...all,
                    `${request.scheduledTaskId}:${request.modelSelection?.instanceId}`,
                  ]).pipe(Effect.as({} as never)),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: () => Effect.succeed({ threadId: ThreadId.make("thread-none") } as never),
              }),
              // Codex is at its limit and takes the stand-in it is offered. The local cards are
              // held too, and routing would move their run to another Claude account, which the
              // Claude-only check allows but Finance's local-only rule does not.
              Layer.mock(RoutingService.RoutingService)({
                scheduledRunAccount: (req) => {
                  const moved =
                    req.current.instanceId === "local"
                      ? { ...req.current, instanceId: ProviderInstanceId.make("claude-2") }
                      : (req.fallback ?? null);
                  return Effect.succeed(
                    moved === null ? null : { selection: moved, reason: "the account is held" },
                  );
                },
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
      const salesId = ScheduledTaskId.make("agent-goal:org:acme-sales");
      const financeId = ScheduledTaskId.make("agent-goal:goal:weekly-books");
      // The auditor's goal whose id does not name it waits for Codex, known by its owner.
      const auditExtraId = ScheduledTaskId.make("agent-goal:goal:audit-extra");
      yield* service.upsert({
        ...task(null),
        id: salesId,
        modelSelection: codex,
        jobKind: "planning",
      });
      yield* service.upsert({
        ...task(null),
        id: financeId,
        modelSelection: { instanceId: ProviderInstanceId.make("local"), model: "qwen4-35b-a3b" },
      });
      yield* service.upsert({
        ...task(null),
        id: auditExtraId,
        modelSelection: codex,
        jobKind: "planning",
      });
      for (const [id, account] of [
        [salesId, "codex"],
        [financeId, "local"],
        [auditExtraId, "codex"],
      ] as const) {
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'waiting', run_count = 1,
            next_run_at = ${now}, execution_json = ${parkedOnLimit(account)}
          WHERE task_id = ${id}`;
      }

      yield* Effect.flatten(Ref.get(poll));
      yield* Effect.flatten(Ref.get(poll));

      const rows = yield* sql<{
        task_id: string;
        last_run_status: string;
        failure_class: string | null;
      }>`SELECT task_id, last_run_status,
          json_extract(execution_json, '$.failureClass') AS failure_class
        FROM scheduled_tasks ORDER BY task_id`;
      const finance = rows.find((row) => row.task_id === financeId);
      const auditExtra = rows.find((row) => row.task_id === auditExtraId);
      const sales = rows.find((row) => row.task_id === salesId);
      assert.equal(finance?.last_run_status, "waiting");
      assert.equal(finance?.failure_class, "usage_limit");
      assert.equal(auditExtra?.last_run_status, "waiting");
      assert.equal(auditExtra?.failure_class, "usage_limit");
      assert.notEqual(sales?.last_run_status, "waiting");
      assert.deepEqual(yield* Ref.get(sent), [`${salesId}:antigravity_antigravity_cs`]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

// `held` names whole-account holds; `<id>:gemini` is a hold on that account's Gemini window only.
const department = (
  parked = false,
  parkedOn = "codex",
  opts: {
    readonly automatic?: boolean;
    readonly used?: Record<string, number>;
    /** Days to each account's weekly reset; without one a reading carries no pace. */
    readonly daysLeft?: Record<string, number>;
    /** How old each reading is. */
    readonly ageMs?: Record<string, number>;
    /** Percent of its week agents leave on Claude 2, or on `floorOn`. */
    readonly floor?: number;
    readonly floorOn?: "codex" | "rm";
    /** An account whose provider says it cannot report usage. */
    readonly noUsage?: string;
    readonly kind?: DirectorJobKind;
    /** Wake fallbacks by account, in the guide's order, instead of the full list. */
    readonly order?: ReadonlyArray<"rm" | "cs" | "claude-2">;
    /** The guide's fallbacks for every job. */
    readonly fallbacks?: ReadonlyArray<ModelSelection>;
    /** The guide's first choice, instead of Codex. */
    readonly lead?: "rm" | "claude-2";
    /** The engineer's own model, instead of Astra. */
    readonly seat?: ModelSelection;
    /** Finance and Admin's own model, instead of Astra. */
    readonly books?: ModelSelection;
    readonly boundTo?: ModelSelection;
  } = {},
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const sql = yield* SqlClient.SqlClient;
    const held = yield* Ref.make(new Set(["codex", "rm"]));
    const storeDown = yield* Ref.make(false);
    const localUp = yield* Ref.make(false);
    const launched = yield* Ref.make<string[]>([]);
    const sent = yield* Ref.make<string[]>([]);
    const poll = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const astra = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.3-astra" };
    const neon = (id: string) => ({ instanceId: id, model: "gemini-4-neon", effort: "high" });
    const sonnet = { instanceId: "claude-2", model: "claude-sonnet-5-5", effort: "medium" };
    const pick = (id: "rm" | "cs" | "claude-2") => (id === "claude-2" ? sonnet : neon(id));
    const job = {
      ...(opts.lead ? pick(opts.lead) : astra),
      why: "default",
      ...(opts.fallbacks ? { fallbacks: opts.fallbacks } : {}),
    };
    const kind = opts.kind ?? "build";
    const accounts: OrgModelGuide["accounts"] = {
      cs: { name: "CS", effortOption: "effort" },
      "claude-2": { name: "Claude", effortOption: "effort" },
    };
    const floorOn = opts.floorOn ?? "claude-2";
    const guide: OrgModelGuide = {
      version: 1,
      accounts:
        opts.floor === undefined
          ? accounts
          : {
              ...accounts,
              [floorOn]: { name: floorOn, ...accounts[floorOn], agentFloorPercent: opts.floor },
            },
      models: {},
      jobs: { planning: job, build: job, research: job, copy: job, review: job, sweep: job },
      wakeFallbacks: {
        [kind]: opts.order?.map(pick) ?? [
          neon("rm"),
          neon("disabled"),
          neon("api"),
          neon("off"),
          neon("paid"),
          neon("wrong-model"),
          neon("cs"),
          sonnet,
        ],
      },
    };
    // A fresh weekly reading for the accounts a test marks as used.
    const metered = <P extends { readonly instanceId: string }>(provider: P) => {
      const { instanceId } = provider;
      const usedPercent = opts.used?.[instanceId];
      const days = opts.daysLeft?.[instanceId];
      const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(Date.parse(now) + ms));
      if (instanceId === opts.noUsage)
        return {
          ...provider,
          // As the real ChatGPT account signs in: usable, though it reports no usage.
          auth: { status: "authenticated" as const, type: "chatgpt" },
          usageLimits: {
            checkedAt: at(0),
            windows: [],
            unavailable: { reason: "unsupported" as const },
          },
        };
      return usedPercent === undefined
        ? provider
        : {
            ...provider,
            usageLimits: {
              checkedAt: at(-(opts.ageMs?.[instanceId] ?? 0)),
              windows: [
                {
                  kind: "weekly",
                  id: "week",
                  label: "Week",
                  usedPercent,
                  ...(days === undefined ? {} : { resetsAt: at(days * 86_400_000) }),
                },
              ],
            },
          };
    };
    const localProvider = makeBoundProvider("local", "claudeAgent", ["qwen4-35b-a3b-think"]);
    const providers = [
      makeBoundProvider("codex", "codex", [astra.model]),
      makeBoundProvider("rm", "antigravity", ["gemini-4-neon"]),
      makeBoundProvider("disabled", "antigravity", ["gemini-4-neon"], { enabled: false }),
      {
        ...makeBoundProvider("api", "antigravity", ["gemini-4-neon"]),
        auth: { status: "authenticated", type: "api-key" },
      },
      makeBoundProvider("off", "antigravity", ["gemini-4-neon"]),
      makeBoundProvider("paid", "antigravity", ["gemini-4-neon"]),
      makeBoundProvider("wrong-model", "antigravity", ["gemini-4-carbon"]),
      makeBoundProvider("cs", "antigravity", ["gemini-4-neon"]),
      makeBoundProvider("claude-2", "claudeAgent", ["claude-sonnet-5-5", "claude-haiku-5-5"]),
    ].map(metered);
    const id = ScheduledTaskId.make("agent-goal:org:eng");
    const context = yield* Layer.build(
      ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            ServerSettingsService.layerTest({
              providerInstances: {
                [ProviderInstanceId.make("off")]: {
                  driver: ProviderDriverKind.make("antigravity"),
                  enabled: false,
                },
                [ProviderInstanceId.make("codex")]: {
                  driver: ProviderDriverKind.make("codex"),
                  enabled: true,
                },
                [ProviderInstanceId.make("local")]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  enabled: true,
                  environment: [
                    {
                      name: "ANTHROPIC_BASE_URL",
                      value: "http://127.0.0.1:8080",
                      sensitive: false,
                    },
                  ],
                },
                [ProviderInstanceId.make("claude-2")]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  enabled: true,
                },
              },
              autoPilotAccounts: {
                [ProviderInstanceId.make("paid")]: { billing: "paid" },
                [ProviderInstanceId.make("codex")]: { use: false },
                [ProviderInstanceId.make("claude-2")]: { use: false },
              },
              ...(opts.automatic ? { routingMode: "automatic" as const } : {}),
            }),
            Layer.mock(AgentWorkspace.AgentWorkspace)({
              // The organisation file's job kind lives on the goal record; org:untyped has none.
              list: Ref.get(storeDown).pipe(
                Effect.flatMap((down) =>
                  down
                    ? Effect.fail(new Error("agent store unreadable") as never)
                    : Effect.succeed([
                        {
                          profile: { id: "team:engineer", modelSelection: opts.seat ?? astra },
                          goals: [
                            { id: "org:eng", status: "active", jobKind: kind },
                            { id: "org:untyped", status: "active" },
                            { id: "goal:custom", status: "active", jobKind: "build" },
                          ],
                        },
                        {
                          profile: { id: "org:system-auditor", modelSelection: astra },
                          goals: [{ id: "org:other", status: "active", jobKind: "build" }],
                        },
                        {
                          profile: {
                            id: "org:finance-admin",
                            modelSelection: opts.books ?? astra,
                          },
                          goals: [{ id: "org:books", status: "active", jobKind: "build" }],
                        },
                      ] as never),
                ),
              ),
              threadAgent: (thread) =>
                Effect.succeed(
                  thread === "opaque" ? ({ agentId: "org:finance-admin" } as never) : null,
                ),
              attachWorker: () => Effect.succeed([]),
            }),
            Layer.succeed(ModelGuide.ModelGuide, {
              current: Effect.succeed(guide),
              set: () => Effect.void,
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Ref.get(localUp).pipe(
                Effect.map((up) => (up ? [...providers, localProvider] : providers) as never),
              ),
            }),
            Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
              inspect: (provider) =>
                Ref.get(held).pipe(
                  Effect.map((set) =>
                    !set.has(provider.instanceId) && set.has(`${provider.instanceId}:gemini`)
                      ? { blocked: true, scope: ["gemini"], resetAt: "2026-11-12T12:00:00.000Z" }
                      : {
                          blocked: set.has(provider.instanceId),
                          resetAt: "2026-11-12T12:00:00.000Z",
                        },
                  ),
                ),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () =>
                Effect.succeed(
                  opts.boundTo
                    ? ({
                        id: "bound",
                        projectId,
                        archivedAt: null,
                        activeRunId: null,
                        interactionMode: "default",
                        modelSelection: opts.boundTo,
                      } as never)
                    : null,
                ),
              sendToThread: (req) =>
                Ref.update(sent, (all) => [
                  ...all,
                  `${req.modelSelection?.instanceId}:${req.modelSelection?.model}:${req.modelSelection?.options?.[0]?.value}`,
                ]).pipe(Effect.as({} as never)),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: (req) =>
                (req.prepareOnly
                  ? Effect.void
                  : Ref.update(sent, (all) => [
                      ...all,
                      "ordinary:" + req.modelSelection.instanceId,
                    ]).pipe(
                      Effect.andThen(
                        Ref.update(launched, (all) => [
                          ...all,
                          `${req.modelSelection.instanceId}:${req.modelSelection.model}`,
                        ]),
                      ),
                    )
                ).pipe(Effect.as({ threadId: ThreadId.make("thread-department") } as never)),
            }),
            Layer.mock(RoutingService.RoutingService)({
              scheduledRunAccount: () => Effect.succeed(null),
              admitTurn: (req) =>
                Ref.get(held).pipe(
                  Effect.map((set) =>
                    set.has(req.instanceId) ||
                    set.has(`${req.instanceId}:${req.model}`) ||
                    (set.has(`${req.instanceId}:gemini`) && req.model.includes("gemini"))
                      ? {
                          title: "Held",
                          message: "Held",
                          failureClass: "usage_limit" as const,
                          code: "provider_quota_exhausted",
                          resetAt: "2026-11-12T12:00:00.000Z",
                        }
                      : null,
                  ),
                ),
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
    const add = (
      name: string,
      jobKind: DirectorJobKind | null = kind,
      thread: ThreadId | null = null,
      model: ModelSelection = parked ? main : astra,
    ) =>
      Effect.gen(function* () {
        const key = ScheduledTaskId.make(name);
        yield* service.upsert({
          ...task(thread),
          id: key,
          jobKind,
          modelSelection: model,
        });
        if (parked)
          yield* sql`UPDATE scheduled_tasks SET last_run_status='waiting',run_count=1,next_run_at=${now},execution_json=${parkedOnLimit(parkedOn)} WHERE task_id=${key}`;
        return key;
      });
    return {
      id,
      service,
      /** Makes a schedule due now, so the next poll runs it. */
      due: (key: ScheduledTaskId) =>
        sql`UPDATE scheduled_tasks SET next_run_at=${now} WHERE task_id=${key}`,
      held,
      storeDown,
      localUp,
      add,
      sent: Ref.get(sent),
      /** Each launched run's account and model. */
      launched: Ref.get(launched),
      poll: Effect.flatten(Ref.get(poll)),
    };
  });

const listed = (
  h: { readonly service: ScheduledTaskService.ScheduledTaskService["Service"] },
  id: string,
) => h.service.list().pipe(Effect.map(({ tasks }) => tasks.find((t) => t.id === id)));

it.effect(
  "a team-owned department can reach a later eligible subscription without moving ordinary or protected work",
  () =>
    Effect.gen(function* () {
      const h = yield* department();
      for (const key of [
        h.id,
        "agent-goal:org:other",
        "agent-goal:org:books",
        "agent-goal:goal:custom",
        "ordinary-build",
      ]) {
        const id = yield* h.add(key);
        yield* h.service.runNow({ id });
      }
      assert.deepEqual(yield* h.sent, [
        "cs:gemini-4-neon:high",
        "codex:gpt-6.3-astra:undefined",
        "codex:gpt-6.3-astra:undefined",
      ]);
      const ordinary = yield* listed(h, "ordinary-build");
      assert.equal(ordinary?.lastRunStatus, "waiting");
      assert.equal(ordinary?.execution?.quotaProviderId, "codex");
      assert.equal(ordinary?.runCount, 0);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "parked department retries honor the current goal owner and only release to admitted capacity",
  () =>
    Effect.gen(function* () {
      const h = yield* department(true);
      yield* Ref.set(h.held, new Set(["codex", "rm", "cs"]));
      for (const key of [
        h.id,
        "agent-goal:org:other",
        "agent-goal:org:books",
        "agent-goal:org:missing",
      ]) {
        yield* h.add(key);
      }
      yield* h.poll;
      yield* h.poll;
      assert.deepEqual(yield* h.sent, ["claude-2:claude-sonnet-5-5:medium"]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "unavailable department capacity waits before claiming and resumes once on the primary",
  () =>
    Effect.gen(function* () {
      const h = yield* department();
      yield* Ref.set(h.held, new Set(["codex", "rm", "cs", "claude-2"]));
      yield* h.add(h.id);
      yield* h.due(h.id);
      yield* h.poll;
      const result = yield* listed(h, h.id);
      assert.equal(result?.lastRunStatus, "waiting");
      assert.equal(result?.runCount, 0);
      assert.deepEqual(yield* h.sent, []);
      yield* Ref.set(h.held, new Set());
      yield* TestClock.setTime(Date.parse(now) + 300_000);
      yield* h.poll;
      yield* h.poll;
      assert.deepEqual(yield* h.sent, ["codex:gpt-6.3-astra:undefined"]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a manual run re-checks department capacity at once after a capacity wait", () =>
  Effect.gen(function* () {
    const h = yield* department();
    yield* Ref.set(h.held, new Set(["codex", "rm", "cs", "claude-2"]));
    yield* h.add(h.id);
    yield* h.due(h.id);
    yield* h.poll;
    const waiting = yield* listed(h, h.id);
    assert.equal(waiting?.lastRunStatus, "waiting");
    const waitingResult = yield* h.service.runNow({ id: h.id });
    assert.equal(waitingResult.task.lastRunStatus, "waiting");
    assert.equal(waitingResult.waitingForCapacity, true);
    assert.equal(waitingResult.waitingUntil, null);
    assert.equal(
      waitingResult.message,
      "Waiting for capacity (reset time unknown). The run will start automatically once capacity is available.",
    );
    // Only the schedule waits for the retry; a manual run is not fenced by it.
    assert.equal(waiting?.execution?.nextEligibleAt ?? null, null);
    assert.equal(waiting?.nextRunAt, "2026-11-12T10:05:00.000Z");
    yield* Ref.set(h.held, new Set(["codex", "rm"]));
    yield* TestClock.setTime(Date.parse(now) + 30_000);
    const freeResult = yield* h.service.runNow({ id: h.id });
    assert.equal(freeResult.waitingForCapacity, false);
    assert.equal(freeResult.waitingUntil, null);
    assert.equal(freeResult.message, "Started. The result shows here when it finishes.");
    assert.deepEqual(yield* h.sent, ["cs:gemini-4-neon:high"]);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a hold on a fallback's own model family keeps the department wake's objective", () =>
  Effect.gen(function* () {
    const h = yield* department(true, "rm");
    const sql = yield* SqlClient.SqlClient;
    // The wake ran on the Gemini fallback, whose Gemini window is spent. The Astra primary's
    // account is free of that window but held itself, like every other choice.
    yield* Ref.set(h.held, new Set(["codex", "rm:gemini", "cs", "claude-2"]));
    yield* h.add(h.id);
    const later = "2026-11-12T11:00:00.000Z";
    yield* sql`UPDATE scheduled_tasks SET next_run_at=${later} WHERE task_id=${h.id}`;
    yield* h.poll;
    const kept = yield* listed(h, h.id);
    assert.equal(kept?.lastRunStatus, "waiting");
    assert.equal(kept?.execution?.failureClass, "usage_limit");
    assert.equal(kept?.execution?.quotaProviderId, "rm");
    assert.equal(kept?.nextRunAt, later);
    assert.deepEqual(yield* h.sent, []);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "dispatches on-prem local Finance wakes under manual routing when autoPilotAccounts.local.use is false while rejecting paid and disabled",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const localSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make("local"),
        model: "qwen4-35b-a3b-think",
      };
      const sent = yield* Ref.make<Array<string>>([]);
      const localEnabled = yield* Ref.make(true);
      const localPaid = yield* Ref.make(false);
      const localProvider = {
        ...makeBoundProvider("local", "claudeAgent", [localSelection.model]),
        auth: { status: "authenticated" as const },
      };
      const context = yield* Layer.build(
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(ServerSettingsService)({
                getSettings: Effect.gen(function* () {
                  return {
                    ...DEFAULT_SERVER_SETTINGS,
                    routingMode: "manual" as const,
                    providerInstances: {
                      [localSelection.instanceId]: {
                        driver: ProviderDriverKind.make("claudeAgent"),
                        enabled: yield* Ref.get(localEnabled),
                        environment: [
                          {
                            name: "ANTHROPIC_BASE_URL",
                            value: "http://127.0.0.1:8080",
                            sensitive: false,
                          },
                        ],
                      },
                    },
                    autoPilotAccounts: {
                      [localSelection.instanceId]: {
                        use: false,
                        ...((yield* Ref.get(localPaid)) ? { billing: "paid" as const } : {}),
                      },
                    },
                  };
                }),
              }),
              Layer.mock(AgentWorkspace.AgentWorkspace)({
                list: Effect.succeed([
                  {
                    profile: { id: "org:finance-admin", modelSelection: localSelection },
                    goals: [{ id: "org:finance-admin", status: "active" }],
                  },
                ] as never),
                threadAgent: () => Effect.succeed(null),
                attachWorker: () => Effect.succeed([]),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([localProvider] as never),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(null),
                sendToThread: (request) =>
                  Ref.update(sent, (all) => [
                    ...all,
                    `${request.modelSelection?.instanceId}:${request.modelSelection?.model}`,
                  ]).pipe(Effect.as({} as never)),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: () => Effect.succeed({ threadId: ThreadId.make("thread-local") } as never),
              }),
              Layer.mock(RoutingService.RoutingService)({
                scheduledRunAccount: () => Effect.succeed(null),
                admitTurn: () => Effect.succeed(null),
              }),
              Layer.succeed(Scheduler.Scheduler, {
                register: () => Effect.void,
                open: Effect.void,
              }),
            ),
          ),
        ),
      );
      const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);
      const financeId = ScheduledTaskId.make("agent-goal:org:finance-admin");
      yield* service.upsert({
        ...task(null),
        id: financeId,
        modelSelection: localSelection,
      });

      // Enabled local endpoint with autoPilotAccounts.local.use = false dispatches cleanly.
      yield* service.runNow({ id: financeId });
      assert.deepEqual(yield* Ref.get(sent), ["local:qwen4-35b-a3b-think"]);

      // Paid override on local still blocks dispatch.
      yield* Ref.set(localPaid, true);
      const paidWait = (yield* service.runNow({ id: financeId })).task;
      assert.equal(paidWait.lastRunStatus, "waiting");

      // Disabled providerInstances.local still blocks dispatch.
      yield* Ref.set(localPaid, false);
      yield* Ref.set(localEnabled, false);
      const disabledWait = (yield* service.runNow({ id: financeId })).task;
      assert.equal(disabledWait.lastRunStatus, "waiting");
      assert.deepEqual(yield* Ref.get(sent), ["local:qwen4-35b-a3b-think"]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a job kind set on the task alone never opts a department wake into fallbacks", () =>
  Effect.gen(function* () {
    const h = yield* department();
    // org:untyped's goal carries no job kind; its task is tagged "build" by hand.
    const untyped = yield* h.add("agent-goal:org:untyped");
    // org:eng's goal is "build", but its task no longer runs as that kind.
    const retagged = yield* h.add(h.id, null);
    yield* h.service.runNow({ id: untyped });
    yield* h.service.runNow({ id: retagged });
    // Both take the regular scheduler path on the primary, never the eligible Gemini fallback.
    assert.deepEqual(yield* h.sent, [
      "codex:gpt-6.3-astra:undefined",
      "codex:gpt-6.3-astra:undefined",
    ]);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "automatic routing keeps an admitted primary first and orders only the fallbacks by room",
  () =>
    Effect.gen(function* () {
      const h = yield* department(false, "codex", {
        automatic: true,
        used: { codex: 90, cs: 90, "claude-2": 10 },
      });
      yield* Ref.set(h.held, new Set(["rm"]));
      yield* h.add(h.id);
      yield* h.service.runNow({ id: h.id });
      // The primary is over the rebalance line but admitted, so it still runs the wake.
      assert.deepEqual(yield* h.sent, ["codex:gpt-6.3-astra:undefined"]);

      const other = yield* department(false, "codex", {
        automatic: true,
        used: { codex: 90, cs: 90, "claude-2": 10 },
      });
      yield* Ref.set(other.held, new Set(["codex", "rm"]));
      yield* other.add(other.id);
      yield* other.service.runNow({ id: other.id });
      // With the primary refused, the roomier later fallback goes ahead of the scarce one.
      assert.deepEqual(yield* other.sent, ["claude-2:claude-sonnet-5-5:medium"]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a fixed-time department wake parked for capacity is not skipped as a missed run", () =>
  Effect.gen(function* () {
    const h = yield* department();
    const sql = yield* SqlClient.SqlClient;
    yield* Ref.set(h.held, new Set(["codex", "rm", "cs", "claude-2"]));
    yield* h.add(h.id);
    yield* h.due(h.id);
    yield* h.poll;
    const schedule = `{"type":"fixed_time","timeOfDay":"10:00"}`;
    yield* sql`UPDATE scheduled_tasks SET schedule_json=${schedule} WHERE task_id=${h.id}`;
    // The server was down well past the grace window after the 10:05 retry.
    yield* Ref.set(h.held, new Set());
    yield* TestClock.setTime(Date.parse(now) + 30 * 60_000);
    yield* h.poll;
    assert.deepEqual(yield* h.sent, ["codex:gpt-6.3-astra:undefined"]);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

// Finance and Admin waits minutes for its local model, not a week, and never leaves it (2026-12-21).
it.effect.each([
  { name: "its own weekly wake", bound: false, lateBy: 0 },
  { name: "its own weekly wake, polled late", bound: false, lateBy: 35 },
  { name: "a schedule in its conversation", bound: true, lateBy: 0 },
  {
    name: "a schedule in its conversation set to another model",
    bound: true,
    astray: true,
    lateBy: 0,
  },
])("a private lane retries the local model within minutes: $name", ({ bound, astray, lateBy }) =>
  Effect.gen(function* () {
    const local: ModelSelection = {
      instanceId: ProviderInstanceId.make("local"),
      model: "qwen4-35b-a3b-think",
    };
    // Every cloud account has room, so a cloud run would show.
    const h = yield* department(false, "codex", {
      books: local,
      boundTo: astray ? main : local,
    });
    const sql = yield* SqlClient.SqlClient;
    yield* Ref.set(h.held, new Set());
    yield* Ref.set(h.localUp, astray === true);
    const id = bound
      ? yield* h.add("books-review", null, ThreadId.make("opaque"), local)
      : yield* h.add("agent-goal:org:books", null, null, local);
    const weekly = `{"type":"fixed_time","timeOfDay":"10:00","weekdays":[4]}`;
    yield* sql`UPDATE scheduled_tasks SET schedule_json=${weekly},next_run_at=${now} WHERE task_id=${id}`;

    yield* h.poll;
    const waiting = yield* listed(h, id);
    assert.equal(waiting?.lastRunStatus, "waiting");
    assert.equal(waiting?.nextRunAt, "2026-11-12T10:05:00.000Z");
    assert.deepEqual(yield* h.sent, []);

    yield* Ref.set(h.localUp, true);
    yield* TestClock.setTime(Date.parse(now) + (5 + lateBy) * 60_000);
    yield* h.poll;
    // A conversation set to another model keeps waiting; the run never follows it there.
    assert.deepEqual(yield* h.sent, astray ? [] : ["local:qwen4-35b-a3b-think:undefined"]);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a switched-off private schedule run by hand waits without a next time", () =>
  Effect.gen(function* () {
    const local = { instanceId: ProviderInstanceId.make("local"), model: "qwen4-35b-a3b-think" };
    const h = yield* department(false, "codex", { books: local });
    yield* Ref.set(h.held, new Set());
    const id = yield* h.add("agent-goal:org:books", null, null, local);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE scheduled_tasks SET enabled=0,next_run_at=NULL WHERE task_id=${id}`;
    const { task: waiting } = yield* h.service.runNow({ id });
    assert.equal(waiting.lastRunStatus, "waiting");
    assert.equal(waiting.nextRunAt, null);
    assert.deepEqual(yield* h.sent, []);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a due usage wait with an unreadable agent store moves on to the reset", () =>
  Effect.gen(function* () {
    const h = yield* department(true);
    yield* h.add(h.id);
    yield* Ref.set(h.storeDown, true);
    yield* h.poll;
    const kept = yield* listed(h, h.id);
    assert.equal(kept?.enabled, true);
    assert.equal(kept?.lastRunStatus, "waiting");
    assert.equal(kept?.nextRunAt, "2026-11-12T12:00:00.000Z");
    assert.equal(kept?.execution?.nextEligibleAt, "2026-11-12T12:00:00.000Z");
    assert.deepEqual(yield* h.sent, []);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

/** A weekly reading for the auditor's stand-in, taken `ageMs` before the test clock's start. */
const standInUsage = (usedPercent: number, ageMs = 0) => ({
  checkedAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(now) - ageMs)),
  windows: [
    {
      kind: "weekly",
      id: "gemini-weekly",
      label: "Gemini weekly",
      usedPercent,
      resetsAt: "2026-11-15T10:00:00.000Z",
    },
  ],
});

it.effect(
  "system auditor uses ONLY its single declared stand-in on fresh wakes when codex is unavailable, and returns to codex when cleared",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(now));
      const astra: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.3-astra",
      };
      const standInId = ProviderInstanceId.make("antigravity_antigravity_alpha");
      const codex2Id = ProviderInstanceId.make("codex-2");
      const claudeId = ProviderInstanceId.make("claudeAgent");
      const sent = yield* Ref.make<Array<string>>([]);
      const held = yield* Ref.make<ReadonlySet<string>>(new Set());
      const codexState = yield* Ref.make<{
        readonly status: "ready" | "error";
        readonly authExpiry?: {
          readonly expiresAt: string;
          readonly kind: "refresh" | "session";
          readonly daysRemaining: number;
        };
      }>({ status: "ready" });
      const guideRef = yield* Ref.make<OrgModelGuide>({
        version: 1,
        accounts: {
          codex: { name: "Codex", effortOption: "reasoningEffort" },
          "codex-2": { name: "Codex 2", effortOption: "reasoningEffort" },
          claudeAgent: { name: "Claude 1", effortOption: "effort" },
          antigravity_antigravity_alpha: { name: "Neon Alpha", effortOption: "effort" },
        },
        models: {
          "gpt-6.3-astra": "Astra",
          "gemini-4-neon": "Neon",
          "claude-opus-5-5": "Opus",
        },
        wakeFallbacks: {
          build: [{ instanceId: "claudeAgent", model: "claude-opus-5-5", effort: "high" }],
        },
        auditorStandIn: {
          instanceId: "antigravity_antigravity_alpha",
          model: "gemini-4-neon",
          effort: "high",
        },
        jobs: {
          planning: { instanceId: "codex", model: "gpt-6.3-astra", why: "p" },
          build: {
            instanceId: "codex",
            model: "gpt-6.3-astra",
            fallback: { instanceId: "claudeAgent", model: "claude-opus-5-5", effort: "high" },
            why: "b",
          },
          review: { instanceId: "codex", model: "gpt-6.3-astra", why: "r" },
          copy: { instanceId: "claudeAgent", model: "claude-opus-5-5", why: "c" },
          research: { instanceId: "codex", model: "gpt-6.3-astra", why: "rs" },
          sweep: { instanceId: "codex", model: "gpt-6.3-astra", why: "s" },
        },
      });
      const poll = yield* Ref.make<Effect.Effect<void>>(Effect.void);

      const context = yield* Layer.build(
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(ServerSettingsService)({
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  routingMode: "automatic" as const,
                }),
              }),
              Layer.mock(AgentWorkspace.AgentWorkspace)({
                list: Effect.succeed([
                  {
                    profile: { id: "org:system-auditor", modelSelection: astra },
                    goals: [{ id: "org:system-auditor", status: "active", jobKind: "build" }],
                  },
                  {
                    profile: { id: "org:engineering", modelSelection: astra },
                    goals: [{ id: "org:engineering", status: "active", jobKind: "build" }],
                  },
                ] as never),
                threadAgent: () => Effect.succeed(null),
                attachWorker: () => Effect.succeed([]),
              }),
              Layer.succeed(ModelGuide.ModelGuide, {
                current: Ref.get(guideRef),
                set: (g) => (g ? Ref.set(guideRef, g) : Effect.void),
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.gen(function* () {
                  const cs = yield* Ref.get(codexState);
                  return [
                    {
                      ...makeBoundProvider("codex", "codex", ["gpt-6.3-astra"]),
                      status: cs.status,
                      auth: { status: "authenticated" as const },
                      ...(cs.authExpiry ? { authExpiry: cs.authExpiry } : {}),
                    },
                    {
                      ...makeBoundProvider(codex2Id, "codex", ["gpt-6.3-astra"]),
                      auth: { status: "authenticated" as const },
                    },
                    {
                      ...makeBoundProvider(claudeId, "claudeAgent", ["claude-opus-5-5"]),
                      auth: { status: "authenticated" as const },
                    },
                    {
                      ...makeBoundProvider(standInId, "antigravity", ["gemini-4-neon"]),
                      auth: { status: "authenticated" as const },
                      usageLimits: standInUsage(20),
                    },
                  ] as never;
                }),
              }),
              Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
                inspect: (provider) =>
                  Ref.get(held).pipe(
                    Effect.map((set) => ({
                      blocked: set.has(provider.instanceId),
                      resetAt: "2026-11-12T12:00:00.000Z",
                    })),
                  ),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(null),
                sendToThread: (req) =>
                  Ref.update(sent, (all) => [
                    ...all,
                    `${req.modelSelection?.instanceId}:${req.modelSelection?.model}:${req.modelSelection?.options?.[0]?.value}`,
                  ]).pipe(Effect.as({} as never)),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: () =>
                  Effect.succeed({ threadId: ThreadId.make("thread-auditor") } as never),
              }),
              Layer.mock(RoutingService.RoutingService)({
                scheduledRunAccount: () =>
                  Effect.succeed({
                    selection: { instanceId: claudeId, model: "claude-opus-5-5" },
                    reason: "generic routing should never be used for auditor",
                  }),
                admitTurn: (req) =>
                  Ref.get(held).pipe(
                    Effect.map((set) =>
                      set.has(req.instanceId)
                        ? {
                            title: "Held",
                            message: "Held",
                            failureClass: "usage_limit" as const,
                            code: "provider_quota_exhausted",
                            resetAt: "2026-11-12T12:00:00.000Z",
                          }
                        : null,
                    ),
                  ),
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
      const sql = yield* SqlClient.SqlClient;
      const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);
      const auditorId = ScheduledTaskId.make("agent-goal:org:system-auditor");
      yield* service.upsert({
        ...task(null),
        id: auditorId,
        jobKind: "build",
        modelSelection: astra,
      });
      const finishPreviousWake = () =>
        sql`UPDATE scheduled_tasks SET last_run_status = 'succeeded', execution_json = NULL WHERE task_id = ${auditorId}`;

      // 1. Primary codex available -> always uses codex (never stand-in, never wakeFallbacks).
      yield* service.runNow({ id: auditorId });
      assert.deepEqual(yield* Ref.get(sent), ["codex:gpt-6.3-astra:undefined"]);

      // 2. Primary codex on limit hold -> fresh wake uses ONLY declared stand-in.
      yield* finishPreviousWake();
      yield* Ref.set(held, new Set(["codex"]));
      yield* service.runNow({ id: auditorId });
      assert.deepEqual(yield* Ref.get(sent), [
        "codex:gpt-6.3-astra:undefined",
        "antigravity_antigravity_alpha:gemini-4-neon:high",
      ]);

      // 3. Primary codex refresh auth expired -> fresh wake uses declared stand-in.
      yield* finishPreviousWake();
      yield* Ref.set(held, new Set());
      yield* Ref.set(codexState, {
        status: "ready",
        authExpiry: {
          expiresAt: "2026-11-12T09:00:00.000Z",
          kind: "refresh",
          daysRemaining: 0,
        },
      });
      yield* service.runNow({ id: auditorId });
      assert.equal((yield* Ref.get(sent))[2], "antigravity_antigravity_alpha:gemini-4-neon:high");

      // 4. Primary codex not ready -> fresh wake uses declared stand-in.
      yield* finishPreviousWake();
      yield* Ref.set(codexState, { status: "error" });
      yield* service.runNow({ id: auditorId });
      assert.equal((yield* Ref.get(sent))[3], "antigravity_antigravity_alpha:gemini-4-neon:high");

      // 5. Both codex AND stand-in unavailable -> NEVER falls back to codex-2, claudeAgent, or wakeFallbacks.
      yield* finishPreviousWake();
      yield* Ref.set(held, new Set(["codex", "antigravity_antigravity_alpha"]));
      yield* service.runNow({ id: auditorId });
      assert.equal((yield* Ref.get(sent))[4], "codex:gpt-6.3-astra:undefined");

      // 6. Primary codex clears -> next fresh wake automatically returns to codex.
      yield* finishPreviousWake();
      yield* Ref.set(held, new Set());
      yield* Ref.set(codexState, { status: "ready" });
      yield* service.runNow({ id: auditorId });
      assert.equal((yield* Ref.get(sent))[5], "codex:gpt-6.3-astra:undefined");

      // 7. Parked auditor wake waiting on held codex releases onto stand-in when stand-in is ready.
      yield* Ref.set(held, new Set(["codex"]));
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'waiting', next_run_at = ${now}, execution_json = ${parkedOnLimit("codex")} WHERE task_id = ${auditorId}`;
      yield* Effect.flatten(Ref.get(poll));
      yield* Effect.flatten(Ref.get(poll));
      assert.equal((yield* Ref.get(sent))[6], "antigravity_antigravity_alpha:gemini-4-neon:high");

      // 8. When BOTH primary and stand-in are held, a parked auditor wake stays waiting (no third account).
      yield* Ref.set(held, new Set(["codex", "antigravity_antigravity_alpha"]));
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'waiting', next_run_at = ${now}, execution_json = ${parkedOnLimit("codex")} WHERE task_id = ${auditorId}`;
      yield* Effect.flatten(Ref.get(poll));
      const stillWaiting = (yield* service.list()).tasks.find((item) => item.id === auditorId);
      assert.equal(stillWaiting?.lastRunStatus, "waiting");
      assert.equal((yield* Ref.get(sent)).length, 7);

      // 9. When auditorStandIn is absent from org/models.json, behaviour is unchanged (stays on primary/waits, never uses wakeFallbacks).
      yield* Ref.update(guideRef, ({ auditorStandIn: _removed, ...rest }) => rest);
      yield* Ref.set(held, new Set(["codex"]));
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'waiting', next_run_at = ${now}, execution_json = ${parkedOnLimit("codex")} WHERE task_id = ${auditorId}`;
      yield* Effect.flatten(Ref.get(poll));
      const noStandIn = (yield* service.list()).tasks.find((item) => item.id === auditorId);
      assert.equal(noStandIn?.lastRunStatus, "waiting");
      assert.equal((yield* Ref.get(sent)).length, 7);

      // 10. A non-auditor schedule is completely unaffected by auditorStandIn (uses normal routing, not Neon Alpha).
      yield* Ref.update(guideRef, (current) => ({
        ...current,
        auditorStandIn: {
          instanceId: "antigravity_antigravity_alpha",
          model: "gemini-4-neon",
          effort: "high",
        },
      }));
      const regularId = ScheduledTaskId.make("agent-goal:org:engineering");
      yield* service.upsert({
        ...task(null),
        id: regularId,
        jobKind: "build",
        modelSelection: astra,
      });
      yield* Ref.set(held, new Set(["codex"]));
      yield* service.runNow({ id: regularId });
      assert.equal((yield* Ref.get(sent))[7], "claudeAgent:claude-opus-5-5:high");
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "org:system-auditor rejects its declared stand-in when past agentFloorPercent or unread (even if not locked out)",
  () =>
    Effect.gen(function* () {
      const now = "2026-11-12T08:00:00.000Z";
      yield* TestClock.setTime(Date.parse(now));
      const astra = {
        provider: "codex" as const,
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.3-astra",
      };
      const standInId = "antigravity_antigravity_alpha";
      const sent = yield* Ref.make<ReadonlyArray<string>>([]);
      const held = yield* Ref.make<ReadonlySet<string>>(new Set(["codex"]));
      const standInMeter = yield* Ref.make<{ usedPercent: number; ageMs?: number } | null>({
        usedPercent: 65,
      });
      const poll = yield* Ref.make<Effect.Effect<void>>(Effect.void);

      const guide: OrgModelGuide = {
        version: 1,
        accounts: {
          codex: { name: "Codex" },
          [standInId]: {
            name: "Neon Alpha",
            effortOption: "effort",
            agentFloorPercent: 40,
          },
        },
        models: {},
        auditorStandIn: {
          instanceId: standInId,
          model: "gemini-4-neon",
          effort: "high",
        },
        jobs: {
          planning: { instanceId: "codex", model: "gpt-6.3-astra", why: "p" },
          build: { instanceId: "codex", model: "gpt-6.3-astra", why: "b" },
          review: { instanceId: "codex", model: "gpt-6.3-astra", why: "r" },
          copy: { instanceId: "codex", model: "gpt-6.3-astra", why: "c" },
          research: { instanceId: "codex", model: "gpt-6.3-astra", why: "rs" },
          sweep: { instanceId: "codex", model: "gpt-6.3-astra", why: "s" },
        },
      };

      const context = yield* Layer.build(
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Layer.mock(ServerSettingsService)({
                getSettings: Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  routingMode: "automatic" as const,
                  autoPilotAccounts: {
                    [standInId]: { use: true },
                  },
                }),
              }),
              Layer.mock(AgentWorkspace.AgentWorkspace)({
                list: Effect.succeed([
                  {
                    profile: { id: "org:system-auditor", modelSelection: astra },
                    goals: [{ id: "org:system-auditor", status: "active", jobKind: "build" }],
                  },
                ] as never),
                threadAgent: () => Effect.succeed(null),
                attachWorker: () => Effect.succeed([]),
              }),
              Layer.succeed(ModelGuide.ModelGuide, {
                current: Effect.succeed(guide),
                set: () => Effect.void,
              }),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.gen(function* () {
                  const meter = yield* Ref.get(standInMeter);
                  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
                  const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(nowMs + ms));
                  return [
                    {
                      ...makeBoundProvider("codex", "codex", ["gpt-6.3-astra"]),
                      auth: { status: "authenticated" as const },
                    },
                    {
                      ...makeBoundProvider(standInId, "antigravity", ["gemini-4-neon"]),
                      auth: { status: "authenticated" as const },
                      ...(meter === null
                        ? {}
                        : {
                            usageLimits: {
                              checkedAt: at(-(meter.ageMs ?? 0)),
                              windows: [
                                {
                                  kind: "weekly" as const,
                                  id: "gemini-weekly",
                                  label: "Gemini weekly",
                                  usedPercent: meter.usedPercent,
                                  resetsAt: at(3 * 86_400_000),
                                },
                              ],
                            },
                          }),
                    },
                  ] as never;
                }),
              }),
              Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
                inspect: (provider) =>
                  Ref.get(held).pipe(
                    Effect.map((set) => ({
                      blocked: set.has(provider.instanceId),
                      resetAt: "2026-11-12T12:00:00.000Z",
                    })),
                  ),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(null),
                sendToThread: (req) =>
                  Ref.update(sent, (all) => [
                    ...all,
                    `${req.modelSelection?.instanceId}:${req.modelSelection?.model}:${req.modelSelection?.options?.[0]?.value}`,
                  ]).pipe(Effect.as({} as never)),
              }),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: () =>
                  Effect.succeed({ threadId: ThreadId.make("thread-auditor-floor") } as never),
              }),
              Layer.mock(RoutingService.RoutingService)({
                scheduledRunAccount: () => Effect.succeed(null),
                admitTurn: (req) =>
                  Ref.get(held).pipe(
                    Effect.map((set) =>
                      set.has(req.instanceId)
                        ? {
                            title: "Held",
                            message: "Held",
                            failureClass: "usage_limit" as const,
                            code: "provider_quota_exhausted",
                            resetAt: "2026-11-12T12:00:00.000Z",
                          }
                        : null,
                    ),
                  ),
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
      const sql = yield* SqlClient.SqlClient;
      const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);

      const auditorId = ScheduledTaskId.make("agent-goal:org:system-auditor");
      yield* service.upsert({
        ...task(null),
        id: auditorId,
        jobKind: "build",
        modelSelection: astra,
      });

      // 1. Stand-in is at 65% used (35% left < 40% floor) and NOT locked out -> rejected on parked wake.
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'waiting', next_run_at = ${now}, execution_json = ${parkedOnLimit("codex")} WHERE task_id = ${auditorId}`;
      yield* Effect.flatten(Ref.get(poll));
      assert.equal(
        (yield* service.list()).tasks.find((item) => item.id === auditorId)?.lastRunStatus,
        "waiting",
      );
      assert.equal((yield* Ref.get(sent)).length, 0);

      // 2. Stand-in floor reading is stale ("unread") and NOT locked out -> also rejected.
      yield* Ref.set(standInMeter, { usedPercent: 10, ageMs: 6 * 60_000 });
      yield* TestClock.adjust("5 minutes");
      yield* Effect.flatten(Ref.get(poll));
      assert.equal(
        (yield* service.list()).tasks.find((item) => item.id === auditorId)?.lastRunStatus,
        "waiting",
      );
      assert.equal((yield* Ref.get(sent)).length, 0);

      // 3. Stand-in has a fresh reading above its floor (55% used -> 45% left > 40% floor) -> accepted!
      yield* Ref.set(standInMeter, { usedPercent: 55 });
      yield* TestClock.adjust("5 minutes");
      yield* Effect.flatten(Ref.get(poll));
      yield* Effect.flatten(Ref.get(poll));
      assert.deepEqual(yield* Ref.get(sent), ["antigravity_antigravity_alpha:gemini-4-neon:high"]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

// Accounts picked by weekly pace, with a share of Claude 2 kept for people (2026-12-21).
const CS = "cs:gemini-4-neon:high";
// The guide lists no effort option for this account.
const RM = "rm:gemini-4-neon:undefined";
const CLAUDE_2 = "claude-2:claude-sonnet-5-5:medium";
const onClaude2: ModelSelection = {
  instanceId: ProviderInstanceId.make("claude-2"),
  model: "claude-sonnet-5-5",
};
type Department = Effect.Success<ReturnType<typeof department>>;

/** Runs the engineer's own wake once and returns what was sent. */
const wakeOnce = (opts: Parameters<typeof department>[2], held: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const h = yield* department(false, "codex", opts);
    yield* Ref.set(h.held, new Set(held));
    yield* h.add(h.id);
    const { task: ran } = yield* h.service.runNow({ id: h.id });
    return { sent: yield* h.sent, status: ran.lastRunStatus, runCount: ran.runCount };
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory));

const assertWaited = (run: Effect.Success<ReturnType<typeof wakeOnce>>) =>
  assert.deepEqual(run, { sent: [], status: "waiting", runCount: 0 });

it.effect.each(["planning", "build", "copy", "research"] as const)(
  "Codex used up: a %s wake skips Claude 2 at its floor and takes the next",
  (kind) =>
    Effect.gen(function* () {
      const opts = {
        kind,
        floor: 40,
        used: { "claude-2": 69 },
        order: ["claude-2", "rm", "cs"] as const,
      };
      assert.deepEqual((yield* wakeOnce(opts, ["codex"])).sent, [RM]);
      assert.deepEqual((yield* wakeOnce(opts, ["codex", "rm"])).sent, [CS]);
      assertWaited(yield* wakeOnce(opts, ["codex", "rm", "cs"]));
    }),
);

it.effect("Claude 2 takes a wake with 41% of its week left, and none at 40% or 39%", () =>
  Effect.gen(function* () {
    const run = (used: number, floor?: number) =>
      wakeOnce(
        {
          used: { "claude-2": used },
          order: ["claude-2", "cs"],
          ...(floor === undefined ? {} : { floor }),
        },
        ["codex"],
      );
    assert.deepEqual((yield* run(59, 40)).sent, [CLAUDE_2]);
    assert.deepEqual((yield* run(60, 40)).sent, [CS]);
    assert.deepEqual((yield* run(61, 40)).sent, [CS]);
    // A guide without the field keeps today's behaviour.
    assert.deepEqual((yield* run(61)).sent, [CLAUDE_2]);
  }),
);

it.effect("without a fresh reading, an account with a floor only stands in for the others", () =>
  Effect.gen(function* () {
    const stale = { used: { "claude-2": 10 }, ageMs: { "claude-2": 5 * 60_000 + 1 } };
    for (const reading of [{}, stale]) {
      const opts = { floor: 40, order: ["claude-2", "cs"] as const, ...reading };
      assert.deepEqual((yield* wakeOnce(opts, ["codex"])).sent, [CS]);
      assert.deepEqual((yield* wakeOnce(opts, ["codex", "cs"])).sent, [CLAUDE_2]);
      const leading = { ...opts, lead: "claude-2" as const, order: ["cs"] as const };
      assert.deepEqual((yield* wakeOnce(leading, [])).sent, [CS]);
      assert.deepEqual((yield* wakeOnce(leading, ["cs"])).sent, [CLAUDE_2]);
    }
  }),
);

it.effect("prefers the account furthest ahead of its week, and holds still inside the margin", () =>
  Effect.gen(function* () {
    // Half the week is gone, so 50% used is exactly on pace.
    const run = (rm: number, cs: number, lead?: "rm") =>
      wakeOnce(
        {
          used: { rm, cs },
          daysLeft: { rm: 3.5, cs: 3.5 },
          order: lead ? ["cs"] : ["rm", "cs"],
          ...(lead ? { lead } : {}),
        },
        ["codex"],
      ).pipe(Effect.map(({ sent }) => sent[0]));
    assert.equal(yield* run(60, 20), CS);
    assert.equal(yield* run(20, 60), RM);
    // Two accounts trading places inside the margin never change the choice.
    assert.equal(yield* run(40, 30), RM);
    assert.equal(yield* run(30, 40), RM);
    // The guide's first choice also stands for quality: it leads until it is over its own pace.
    assert.equal(yield* run(49, 5, "rm"), RM);
    assert.equal(yield* run(60, 5, "rm"), CS);
  }),
);

it.effect("Finance, bound threads and pinned schedules never meet the floor", () =>
  Effect.gen(function* () {
    const opts = { floor: 40, used: { "claude-2": 90 }, order: ["claude-2", "cs"] as const };
    const once = (
      extra: Parameters<typeof department>[2],
      add: (h: Department) => ReturnType<Department["add"]>,
    ) =>
      Effect.gen(function* () {
        const h = yield* department(false, "codex", { ...opts, ...extra });
        yield* Ref.set(h.held, new Set());
        const id = yield* add(h);
        const { task: ran } = yield* h.service.runNow({ id });
        return { sent: yield* h.sent, status: ran.lastRunStatus };
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory));

    // Finance and Admin keeps waiting for its local model, whatever other accounts have left.
    assert.deepEqual(yield* once({}, (h) => h.add("agent-goal:org:books")), {
      sent: [],
      status: "waiting",
    });
    const bound = yield* once({ boundTo: onClaude2 }, (h) =>
      h.add("bound-schedule", null, ThreadId.make("bound"), onClaude2),
    );
    assert.deepEqual(bound.sent, ["claude-2:claude-sonnet-5-5:undefined"]);
    const pinned = yield* once({}, (h) => h.add("pinned", null, null, onClaude2));
    assert.deepEqual(pinned.sent, ["ordinary:claude-2"]);
  }),
);

it.effect("a schedule pinned to an account at its floor keeps its fallback model there", () =>
  Effect.gen(function* () {
    const haiku = { ...onClaude2, model: "claude-haiku-5-5" };
    const h = yield* department(false, "codex", {
      floor: 40,
      used: { "claude-2": 69 },
      lead: "claude-2",
      fallbacks: [haiku],
    });
    yield* Ref.set(h.held, new Set(["claude-2:claude-sonnet-5-5"]));
    const id = yield* h.add("pinned", null, null, onClaude2);
    yield* h.service.runNow({ id });
    assert.deepEqual(yield* h.launched, ["claude-2:claude-haiku-5-5"]);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

const neonCs: ModelSelection = {
  instanceId: ProviderInstanceId.make("cs"),
  model: "gemini-4-neon",
};
const haiku2: ModelSelection = { ...onClaude2, model: "claude-haiku-5-5" };

/** Runs one schedule or wake by hand; a seat of the agent's own means no job kind. */
const runOne = (
  key: string,
  opts: Parameters<typeof department>[2],
  held: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const h = yield* department(false, "codex", { floor: 40, ...opts });
    yield* Ref.set(h.held, new Set(held));
    const id = yield* h.add(key, opts?.seat ? null : "build");
    const { task: ran } = yield* h.service.runNow({ id });
    return {
      sent: yield* h.sent,
      status: ran.lastRunStatus,
      runCount: ran.runCount,
      reason: ran.execution?.reason ?? null,
    };
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory));

it.effect.each([
  { name: "at its floor", used: { "claude-2": 60 } },
  { name: "with no fresh reading", used: {} },
])("an ordinary schedule on an account $name takes a listed stand-in or runs there", ({ used }) =>
  Effect.gen(function* () {
    const listedCs = { lead: "claude-2", used, fallbacks: [neonCs] } as const;
    assert.deepEqual((yield* runOne("typed-schedule", listedCs)).sent, ["ordinary:cs"]);
    // Nothing listed is admitted, or nothing is listed: it runs where it always did.
    const refused = yield* runOne("typed-schedule", listedCs, ["cs"]);
    assert.deepEqual(refused.sent, ["ordinary:claude-2"]);
    assert.notEqual(refused.status, "waiting");
    const alone = yield* runOne("typed-schedule", { lead: "claude-2", used });
    assert.deepEqual(alone.sent, ["ordinary:claude-2"]);
    // An agent's goal outside the organisation file is not a department either.
    const custom = yield* runOne("agent-goal:goal:custom", { lead: "claude-2", used });
    assert.deepEqual(custom.sent, [CLAUDE_2]);
    // A model chosen by name on the schedule never moves.
    const pinned = yield* Effect.gen(function* () {
      const h = yield* department(false, "codex", { floor: 40, ...listedCs });
      yield* Ref.set(h.held, new Set());
      const id = yield* h.add("pinned", null, null, onClaude2);
      yield* h.service.runNow({ id });
      return yield* h.sent;
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory));
    assert.deepEqual(pinned, ["ordinary:claude-2"]);
  }),
);

it.effect("above the floor an ordinary schedule stays on the guide's account", () =>
  Effect.gen(function* () {
    const opts = { lead: "claude-2", used: { "claude-2": 59 }, fallbacks: [neonCs] } as const;
    assert.deepEqual((yield* runOne("typed-schedule", opts)).sent, ["ordinary:claude-2"]);
  }),
);

it.effect("the floor never sends an ordinary schedule to an account the guide does not list", () =>
  Effect.gen(function* () {
    // CS shares RM's provider and model and is opted in, but this job does not list it.
    const opts = { lead: "rm", floorOn: "rm", used: { rm: 60 }, fallbacks: [onClaude2] } as const;
    assert.deepEqual((yield* runOne("typed-schedule", opts)).sent, ["ordinary:claude-2"]);
    assert.deepEqual((yield* runOne("typed-schedule", opts, ["claude-2"])).sent, ["ordinary:rm"]);
  }),
);

it.effect("a department on its own seat at the floor waits when nothing else is listed", () =>
  Effect.gen(function* () {
    const { reason, ...ran } = yield* runOne("agent-goal:org:untyped", {
      seat: onClaude2,
      used: { "claude-2": 60 },
    });
    assertWaited(ran);
    assert.equal(reason, "Waiting for a verified department subscription with available capacity.");
  }),
);

it.effect("a wake waiting only for a usage reading says so, and keeps its slot", () =>
  Effect.gen(function* () {
    const waiting = "Waiting for a usage reading from Claude 2.";
    const seat = yield* runOne("agent-goal:org:untyped", { seat: onClaude2 });
    assert.deepEqual([seat.status, seat.reason, seat.sent], ["waiting", waiting, []]);

    const h = yield* department(false, "codex", {
      floor: 40,
      lead: "claude-2",
      order: ["claude-2"],
    });
    yield* Ref.set(h.held, new Set());
    yield* h.add(h.id);
    yield* h.due(h.id);
    yield* h.poll;
    const parked = yield* listed(h, h.id);
    assert.equal(parked?.lastRunStatus, "waiting");
    assert.equal(parked?.execution?.reason, waiting);
    assert.equal(parked?.nextRunAt, "2026-11-12T10:05:00.000Z");
    // Polled long after its retry: a fixed-time wake still waits, not skipped as missed.
    const sql = yield* SqlClient.SqlClient;
    const daily = `{"type":"fixed_time","timeOfDay":"10:00"}`;
    yield* sql`UPDATE scheduled_tasks SET schedule_json=${daily} WHERE task_id=${h.id}`;
    yield* TestClock.setTime(Date.parse(now) + 60 * 60_000);
    yield* h.poll;
    assert.equal((yield* listed(h, h.id))?.lastRunStatus, "waiting");
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("a floor on an account that cannot report usage never holds work back", () =>
  Effect.gen(function* () {
    const opts = { floorOn: "codex", noUsage: "codex" } as const;
    const astra = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.3-astra" };
    const seat = yield* runOne("agent-goal:org:untyped", { ...opts, seat: astra });
    assert.deepEqual(seat.sent, ["codex:gpt-6.3-astra:undefined"]);
    // It keeps its place as the first choice, too.
    const wake = yield* wakeOnce({ ...opts, floor: 40, order: ["cs"] }, []);
    assert.deepEqual(wake.sent, ["codex:gpt-6.3-astra:undefined"]);
  }),
);

it.effect("an unread account keeps its own fallback model when its first model is held", () =>
  Effect.gen(function* () {
    const run = (fallbacks: ReadonlyArray<ModelSelection>, held: ReadonlyArray<string>) =>
      runOne("agent-goal:org:untyped", { seat: onClaude2, lead: "claude-2", fallbacks }, held).pipe(
        Effect.map(({ sent }) => sent[0]?.split(":").slice(0, 2).join(":")),
      );
    const sonnetHeld = "claude-2:claude-sonnet-5-5";
    assert.equal(yield* run([haiku2], [sonnetHeld]), "claude-2:claude-haiku-5-5");
    // Accounts with a reading still go first, then its first model, then the fallback model.
    assert.equal(yield* run([neonCs, haiku2], [sonnetHeld]), "cs:gemini-4-neon");
    assert.equal(yield* run([neonCs, haiku2], ["cs"]), "claude-2:claude-sonnet-5-5");
    assert.equal(yield* run([neonCs, haiku2], ["cs", sonnetHeld]), "claude-2:claude-haiku-5-5");
  }),
);

it.effect("a capacity wait is written and logged once, and still checks every five minutes", () => {
  const lines: unknown[] = [];
  const logger = Logger.make(({ message }) => void lines.push(message));
  const logged = () =>
    lines.filter((line) => Array.isArray(line) && line[0] === "scheduled-task.run.account").length;
  return Effect.gen(function* () {
    const h = yield* department();
    const minute = (n: number) => TestClock.setTime(Date.parse(now) + n * 60_000);
    yield* Ref.set(h.held, new Set(["codex", "rm", "cs", "claude-2"]));
    yield* h.add(h.id);
    yield* h.due(h.id);
    yield* h.poll;
    const first = yield* listed(h, h.id);
    assert.equal(first?.lastRunStatus, "waiting");
    assert.equal(logged(), 1);

    yield* minute(5);
    yield* h.poll;
    assert.deepEqual(yield* listed(h, h.id), first);
    assert.equal(logged(), 1);

    // Room again a minute later: the next check is still five minutes after the last one.
    yield* Ref.set(h.held, new Set());
    yield* minute(6);
    yield* h.poll;
    assert.deepEqual(yield* h.sent, []);
    yield* minute(10);
    yield* h.poll;
    assert.deepEqual(yield* h.sent, ["codex:gpt-6.3-astra:undefined"]);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(SqlitePersistenceMemory, Logger.layer([logger]))),
  );
});

it.effect("a capacity wait is written again when its reason changes", () =>
  Effect.gen(function* () {
    const h = yield* department(false, "codex", {
      floor: 40,
      used: { "claude-2": 60 },
      seat: onClaude2,
    });
    yield* Ref.set(h.held, new Set());
    const id = yield* h.add("agent-goal:org:untyped", null);
    yield* h.due(id);
    yield* h.poll;
    assert.match((yield* listed(h, id))?.execution?.reason ?? "", /available capacity/);
    // The reading is now over five minutes old.
    yield* TestClock.setTime(Date.parse(now) + 6 * 60_000);
    yield* h.poll;
    const later = yield* listed(h, id);
    assert.equal(later?.execution?.reason, "Waiting for a usage reading from Claude 2.");
    assert.equal(later?.nextRunAt, "2026-11-12T10:11:00.000Z");
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("Run Now on a schedule that has to wait keeps its next regular time", () =>
  Effect.gen(function* () {
    const h = yield* department();
    yield* Ref.set(h.held, new Set(["codex", "rm", "cs", "claude-2"]));
    for (const key of [h.id, "agent-goal:org:books"]) {
      const id = yield* h.add(key);
      const before = yield* listed(h, id);
      assert.notEqual(before?.nextRunAt ?? null, null);
      const { task: waiting } = yield* h.service.runNow({ id });
      assert.equal(waiting.lastRunStatus, "waiting");
      assert.equal(waiting.nextRunAt, before?.nextRunAt);
    }
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect("logs the account chosen and why each earlier one was not", () => {
  const lines: unknown[] = [];
  const logger = Logger.make(({ message }) => void lines.push(message));
  return Effect.gen(function* () {
    yield* wakeOnce({ floor: 40, used: { "claude-2": 69 }, order: ["claude-2", "cs"] }, ["codex"]);
    const [entry] = lines.filter(
      (line) => Array.isArray(line) && line[0] === "scheduled-task.run.account",
    ) as Array<[string, Record<string, unknown>]>;
    assert.deepEqual(entry?.[1], {
      taskId: "agent-goal:org:eng",
      jobKind: "build",
      from: "codex",
      to: "cs",
      reason:
        "Chose CS (no weekly pace reading). Passed over: ChatGPT (held); Claude 2 (31% of its week left, and agents stop at 40%).",
    });
  }).pipe(Effect.provide(Logger.layer([logger])));
});

// Fable Check fixes for PR #618: items 1, 2, 5, 6 (scheduler stamp), and merge trap.
const makeAuditorHarness = (opts?: {
  readonly codexStatus?: "ready" | "warning" | "error";
  readonly codexAuthStatus?: "authenticated" | "unauthenticated" | "unknown";
  readonly codexModels?: ReadonlyArray<string>;
  readonly codexAdmitRefusal?:
    | {
        readonly title: string;
        readonly message: string;
        readonly failureClass: "usage_limit" | "provider_error" | "validation_error";
        readonly code: string;
        readonly resetAt?: string;
      }
    | "throw"
    | null;
  readonly standInDriver?: string;
  readonly standInAuthType?: string;
  readonly standInUsageLimits?: unknown;
  readonly autoPilotAccounts?: Record<
    string,
    { readonly use?: boolean; readonly billing?: "subscription" | "paid" | "free" }
  >;
  readonly providerInstances?: Record<
    string,
    {
      readonly driver: string;
      readonly enabled?: boolean;
      readonly environment?: ReadonlyArray<{
        readonly name: string;
        readonly value: string;
        readonly sensitive?: boolean;
      }>;
    }
  >;
  readonly held?: ReadonlyArray<string>;
}) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(now));
    const astra: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.3-astra",
    };
    const standInId = ProviderInstanceId.make("antigravity_antigravity_alpha");
    const sent = yield* Ref.make<Array<string>>([]);
    const held = yield* Ref.make<ReadonlySet<string>>(new Set(opts?.held ?? []));
    const guide: OrgModelGuide = {
      version: 1,
      accounts: {
        codex: { name: "Codex", effortOption: "reasoningEffort" },
        antigravity_antigravity_alpha: { name: "Neon Alpha", effortOption: "effort" },
      },
      models: {
        "gpt-6.3-astra": "Astra",
        "gemini-4-neon": "Neon",
      },
      auditorStandIn: {
        instanceId: "antigravity_antigravity_alpha",
        model: "gemini-4-neon",
        effort: "high",
      },
      jobs: {
        planning: { instanceId: "codex", model: "gpt-6.3-astra", why: "p" },
        build: { instanceId: "codex", model: "gpt-6.3-astra", why: "b" },
        review: { instanceId: "codex", model: "gpt-6.3-astra", why: "r" },
        copy: { instanceId: "codex", model: "gpt-6.3-astra", why: "c" },
        research: { instanceId: "codex", model: "gpt-6.3-astra", why: "rs" },
        sweep: { instanceId: "codex", model: "gpt-6.3-astra", why: "s" },
      },
    };
    const poll = yield* Ref.make<Effect.Effect<void>>(Effect.void);

    const context = yield* Layer.build(
      ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.mock(ServerSettingsService)({
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                routingMode: "automatic" as const,
                autoPilotAccounts: opts?.autoPilotAccounts ?? {},
                providerInstances: (opts?.providerInstances ?? {}) as never,
              }),
            }),
            Layer.mock(AgentWorkspace.AgentWorkspace)({
              list: Effect.succeed([
                {
                  profile: { id: "org:system-auditor", modelSelection: astra },
                  goals: [
                    { id: "org:system-auditor", status: "active", jobKind: "build" },
                    { id: "org:system-auditor-extra", status: "active", jobKind: "build" },
                  ],
                },
              ] as never),
              threadAgent: () => Effect.succeed(null),
              attachWorker: () => Effect.succeed([]),
            }),
            Layer.succeed(ModelGuide.ModelGuide, {
              current: Effect.succeed(guide),
              set: () => Effect.void,
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                {
                  ...makeBoundProvider("codex", "codex", opts?.codexModels ?? ["gpt-6.3-astra"], {
                    status: opts?.codexStatus ?? "ready",
                  }),
                  auth: { status: opts?.codexAuthStatus ?? ("authenticated" as const) },
                },
                {
                  ...makeBoundProvider(standInId, opts?.standInDriver ?? "antigravity", [
                    "gemini-4-neon",
                  ]),
                  auth: {
                    status: "authenticated" as const,
                    ...(opts?.standInAuthType ? { type: opts.standInAuthType } : {}),
                  },
                  usageLimits:
                    opts?.standInUsageLimits === undefined
                      ? standInUsage(20)
                      : opts.standInUsageLimits,
                },
              ] as never),
            }),
            Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
              inspect: (provider) =>
                Ref.get(held).pipe(
                  Effect.map((set) => ({
                    blocked: set.has(provider.instanceId),
                    resetAt: "2026-11-12T12:00:00.000Z",
                  })),
                ),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: () => Effect.succeed(null),
              sendToThread: (req) =>
                Ref.update(sent, (all) => [
                  ...all,
                  `${req.modelSelection?.instanceId}:${req.modelSelection?.model}:${req.modelSelection?.options?.[0]?.value}`,
                ]).pipe(Effect.as({} as never)),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: () =>
                Effect.succeed({ threadId: ThreadId.make("thread-auditor-check") } as never),
            }),
            Layer.mock(RoutingService.RoutingService)({
              scheduledRunAccount: () => Effect.succeed(null),
              admitTurn: (req) => {
                if (req.instanceId === "codex" && opts?.codexAdmitRefusal !== undefined) {
                  if (opts.codexAdmitRefusal === "throw") {
                    return Effect.fail(new Error("internal admitTurn failure") as never);
                  }
                  return Effect.succeed(opts.codexAdmitRefusal as never);
                }
                return Ref.get(held).pipe(
                  Effect.map((set) =>
                    set.has(req.instanceId)
                      ? {
                          title: "Held",
                          message: "Held",
                          failureClass: "usage_limit" as const,
                          code: "provider_quota_exhausted",
                          resetAt: "2026-11-12T12:00:00.000Z",
                        }
                      : null,
                  ),
                );
              },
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
    const sql = yield* SqlClient.SqlClient;
    const service = Context.get(context, ScheduledTaskService.ScheduledTaskService);
    const auditorId = ScheduledTaskId.make("agent-goal:org:system-auditor");
    yield* service.upsert({
      ...task(null),
      id: auditorId,
      jobKind: "build",
      modelSelection: astra,
    });
    return { service, sql, sent, held, poll, auditorId, astra };
  });

it.effect(
  "auditor keeps codex on warning status, missing model list entry, or internal admitTurn error (positive evidence only)",
  () =>
    Effect.gen(function* () {
      // 1. Codex status === "warning" (e.g. unchecked after restart) -> MUST keep codex.
      const onWarning = yield* Effect.gen(function* () {
        const h = yield* makeAuditorHarness({ codexStatus: "warning" });
        yield* h.service.runNow({ id: h.auditorId });
        return yield* Ref.get(h.sent);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory));
      assert.deepEqual(onWarning, ["codex:gpt-6.3-astra:undefined"]);

      // 2. Codex model missing from provider.models -> MUST keep codex.
      const missingModel = yield* Effect.gen(function* () {
        const h = yield* makeAuditorHarness({ codexModels: [] });
        yield* h.service.runNow({ id: h.auditorId });
        return yield* Ref.get(h.sent);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory));
      assert.deepEqual(missingModel, ["codex:gpt-6.3-astra:undefined"]);

      // 3. Internal admitTurn error (thrown or non-quota refusal) -> MUST keep codex.
      const admitThrown = yield* Effect.gen(function* () {
        const h = yield* makeAuditorHarness({ codexAdmitRefusal: "throw" });
        yield* h.service.runNow({ id: h.auditorId });
        return yield* Ref.get(h.sent);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory));
      assert.deepEqual(admitThrown, ["codex:gpt-6.3-astra:undefined"]);

      const admitNonQuota = yield* Effect.gen(function* () {
        const h = yield* makeAuditorHarness({
          codexAdmitRefusal: {
            title: "Internal",
            message: "Internal error",
            failureClass: "provider_error",
            code: "internal_error",
          },
        });
        yield* h.service.runNow({ id: h.auditorId });
        return yield* Ref.get(h.sent);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory));
      assert.deepEqual(admitNonQuota, ["codex:gpt-6.3-astra:undefined"]);

      // 4. Positive evidence: unauthenticated codex -> uses declared stand-in.
      const unauth = yield* Effect.gen(function* () {
        const h = yield* makeAuditorHarness({ codexAuthStatus: "unauthenticated" });
        yield* h.service.runNow({ id: h.auditorId });
        return yield* Ref.get(h.sent);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory));
      assert.deepEqual(unauth, ["antigravity_antigravity_alpha:gemini-4-neon:high"]);
    }),
);

it.effect(
  "auditor stand-in requires verified subscription billing; rejects paid, free, local-endpoint, and unknown billing",
  () =>
    Effect.gen(function* () {
      const runWith = (opts: Parameters<typeof makeAuditorHarness>[0]) =>
        Effect.gen(function* () {
          const h = yield* makeAuditorHarness({ held: ["codex"], ...opts });
          yield* h.service.runNow({ id: h.auditorId });
          return yield* Ref.get(h.sent);
        }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory));

      // Paid setting -> rejected, stays on primary codex.
      assert.deepEqual(
        yield* runWith({
          autoPilotAccounts: { antigravity_antigravity_alpha: { billing: "paid", use: true } },
        }),
        ["codex:gpt-6.3-astra:undefined"],
      );

      // Free setting -> rejected, stays on primary codex.
      assert.deepEqual(
        yield* runWith({
          autoPilotAccounts: { antigravity_antigravity_alpha: { billing: "free", use: true } },
        }),
        ["codex:gpt-6.3-astra:undefined"],
      );

      // API key auth -> rejected, stays on primary codex.
      assert.deepEqual(yield* runWith({ standInAuthType: "apiKey" }), [
        "codex:gpt-6.3-astra:undefined",
      ]);

      // Claude custom local endpoint -> rejected, stays on primary codex.
      assert.deepEqual(
        yield* runWith({
          standInDriver: "claudeAgent",
          providerInstances: {
            antigravity_antigravity_alpha: {
              driver: "claudeAgent",
              enabled: true,
              environment: [{ name: "ANTHROPIC_BASE_URL", value: "http://127.0.0.1:11434" }],
            },
          },
        }),
        ["codex:gpt-6.3-astra:undefined"],
      );

      // Unknown / unsupported billing (not metered, not tracked elsewhere) -> rejected, stays on primary codex.
      assert.deepEqual(
        yield* runWith({
          standInUsageLimits: { unavailable: { reason: "unsupported" } },
        }),
        ["codex:gpt-6.3-astra:undefined"],
      );
    }),
);

it.effect("auditor stays on codex when the stand-in's usage reading is missing or stale", () =>
  Effect.gen(function* () {
    // The stand-in has no floor in this guide, so only the missing reading can refuse it.
    const runWith = (standInUsageLimits: unknown) =>
      Effect.gen(function* () {
        const h = yield* makeAuditorHarness({ held: ["codex"], standInUsageLimits });
        yield* h.service.runNow({ id: h.auditorId });
        return yield* Ref.get(h.sent);
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory));
    const onCodex = ["codex:gpt-6.3-astra:undefined"];
    const onStandIn = ["antigravity_antigravity_alpha:gemini-4-neon:high"];

    assert.deepEqual(yield* runWith(standInUsage(20)), onStandIn);
    assert.deepEqual(yield* runWith(null), onCodex);
    assert.deepEqual(yield* runWith(standInUsage(20, 60 * 60_000)), onCodex);
  }),
);

it.effect(
  "auditor stand-in applies ONLY to AUDITOR_TASK_ID, not other auditor-lane scheduled tasks",
  () =>
    Effect.gen(function* () {
      const h = yield* makeAuditorHarness({ held: ["codex"] });
      const otherAuditorTaskId = ScheduledTaskId.make("agent-goal:org:system-auditor-extra");
      yield* h.service.upsert({
        ...task(null),
        id: otherAuditorTaskId,
        jobKind: "build",
        modelSelection: h.astra,
      });
      yield* h.service.runNow({ id: otherAuditorTaskId });
      assert.deepEqual(yield* Ref.get(h.sent), ["codex:gpt-6.3-astra:undefined"]);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "scheduler stamps auditorStandIn into execution_json at claim time and clears it on primary wakes",
  () =>
    Effect.gen(function* () {
      const h = yield* makeAuditorHarness({ held: ["codex"] });
      yield* h.service.runNow({ id: h.auditorId });
      const standInRow = (yield* h.sql<{ execution_json: string | null }>`
      SELECT execution_json FROM scheduled_tasks WHERE task_id = ${h.auditorId}
    `)[0];
      const decodeExec = Schema.decodeEffect(Schema.fromJsonString(ScheduledTaskExecution));
      const standInExec = standInRow?.execution_json
        ? yield* decodeExec(standInRow.execution_json)
        : null;
      assert.deepEqual(standInExec?.auditorStandIn, {
        instanceId: "antigravity_antigravity_alpha",
        model: "gemini-4-neon",
      });

      // Next fresh wake when codex clears MUST clear auditorStandIn from execution_json.
      yield* h.sql`UPDATE scheduled_tasks SET last_run_status = 'succeeded' WHERE task_id = ${h.auditorId}`;
      yield* Ref.set(h.held, new Set());
      yield* h.service.runNow({ id: h.auditorId });
      const primaryRow = (yield* h.sql<{ execution_json: string | null }>`
      SELECT execution_json FROM scheduled_tasks WHERE task_id = ${h.auditorId}
    `)[0];
      const primaryExec = primaryRow?.execution_json
        ? yield* decodeExec(primaryRow.execution_json)
        : null;
      assert.isUndefined(primaryExec?.auditorStandIn);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "parked department wake stays waiting on polls when all department choices are unavailable",
  () =>
    Effect.gen(function* () {
      const h = yield* department();
      yield* Ref.set(h.held, new Set(["codex", "rm", "cs", "claude-2"]));
      yield* h.add(h.id);
      const sql = yield* SqlClient.SqlClient;
      const future = "2026-11-12T12:00:00.000Z";
      yield* sql`
      UPDATE scheduled_tasks
      SET last_run_status = 'waiting',
          next_run_at = ${future},
          execution_json = ${parkedOnLimit("codex")}
      WHERE task_id = ${h.id}
    `;
      yield* h.poll;
      yield* h.poll;
      const parked = yield* listed(h, h.id);
      assert.equal(parked?.lastRunStatus, "waiting");
      assert.deepEqual(yield* h.sent, []);
    }).pipe(Effect.scoped, Effect.provide(SqlitePersistenceMemory)),
);
