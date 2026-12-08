import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type OrgModelGuide,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as ModelGuide from "../director/ModelGuide.ts";
import * as ProviderQuotaStore from "../provider/ProviderQuotaStore.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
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

const harness = (move: ModelSelection | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const used = yield* Ref.make<ReadonlyArray<string>>([]);
    const asked = yield* Ref.make(0);
    const context = yield* Layer.build(
      ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Layer.mock(AgentWorkspace.AgentWorkspace)({ list: Effect.succeed([]) }),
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
                Ref.update(used, (all) => [
                  ...all,
                  `send:${request.modelSelection?.instanceId}`,
                ]).pipe(Effect.as({} as never)),
            }),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              launch: (request) =>
                Ref.update(used, (all) => [
                  ...all,
                  `launch:${request.modelSelection.instanceId}:${request.modelSelection.model}:${JSON.stringify(request.modelSelection.options)}`,
                ]).pipe(Effect.as({ threadId: ThreadId.make("thread-1") } as never)),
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
      asked: Ref.get(asked),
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
    assert.equal(yield* h.asked, 0);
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
  "passes the model guide fallback for normal schedules and enforces Claude-only for Finance and Admin",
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
      yield* service.runNow({ id: financeId });

      assert.deepEqual(yield* Ref.get(seenFallbacks), [codexFallback, undefined]);
      assert.deepEqual(yield* Ref.get(launched), [
        "codex:gpt-6.2-astra",
        "send:claudeAgent:claude-fable-5-2",
      ]);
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
              Layer.mock(AgentWorkspace.AgentWorkspace)({ list: Effect.succeed([]) }),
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
            Layer.mock(AgentWorkspace.AgentWorkspace)({ list: Effect.succeed([]) }),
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
                Layer.mock(AgentWorkspace.AgentWorkspace)({ list: Effect.succeed([]) }),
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
              Layer.mock(AgentWorkspace.AgentWorkspace)({ list: Effect.succeed([]) }),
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
              Layer.mock(AgentWorkspace.AgentWorkspace)({ list: Effect.succeed([]) }),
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
              Layer.mock(AgentWorkspace.AgentWorkspace)({ list: Effect.succeed([]) }),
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
