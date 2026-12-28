import { assert, it } from "@effect/vitest";
import {
  AgentWorkspaceError,
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  ProviderDriverKind,
  RunId,
  ThreadId,
  type OrchestrationV2ServerCommand,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as KeyValueStore from "effect/unstable/persistence/KeyValueStore";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as ProviderQuotaStore from "../provider/ProviderQuotaStore.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as RoutingService from "../routing/RoutingService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { makeSweep } from "./UsageLimitRecoveryWorker.ts";

it.effect("offers a thread waiting on its limit to Auto-Pilot again, once a minute", () =>
  Effect.gen(function* () {
    const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 4 }));
    const runId = RunId.make("run-1");
    // Already armed to resume at the reset: before, such a thread was never offered again.
    const thread = {
      id: ThreadId.make("thread-1"),
      status: "failed",
      lastErrorClass: "usage_limit",
      usageLimitResetAt: resetAt,
      latestRunId: runId,
      latestRunCompletedAt: null,
      updatedAt: yield* DateTime.now,
      archivedAt: null,
      pendingRuntimeRequest: null,
      limitRecovery: { runId, resetAt, autoResume: true },
      modelSelection: { instanceId: ProviderInstanceId.make("claude-2"), model: "claude-fable" },
    } as unknown as ProjectionStore.ProjectionLimitRecoveryCandidate;
    const asked = yield* Ref.make(0);
    const room = yield* Ref.make(false);
    const commands = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
    const target = { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus" };
    const sweep = yield* makeSweep.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: (options) =>
              Effect.succeed(options.failover === true ? [thread] : []),
            getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
            getRecoveryThreadIds: () => Effect.succeed([]),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: (command) =>
              Ref.update(commands, (all) => [...all, command]).pipe(
                Effect.as({ sequence: 1, storedEvents: [] }),
              ),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          }),
          Layer.mock(RoutingService.RoutingService)({
            failoverTarget: () =>
              Ref.update(asked, (count) => count + 1).pipe(
                Effect.andThen(Ref.get(room)),
                Effect.map((free) => (free ? { selection: target, reason: "moved" } : null)),
              ),
          }),
        ),
      ),
    );
    yield* sweep();
    yield* sweep();
    assert.equal(yield* Ref.get(asked), 1);
    assert.deepEqual(yield* Ref.get(commands), []);
    yield* Ref.set(room, true);
    yield* TestClock.adjust("59 seconds");
    yield* sweep();
    assert.equal(yield* Ref.get(asked), 1);
    yield* TestClock.adjust("1 second");
    yield* sweep();
    assert.equal(yield* Ref.get(asked), 2);
    assert.deepEqual(
      (yield* Ref.get(commands)).map((command) => command.type),
      ["provider.switch", "message.dispatch"],
    );
  }),
);

it.effect(
  "constrains Finance and unreadable owners to local even on stale router results and legacy resets",
  () =>
    Effect.gen(function* () {
      const commands = yield* Ref.make<string[]>([]);
      const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 4 }));
      const limited = (id: string) =>
        ({
          id: ThreadId.make(id),
          status: "failed",
          lastErrorClass: "usage_limit",
          usageLimitResetAt: resetAt,
          latestRunId: RunId.make(`run-${id}`),
          latestRunCompletedAt: null,
          updatedAt: DateTime.makeUnsafe(0),
          archivedAt: null,
          pendingRuntimeRequest: null,
          limitRecovery: { runId: RunId.make(`run-${id}`), resetAt, autoResume: true },
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus",
          },
        }) as unknown as ProjectionStore.ProjectionLimitRecoveryCandidate;
      const owners: Record<string, string> = {
        "finance-worker": "org:finance-admin",
        "writer-worker": "writer",
      };
      const asked = yield* Ref.make<Record<string, ReadonlyArray<string> | "any">>({});
      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: (options) =>
                Effect.succeed(
                  options.failover === true
                    ? [
                        limited("finance-worker"),
                        limited("agent:org:finance-admin"),
                        limited("writer-worker"),
                        limited("unread"),
                      ]
                    : [],
                ),
              getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Ref.update(commands, (all) => [...all, command.type]).pipe(
                  Effect.as({ sequence: 1, storedEvents: [] }),
                ),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
            }),
            Layer.mock(AgentWorkspace.AgentWorkspace)({
              threadAgent: (threadId) =>
                threadId === "unread"
                  ? Effect.fail(new AgentWorkspaceError({ reason: "storage" }))
                  : Effect.succeed(
                      owners[threadId] ? { agentId: owners[threadId], archived: false } : null,
                    ),
            }),
            Layer.mock(RoutingService.RoutingService)({
              failoverTarget: (input) =>
                Ref.update(asked, (all) => ({
                  ...all,
                  [input.threadId]: input.onlyInstanceIds ?? ("any" as const),
                })).pipe(
                  Effect.as(
                    input.threadId === "writer-worker"
                      ? null
                      : {
                          selection: {
                            instanceId: ProviderInstanceId.make("claude-2"),
                            model: "claude-opus",
                          },
                          reason: "Stale router.",
                        },
                  ),
                ),
            }),
          ),
        ),
      );
      yield* sweep();
      assert.deepEqual(yield* Ref.get(commands), []);
      yield* TestClock.adjust("5 hours");
      yield* sweep();
      // Only the unrelated writer may auto-resume on its cloud account.
      assert.deepEqual(yield* Ref.get(commands), ["message.dispatch"]);
      assert.deepEqual(yield* Ref.get(asked), {
        "finance-worker": ["local"],
        "agent:org:finance-admin": ["local"],
        "writer-worker": "any",
        // Ownership it cannot read stays on allowed private accounts: waiting is safe, moving to cloud is not.
        unread: ["local"],
      });
    }),
);

it.effect(
  "rechecks provider eligibility before releasing queued Director work and holds orphaned workers",
  () =>
    Effect.gen(function* () {
      const resumed = yield* Ref.make<string[]>([]);
      const local = ProviderInstanceId.make("local");
      const agy = ProviderInstanceId.make("agy");
      const ids = ["finance-local", "finance-cloud", "carbon", "orphan", "neon", "paid"].map((id) =>
        ThreadId.make("director-worker:item:" + id),
      );
      const modelFor = (id: string) =>
        id.endsWith("local")
          ? "qwen4"
          : id.endsWith("carbon")
            ? "gemini-4-carbon"
            : "gemini-4-neon";
      const provider = (instanceId: string, driver: string, type: string, models: string[]) => ({
        instanceId,
        driver,
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated", type },
        models: models.map((slug) => ({ slug })),
      });
      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Effect.succeed([]),
              getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
              getRecoveryThreadIds: () => Effect.succeed(ids),
            }),
            Layer.mock(AgentWorkspace.AgentWorkspace)({
              threadAgent: (id) =>
                Effect.succeed(
                  id.endsWith("orphan")
                    ? null
                    : {
                        agentId: id.includes("finance") ? "org:finance-admin" : "writer",
                        archived: false,
                      },
                ),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                provider(local, "claudeAgent", "apiKey", ["qwen4"]),
                provider(agy, "antigravity", "oauth-personal", [
                  "gemini-4-neon",
                  "gemini-4-carbon",
                ]),
                provider("paid", "antigravity", "gemini-api-key", ["gemini-4-neon"]),
              ] as never),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                providerInstances: {
                  [local]: {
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
              }),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (id) => {
                const instanceId = id.endsWith("local")
                  ? local
                  : id.endsWith("paid")
                    ? "paid"
                    : agy;
                return Effect.succeed({
                  thread: {
                    id,
                    archivedAt: null,
                    deletedAt: null,
                    providerInstanceId: instanceId,
                    modelSelection: { instanceId, model: modelFor(id) },
                    limitRecovery: null,
                  },
                  runs: [
                    {
                      id: "failed",
                      status: "failed",
                      ordinal: 1,
                      rootNodeId: "root",
                      completedAt: DateTime.makeUnsafe(0),
                    },
                    { id: "queued", status: "queued", ordinal: 2 },
                  ],
                  turnItems: [
                    {
                      id: "error",
                      runId: "failed",
                      nodeId: "root",
                      type: "error",
                      status: "failed",
                      ordinal: 1,
                      updatedAt: DateTime.makeUnsafe(0),
                      failure: {
                        class: "usage_limit",
                        message: "Limit",
                        code: null,
                        retryable: true,
                        resetAt: "1970-01-01T00:00:01Z",
                      },
                    },
                  ],
                  providerSessions: [],
                } as never);
              },
              dispatch: (command) =>
                Ref.update(resumed, (all) =>
                  command.type === "queue.resume" ? [...all, command.threadId] : all,
                ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
            }),
          ),
        ),
      );
      yield* TestClock.adjust("2 seconds");
      yield* sweep();
      assert.deepEqual(yield* Ref.get(resumed), [
        "director-worker:item:finance-local",
        "director-worker:item:neon",
      ]);
    }),
);

it.effect("offers a limited thread with Auto-Pilot off, and never with the move switched off", () =>
  Effect.gen(function* () {
    const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 4 }));
    const runId = RunId.make("run-1");
    const thread = {
      id: ThreadId.make("thread-1"),
      status: "failed",
      lastErrorClass: "usage_limit",
      usageLimitResetAt: resetAt,
      latestRunId: runId,
      latestRunCompletedAt: null,
      updatedAt: yield* DateTime.now,
      archivedAt: null,
      pendingRuntimeRequest: null,
      limitRecovery: null,
      modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "claude-fable" },
    } as unknown as ProjectionStore.ProjectionLimitRecoveryCandidate;
    const offeredWith = (settings: Partial<typeof DEFAULT_SERVER_SETTINGS>) =>
      Effect.gen(function* () {
        const asked = yield* Ref.make(0);
        const sweep = yield* makeSweep.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getLimitRecoveryCandidates: (options) =>
                  Effect.succeed(options.failover === true ? [thread] : []),
                getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
                getRecoveryThreadIds: () => Effect.succeed([]),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
              }),
              Layer.mock(ServerSettings.ServerSettingsService)({
                getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, ...settings }),
              }),
              Layer.mock(RoutingService.RoutingService)({
                failoverTarget: () => Ref.update(asked, (count) => count + 1).pipe(Effect.as(null)),
              }),
            ),
          ),
        );
        yield* sweep();
        return yield* Ref.get(asked);
      });
    assert.equal(yield* offeredWith({ routingMode: "manual" }), 1);
    assert.equal(yield* offeredWith({ routingMode: "manual", autoPilotFailover: false }), 0);
  }),
);

it.effect(
  "wakes a waiting thread early after ProviderQuotaStore.release even with failover off and stale 100% telemetry",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const resetAt = DateTime.formatIso(DateTime.add(now, { days: 6 }));
      const runId = RunId.make("run-reset-1");
      const instanceId = ProviderInstanceId.make("claude-2");
      const thread = {
        id: ThreadId.make("thread-reset-1"),
        status: "failed",
        lastErrorClass: "usage_limit",
        usageLimitResetAt: resetAt,
        latestRunId: runId,
        latestRunCompletedAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        pendingRuntimeRequest: null,
        limitRecovery: { runId, resetAt, autoResume: true },
        snoozedUntil: null,
        modelSelection: { instanceId, model: "claude-fable-5-2" },
      } as unknown as ProjectionStore.ProjectionLimitRecoveryCandidate;
      const staleExhaustedProvider = {
        instanceId,
        usageLimits: {
          checkedAt: DateTime.formatIso(now),
          windows: [{ id: "seven_day", label: "Weekly", usedPercent: 100, resetsAt: resetAt }],
        },
        models: [{ slug: "claude-fable-5-2", name: "Fable", isCustom: false }],
      } as unknown as ServerProvider;

      const commands = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const seenClearedIds = yield* Ref.make<ReadonlyArray<ReadonlyArray<string> | undefined>>([]);
      const quotaLayer = ProviderQuotaStore.layer.pipe(Layer.provide(KeyValueStore.layerMemory));

      yield* Effect.gen(function* () {
        const quota = yield* ProviderQuotaStore.ProviderQuotaStore;
        const sweep = yield* makeSweep;
        yield* quota.record(instanceId, resetAt, staleExhaustedProvider, "claude-fable-5-2");

        // Before release: still blocked, nothing resumes.
        yield* sweep();
        assert.deepEqual(yield* Ref.get(commands), []);

        // Owner redeems a reset credit (releases quota hold) while cached snapshot is still 100%.
        yield* TestClock.adjust("5 seconds");
        yield* quota.release(instanceId, staleExhaustedProvider);

        yield* sweep();
        assert.deepEqual(
          (yield* Ref.get(commands)).map((command) => command.type),
          ["message.dispatch"],
        );
        assert.deepEqual((yield* Ref.get(seenClearedIds)).at(-1), [instanceId]);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            quotaLayer,
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([staleExhaustedProvider]),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: (options) =>
                Ref.update(seenClearedIds, (all) => [...all, options.clearedInstanceIds]).pipe(
                  Effect.as(options.clearedInstanceIds?.includes(instanceId) ? [thread] : []),
                ),
              getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Ref.update(commands, (all) => [...all, command]).pipe(
                  Effect.as({ sequence: 1, storedEvents: [] }),
                ),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                autoPilotFailover: false,
                autoResumeLimitedThreads: true,
              }),
            }),
          ),
        ),
      );
    }),
);

it.effect(
  "excludes autoPilotAccounts.use=false and omitted local from automatic failover while still resuming Director threads on those accounts",
  () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<string> | "any" | null>(null);
      const resumed = yield* Ref.make<string[]>([]);
      const now = yield* DateTime.now;
      const futureReset = DateTime.formatIso(DateTime.add(now, { hours: 4 }));
      const claude2 = ProviderInstanceId.make("claude-2");
      const codex = ProviderInstanceId.make("codex");
      const local = ProviderInstanceId.make("local");
      const agy = ProviderInstanceId.make("agy");
      const provider = (
        instanceId: string,
        driver: string,
        type: string,
        models: string[],
        withMeter = true,
      ) => ({
        instanceId,
        driver,
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated", type },
        models: models.map((slug) => ({ slug })),
        ...(withMeter
          ? {
              usageLimits: {
                checkedAt: DateTime.formatIso(now),
                windows: [{ id: "five_hour", label: "5h", usedPercent: 10, resetsAt: null }],
              },
            }
          : {}),
      });
      const failoverCandidate = {
        id: ThreadId.make("director-planner:failover-check"),
        status: "failed",
        lastErrorClass: "usage_limit",
        usageLimitResetAt: futureReset,
        latestRunId: RunId.make("run-failover"),
        latestRunCompletedAt: null,
        updatedAt: now,
        archivedAt: null,
        pendingRuntimeRequest: null,
        limitRecovery: null,
        modelSelection: { instanceId: claude2, model: "claude-sonnet-5-5" },
      } as unknown as ProjectionStore.ProjectionLimitRecoveryCandidate;
      const queuedIds = [
        ThreadId.make("director-worker:item:resume-codex"),
        ThreadId.make("director-worker:item:resume-claude2"),
        ThreadId.make("director-worker:item:resume-local"),
      ];
      const selectionFor = (id: string) =>
        id.endsWith("codex")
          ? { instanceId: codex, model: "gpt-6.3-astra" }
          : id.endsWith("claude2")
            ? { instanceId: claude2, model: "claude-sonnet-5-5" }
            : { instanceId: local, model: "qwen4-35b-a3b-think" };
      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
              getLimitRecoveryCandidates: (options) =>
                Effect.succeed(options.failover === true ? [failoverCandidate] : []),
              getRecoveryThreadIds: () => Effect.succeed(queuedIds),
            }),
            Layer.mock(AgentWorkspace.AgentWorkspace)({
              threadAgent: (id) =>
                Effect.succeed({
                  agentId: id.endsWith("local") ? "org:finance-admin" : "org:director-tech",
                  archived: false,
                }),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                provider(local, "claudeAgent", "apiKey", ["qwen4-35b-a3b-think"], false),
                provider(claude2, "claudeAgent", "claudeai", ["claude-sonnet-5-5"]),
                provider(codex, "codex", "chatgpt", ["gpt-6.3-astra"]),
                provider(agy, "antigravity", "oauth-personal", ["gemini-4-neon"]),
              ] as never),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                routingMode: "manual",
                providerInstances: {
                  [local]: {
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
                  [claude2]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
                  [codex]: { driver: ProviderDriverKind.make("codex"), enabled: true },
                  [agy]: { driver: ProviderDriverKind.make("antigravity"), enabled: true },
                },
                // local omitted (defaults to use=false for free); claude-2 and codex explicitly use=false; agy opted in.
                autoPilotAccounts: {
                  [claude2]: { use: false },
                  [codex]: { use: false },
                  [agy]: { use: true },
                },
              }),
            }),
            Layer.mock(RoutingService.RoutingService)({
              failoverTarget: (input) =>
                Ref.set(asked, input.onlyInstanceIds ?? ("any" as const)).pipe(
                  // Even if a stale router suggested opted-out codex, allowed() must reject it.
                  Effect.as({
                    selection: { instanceId: codex, model: "gpt-6.3-astra" },
                    reason: "Stale opted-out suggestion",
                  }),
                ),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (id) => {
                const selection = selectionFor(id);
                return Effect.succeed({
                  thread: {
                    id,
                    archivedAt: null,
                    deletedAt: null,
                    providerInstanceId: selection.instanceId,
                    modelSelection: selection,
                    limitRecovery: null,
                  },
                  runs: [
                    {
                      id: "failed",
                      status: "failed",
                      ordinal: 1,
                      rootNodeId: "root",
                      completedAt: DateTime.makeUnsafe(0),
                    },
                    { id: "queued", status: "queued", ordinal: 2 },
                  ],
                  turnItems: [
                    {
                      id: "error",
                      runId: "failed",
                      nodeId: "root",
                      type: "error",
                      status: "failed",
                      ordinal: 1,
                      updatedAt: DateTime.makeUnsafe(0),
                      failure: {
                        class: "usage_limit",
                        message: "Limit",
                        code: null,
                        retryable: true,
                        resetAt: "1970-01-01T00:00:01Z",
                      },
                    },
                  ],
                  providerSessions: [],
                } as never);
              },
              dispatch: (command) =>
                Ref.update(resumed, (all) => [
                  ...all,
                  "threadId" in command ? `${command.type}:${command.threadId}` : command.type,
                ]).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
            }),
          ),
        ),
      );
      yield* TestClock.adjust("2 seconds");
      yield* sweep();
      // Automatic failover allow-list must include only opted-in agy (excluding omitted local and use=false claude-2/codex).
      assert.deepEqual(yield* Ref.get(asked), ["agy"]);
      // Stale failover suggestion to opted-out codex was rejected (no provider.switch),
      // while all three Director threads on codex, claude-2, and local resumed their queued runs.
      assert.deepEqual(yield* Ref.get(resumed), [
        "thread.metadata.update:director-planner:failover-check",
        "queue.resume:director-worker:item:resume-codex",
        "queue.resume:director-worker:item:resume-claude2",
        "queue.resume:director-worker:item:resume-local",
      ]);
    }),
);
