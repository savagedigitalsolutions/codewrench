import { assert, it } from "@effect/vitest";
import {
  AgentWorkspaceError,
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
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

it.effect("moves a Finance and Admin thread on its limit only to another Claude account", () =>
  Effect.gen(function* () {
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
                  ? [limited("finance-worker"), limited("writer-worker"), limited("unread")]
                  : [],
              ),
            getRecoveryThreadIds: () => Effect.succeed([]),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          }),
          Layer.mock(AgentWorkspace.AgentWorkspace)({
            threadAgent: (threadId) =>
              threadId === "unread"
                ? Effect.fail(new AgentWorkspaceError({ reason: "storage" }))
                : Effect.succeed({ agentId: owners[threadId]!, archived: false }),
          }),
          Layer.mock(RoutingService.RoutingService)({
            failoverTarget: (input) =>
              Ref.update(asked, (all) => ({
                ...all,
                [input.threadId]: input.onlyInstanceIds ?? ("any" as const),
              })).pipe(Effect.as(null)),
          }),
        ),
      ),
    );
    yield* sweep();
    assert.deepEqual(yield* Ref.get(asked), {
      "finance-worker": ["local", "claudeAgent", "claude-2"],
      "writer-worker": "any",
      // Ownership it cannot read stays on allowed private accounts: waiting is safe, moving to cloud is not.
      unread: ["local", "claudeAgent", "claude-2"],
    });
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
