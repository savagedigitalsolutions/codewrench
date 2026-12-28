import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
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
import * as ModelGuide from "../director/ModelGuide.ts";
import * as ProviderQuotaStore from "../provider/ProviderQuotaStore.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as RoutingService from "../routing/RoutingService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import {
  MAX_LIMIT_RESUMES_PER_INSTANCE_PER_SWEEP,
  POST_RESET_CANARY_MAX_AGE_MS,
  compareLimitRecoveryCandidates,
  isDirectorBoardItemThread,
  limitRecoveryCommand,
  limitRecoveryPriority,
  makeSweep,
} from "./UsageLimitRecoveryWorker.ts";

const STOPPED_AT_MS = Date.parse("2026-12-21T02:20:00.000Z");
const RESET_AT = "2026-12-21T07:23:09.000Z";
const PAST_RESET_MS = Date.parse("2026-12-21T07:23:15.000Z");
const FUTURE_RESET_AT = "2026-12-21T12:24:36.000Z";

function makeCandidate(
  id: string,
  overrides: Partial<ProjectionStore.ProjectionLimitRecoveryCandidate> = {},
): ProjectionStore.ProjectionLimitRecoveryCandidate {
  const threadId = ThreadId.make(id);
  const runId = overrides.latestRunId ?? RunId.make(`run:${id}`);
  const resetAt = overrides.usageLimitResetAt ?? RESET_AT;
  const completedAt = overrides.latestRunCompletedAt ?? DateTime.makeUnsafe(STOPPED_AT_MS);
  return {
    id: threadId,
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: resetAt,
    latestRunId: runId,
    latestRunCompletedAt: completedAt,
    updatedAt: overrides.updatedAt ?? completedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery:
      overrides.limitRecovery !== undefined
        ? overrides.limitRecovery
        : { runId, resetAt, autoResume: true },
    snoozedUntil: null,
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.3-codex",
    },
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    createdBy: "user",
    creationSource: "web",
    ...overrides,
  };
}

function makeDelegatedTaskCandidate(
  suffix: string,
  completedAtOffsetMs: number,
  instanceId = "codex",
): ProjectionStore.ProjectionLimitRecoveryCandidate {
  const parentId = ThreadId.make("parent-thread-1");
  const completedAt = DateTime.makeUnsafe(STOPPED_AT_MS + completedAtOffsetMs);
  return makeCandidate(
    `thread:delegated-task:command%3Amcp%3Aparent%3Adelegate-task%3Adex920-${suffix}`,
    {
      latestRunCompletedAt: completedAt,
      updatedAt: completedAt,
      modelSelection: {
        instanceId: ProviderInstanceId.make(instanceId),
        model: "gpt-5.3-codex",
      },
      lineage: {
        parentThreadId: parentId,
        relationshipToParent: "subagent",
        rootThreadId: parentId,
      },
      createdBy: "agent",
      creationSource: "mcp",
    },
  );
}

function makeScheduledProjectCandidate(
  suffix: string,
  completedAtOffsetMs: number,
  overrides: Partial<ProjectionStore.ProjectionLimitRecoveryCandidate> = {},
): ProjectionStore.ProjectionLimitRecoveryCandidate {
  const completedAt = DateTime.makeUnsafe(STOPPED_AT_MS + completedAtOffsetMs);
  return makeCandidate(`thread:project:scheduled-project:${suffix}`, {
    latestRunCompletedAt: completedAt,
    updatedAt: completedAt,
    origin: "scheduled",
    createdBy: "system",
    creationSource: "server",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.3-codex",
    },
    ...overrides,
  });
}

function makeCanaryProjection(input: {
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly previousRunId: RunId;
  readonly canaryRunId: RunId;
  readonly status: "preparing" | "starting" | "running" | "completed" | "failed" | "cancelled";
  readonly turnItems?: ReadonlyArray<Record<string, unknown>>;
}) {
  return {
    thread: {
      id: input.threadId,
      archivedAt: null,
      deletedAt: null,
      providerInstanceId: input.instanceId,
      modelSelection: { instanceId: input.instanceId, model: "gpt-5.3-codex" },
      limitRecovery: null,
    },
    runs: [
      {
        id: input.previousRunId,
        status: "failed",
        ordinal: 1,
        rootNodeId: "root",
        completedAt: DateTime.makeUnsafe(STOPPED_AT_MS),
      },
      {
        id: input.canaryRunId,
        status: input.status,
        ordinal: 2,
        rootNodeId: "root-2",
        continuationOfRunId: input.previousRunId,
      },
    ],
    turnItems: input.turnItems ?? [],
    providerSessions: [],
  } as never;
}

function makeProvider(
  instanceId: string,
  driver: string,
  models: ReadonlyArray<string>,
  authType = "oauth-personal",
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", type: authType },
    models: models.map((slug) => ({ slug, name: slug, isCustom: false })),
  } as unknown as ServerProvider;
}

it.effect(
  "caps limit-resume dispatches per provider instance per sweep and drains remaining threads over subsequent ticks after canary confirmation",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const initialCandidates = Array.from({ length: 12 }, (_, index) =>
        makeDelegatedTaskCandidate(String(index).padStart(2, "0"), index * 1_000),
      );
      const remaining =
        yield* Ref.make<ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>>(
          initialCandidates,
        );
      const completedCanaries = yield* Ref.make<ReadonlyMap<string, RunId>>(new Map());
      const perTickResumed = yield* Ref.make<Array<ReadonlyArray<string>>>([]);
      const currentTick = yield* Ref.make<Array<string>>([]);

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Ref.get(remaining),
              getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Ref.get(completedCanaries).pipe(
                  Effect.map((map) => {
                    const previousRunId = map.get(threadId) ?? RunId.make(`run:${threadId}`);
                    return makeCanaryProjection({
                      threadId,
                      instanceId: ProviderInstanceId.make("codex"),
                      previousRunId,
                      canaryRunId: RunId.make(`canary:${threadId}`),
                      status: "completed",
                    });
                  }),
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "message.dispatch") {
                    yield* Ref.update(currentTick, (ids) => [...ids, command.threadId]);
                    if (command.usageLimitContinuationOfRunId !== undefined) {
                      const prevRunId = command.usageLimitContinuationOfRunId;
                      yield* Ref.update(completedCanaries, (map) => {
                        const next = new Map(map);
                        next.set(command.threadId, prevRunId);
                        return next;
                      });
                    }
                    yield* Ref.update(remaining, (all) =>
                      all.filter((candidate) => candidate.id !== command.threadId),
                    );
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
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

      // Tick 1 dispatches 1 post-reset canary; ticks 2..7 drain the remaining 11 threads in caps of 2.
      const expectedTicks =
        1 + Math.ceil((initialCandidates.length - 1) / MAX_LIMIT_RESUMES_PER_INSTANCE_PER_SWEEP);
      for (let tick = 0; tick < expectedTicks; tick++) {
        yield* Ref.set(currentTick, []);
        yield* sweep();
        const resumed = yield* Ref.get(currentTick);
        yield* Ref.update(perTickResumed, (all) => [...all, resumed]);
      }

      const batches = yield* Ref.get(perTickResumed);
      assert.deepEqual(
        batches.map((batch) => batch.length),
        [1, 2, 2, 2, 2, 2, 1],
      );
      const allResumed = batches.flat();
      assert.equal(allResumed.length, 12);
      assert.equal(new Set(allResumed).size, 12);
      assert.deepEqual(
        allResumed,
        initialCandidates.map((candidate) => candidate.id),
      );
      assert.equal((yield* Ref.get(remaining)).length, 0);
    }),
);

it.effect(
  "paces provider instances independently, respects active run counts, and does not cap arming metadata updates",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const codexArmed = Array.from({ length: 6 }, (_, index) =>
        makeDelegatedTaskCandidate(`codex-${index}`, index * 1_000, "codex"),
      );
      const claudeArmed = Array.from({ length: 4 }, (_, index) =>
        makeCandidate(`claude-thread-${index}`, {
          latestRunCompletedAt: DateTime.makeUnsafe(STOPPED_AT_MS + index * 1_000),
          modelSelection: {
            instanceId: ProviderInstanceId.make("claude"),
            model: "claude-opus-4-6",
          },
        }),
      );
      const codexUnarmed = Array.from({ length: 3 }, (_, index) =>
        makeCandidate(`codex-unarmed-${index}`, {
          usageLimitResetAt: FUTURE_RESET_AT,
          limitRecovery: null,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.3-codex",
          },
        }),
      );

      const activeCounts = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
      const commands = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () =>
                Effect.succeed([...codexArmed, ...claudeArmed, ...codexUnarmed]),
              getActiveRunCountsByProviderInstanceId: () => Ref.get(activeCounts),
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  makeCanaryProjection({
                    threadId,
                    instanceId: ProviderInstanceId.make(
                      threadId.startsWith("claude-") ? "claude" : "codex",
                    ),
                    previousRunId: RunId.make(`run:${threadId}`),
                    canaryRunId: RunId.make(`canary:${threadId}`),
                    status: "completed",
                  }),
                ),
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

      // Tick 1: 0 active runs -> 1 canary resume on codex, 1 canary resume on claude, plus all 3 arm updates.
      yield* sweep();
      const firstTickCommands = yield* Ref.get(commands);
      const firstDispatches = firstTickCommands.filter((cmd) => cmd.type === "message.dispatch");
      const firstArms = firstTickCommands.filter((cmd) => cmd.type === "thread.metadata.update");
      assert.equal(firstArms.length, 3);
      assert.equal(firstDispatches.filter((cmd) => cmd.threadId.includes("codex")).length, 1);
      assert.equal(
        firstDispatches.filter((cmd) => cmd.threadId.startsWith("claude-thread-")).length,
        1,
      );

      // Tick 2: canaries confirmed healthy; 1 active run on codex (1 slot left), 2 active runs on claude (0 slots left).
      yield* Ref.set(commands, []);
      yield* Ref.set(
        activeCounts,
        new Map([
          ["codex", 1],
          ["claude", MAX_LIMIT_RESUMES_PER_INSTANCE_PER_SWEEP],
        ]),
      );
      yield* sweep();
      const secondDispatches = (yield* Ref.get(commands)).filter(
        (cmd) => cmd.type === "message.dispatch",
      );
      assert.equal(secondDispatches.filter((cmd) => cmd.threadId.includes("codex")).length, 1);
      assert.equal(
        secondDispatches.filter((cmd) => cmd.threadId.startsWith("claude-thread-")).length,
        0,
      );

      // Tick 3: 0 active runs on both confirmed instances -> up to MAX_LIMIT_RESUMES_PER_INSTANCE_PER_SWEEP each.
      yield* Ref.set(commands, []);
      yield* Ref.set(activeCounts, new Map());
      yield* sweep();
      const thirdDispatches = (yield* Ref.get(commands)).filter(
        (cmd) => cmd.type === "message.dispatch",
      );
      assert.equal(
        thirdDispatches.filter((cmd) => cmd.threadId.includes("codex")).length,
        MAX_LIMIT_RESUMES_PER_INSTANCE_PER_SWEEP,
      );
      assert.equal(
        thirdDispatches.filter((cmd) => cmd.threadId.startsWith("claude-thread-")).length,
        MAX_LIMIT_RESUMES_PER_INSTANCE_PER_SWEEP,
      );
    }),
);

it.effect(
  "halts further limit-resume dispatches on an instance immediately when a fresh quota hold appears mid-sweep",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const codexProvider = makeProvider("codex", "codex", ["gpt-5.3-codex"]);
      const claudeProvider = makeProvider("claude", "claudeAgent", ["claude-opus-4-6"]);
      const codexThreads = Array.from({ length: 6 }, (_, index) =>
        makeCandidate(`codex-thread-${index}`, {
          latestRunCompletedAt: DateTime.makeUnsafe(STOPPED_AT_MS + index * 1_000),
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5.3-codex",
          },
        }),
      );
      const claudeThreads = Array.from({ length: 3 }, (_, index) =>
        makeCandidate(`claude-thread-${index}`, {
          latestRunCompletedAt: DateTime.makeUnsafe(STOPPED_AT_MS + index * 1_000),
          modelSelection: {
            instanceId: ProviderInstanceId.make("claude"),
            model: "claude-opus-4-6",
          },
        }),
      );

      const remaining = yield* Ref.make<
        ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>
      >([...codexThreads, ...claudeThreads]);
      const dispatchedIds = yield* Ref.make<ReadonlyArray<string>>([]);
      const quotaLayer = ProviderQuotaStore.layer.pipe(Layer.provide(KeyValueStore.layerMemory));

      yield* Effect.gen(function* () {
        const quota = yield* ProviderQuotaStore.ProviderQuotaStore;
        const sweep = yield* makeSweep.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProviderQuotaStore.ProviderQuotaStore, quota),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([codexProvider, claudeProvider]),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getLimitRecoveryCandidates: () => Ref.get(remaining),
                getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
                getRecoveryThreadIds: () => Effect.succeed([]),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    makeCanaryProjection({
                      threadId,
                      instanceId: ProviderInstanceId.make(
                        threadId.startsWith("claude-") ? "claude" : "codex",
                      ),
                      previousRunId: RunId.make(`run:${threadId}`),
                      canaryRunId: RunId.make(`canary:${threadId}`),
                      status: "completed",
                    }),
                  ),
                dispatch: (command) =>
                  Effect.gen(function* () {
                    if (command.type === "message.dispatch") {
                      yield* Ref.update(dispatchedIds, (ids) => [...ids, command.threadId]);
                      yield* Ref.update(remaining, (all) =>
                        all.filter((candidate) => candidate.id !== command.threadId),
                      );
                      // Simulate the first post-confirmation batch thread on codex triggering a fresh 5h hold mid-sweep.
                      if (command.threadId === "codex-thread-1") {
                        yield* quota
                          .record(ProviderInstanceId.make("codex"), FUTURE_RESET_AT, codexProvider)
                          .pipe(Effect.orDie);
                      }
                    }
                    return { sequence: 1, storedEvents: [] };
                  }),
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

        // Tick 1: single-flight canary on each instance completes cleanly.
        yield* sweep();
        assert.deepEqual(yield* Ref.get(dispatchedIds), ["claude-thread-0", "codex-thread-0"]);

        // Tick 2: codex-thread-1 runs and triggers a fresh quota hold mid-sweep; codex-thread-2..5 halt immediately,
        // while claude-thread-1 and claude-thread-2 still resume normally.
        yield* Ref.set(dispatchedIds, []);
        yield* sweep();
        const secondSweepIds = yield* Ref.get(dispatchedIds);
        assert.deepEqual(
          secondSweepIds.filter((id) => id.startsWith("codex-")),
          ["codex-thread-1"],
        );
        assert.deepEqual(
          secondSweepIds.filter((id) => id.startsWith("claude-")),
          ["claude-thread-1", "claude-thread-2"],
        );

        // Tick 3 while the fresh quota hold is still active: 0 more codex threads dispatch.
        yield* Ref.set(dispatchedIds, []);
        yield* sweep();
        assert.deepEqual(
          (yield* Ref.get(dispatchedIds)).filter((id) => id.startsWith("codex-")),
          [],
        );
      }).pipe(Effect.provide(quotaLayer));
    }),
);

it.effect(
  "respects model-scoped quota holds without blocking unaffected models on the same provider instance",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const claude2Provider = makeProvider("claude-2", "claudeAgent", [
        "claude-fable-5-2",
        "claude-opus-4-6",
      ]);
      const fableThread = makeCandidate("fable-thread", {
        latestRunCompletedAt: DateTime.makeUnsafe(STOPPED_AT_MS),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claude-2"),
          model: "claude-fable-5-2",
        },
      });
      const opusThread = makeCandidate("opus-thread", {
        latestRunCompletedAt: DateTime.makeUnsafe(STOPPED_AT_MS + 1_000),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claude-2"),
          model: "claude-opus-4-6",
        },
      });

      const dispatchedIds = yield* Ref.make<ReadonlyArray<string>>([]);
      const quotaLayer = ProviderQuotaStore.layer.pipe(Layer.provide(KeyValueStore.layerMemory));

      yield* Effect.gen(function* () {
        const quota = yield* ProviderQuotaStore.ProviderQuotaStore;
        yield* quota.record(
          ProviderInstanceId.make("claude-2"),
          FUTURE_RESET_AT,
          claude2Provider,
          "claude-fable-5-2",
          ["fable"],
        );

        const sweep = yield* makeSweep.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(ProviderQuotaStore.ProviderQuotaStore, quota),
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([claude2Provider]),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getLimitRecoveryCandidates: () => Effect.succeed([fableThread, opusThread]),
                getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
                getRecoveryThreadIds: () => Effect.succeed([]),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                dispatch: (command) =>
                  Ref.update(dispatchedIds, (ids) =>
                    command.type === "message.dispatch" ? [...ids, command.threadId] : ids,
                  ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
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

        yield* sweep();
        assert.deepEqual(yield* Ref.get(dispatchedIds), ["opus-thread"]);
      }).pipe(Effect.provide(quotaLayer));
    }),
);

it.effect(
  "prioritizes Director, board, and interactive threads ahead of bulk delegated-task bursts on the same instance",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const codexProvider = makeProvider("codex", "codex", ["gpt-5.3-codex"]);
      // 10 delegated-task threads failed EARLIER than the interactive and Director threads.
      const delegatedBurst = Array.from({ length: 10 }, (_, index) =>
        makeDelegatedTaskCandidate(String(index).padStart(2, "0"), index * 1_000, "codex"),
      );
      const scheduledThread = makeCandidate("scheduled-thread-1", {
        latestRunCompletedAt: DateTime.makeUnsafe(STOPPED_AT_MS + 20_000),
        origin: "scheduled",
        createdBy: "system",
        creationSource: "server",
      });
      const interactiveThread = makeCandidate("interactive-thread-1", {
        latestRunCompletedAt: DateTime.makeUnsafe(STOPPED_AT_MS + 30_000),
        createdBy: "user",
        creationSource: "web",
      });
      const directorBoardThread = makeCandidate("director-worker:wake:board-1", {
        latestRunCompletedAt: DateTime.makeUnsafe(STOPPED_AT_MS + 40_000),
        createdBy: "agent",
        creationSource: "server",
      });

      assert.equal(limitRecoveryPriority(interactiveThread), 0);
      assert.equal(limitRecoveryPriority(directorBoardThread), 0);
      assert.equal(limitRecoveryPriority(scheduledThread), 1);
      assert.equal(limitRecoveryPriority(delegatedBurst[0]!), 2);
      assert.isBelow(compareLimitRecoveryCandidates(directorBoardThread, delegatedBurst[0]!), 0);

      // Present candidates in worst-case order (delegated burst first).
      const remaining = yield* Ref.make<
        ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>
      >([...delegatedBurst, scheduledThread, interactiveThread, directorBoardThread]);
      const tickBatches: Array<ReadonlyArray<string>> = [];
      const currentTick = yield* Ref.make<Array<string>>([]);

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([codexProvider]),
            }),
            Layer.mock(AgentWorkspace.AgentWorkspace)({
              threadAgent: (threadId) =>
                Effect.succeed(
                  threadId === "director-worker:wake:board-1"
                    ? { agentId: "org:platform-engineering", archived: false }
                    : null,
                ),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Ref.get(remaining),
              getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  makeCanaryProjection({
                    threadId,
                    instanceId: ProviderInstanceId.make("codex"),
                    previousRunId: RunId.make(`run:${threadId}`),
                    canaryRunId: RunId.make(`canary:${threadId}`),
                    status: "completed",
                  }),
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "message.dispatch") {
                    yield* Ref.update(currentTick, (ids) => [...ids, command.threadId]);
                    yield* Ref.update(remaining, (all) =>
                      all.filter((candidate) => candidate.id !== command.threadId),
                    );
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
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

      // Tick 1: interactive thread is chosen as the single-flight canary ahead of all 10 older delegated tasks.
      yield* Ref.set(currentTick, []);
      yield* sweep();
      tickBatches.push(yield* Ref.get(currentTick));
      assert.deepEqual(tickBatches[0], ["interactive-thread-1"]);

      // Tick 2: after canary confirms health, Director board + scheduled threads run ahead of the delegated burst.
      yield* Ref.set(currentTick, []);
      yield* sweep();
      tickBatches.push(yield* Ref.get(currentTick));
      assert.deepEqual(tickBatches[1], ["director-worker:wake:board-1", "scheduled-thread-1"]);

      // Tick 3: next 2 delegated tasks resume in deterministic order.
      yield* Ref.set(currentTick, []);
      yield* sweep();
      tickBatches.push(yield* Ref.get(currentTick));
      assert.deepEqual(tickBatches[2], [delegatedBurst[0]!.id, delegatedBurst[1]!.id]);
    }),
);

it.effect(
  "defers resume dispatches when active-run counts fail while still allowing arming updates",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const codex = ProviderInstanceId.make("codex");
      const codexProvider = makeProvider("codex", "codex", ["gpt-5.3-codex"]);

      const dueThread = makeCandidate("due-thread-1", {
        modelSelection: { instanceId: codex, model: "gpt-5.3-codex" },
        usageLimitResetAt: RESET_AT,
        limitRecovery: {
          runId: RunId.make("run:due-thread-1"),
          resetAt: RESET_AT,
          autoResume: true,
        },
      });
      const futureUnarmedThread = makeCandidate("future-unarmed-1", {
        modelSelection: { instanceId: codex, model: "gpt-5.3-codex" },
        usageLimitResetAt: FUTURE_RESET_AT,
        limitRecovery: null,
      });

      const countsAvailable = yield* Ref.make(false);
      const commands = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const remaining = yield* Ref.make<
        ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>
      >([dueThread, futureUnarmedThread]);

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([codexProvider]),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Ref.get(remaining),
              getActiveRunCountsByProviderInstanceId: () =>
                Ref.get(countsAvailable).pipe(
                  Effect.flatMap((available) =>
                    available
                      ? Effect.succeed(new Map<string, number>())
                      : Effect.die(new Error("sqlite busy")),
                  ),
                ),
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Ref.update(commands, (all) => [...all, command]).pipe(
                  Effect.andThen(
                    command.type === "message.dispatch"
                      ? Ref.update(remaining, (all) =>
                          all.filter((candidate) => candidate.id !== command.threadId),
                        )
                      : command.type === "thread.metadata.update"
                        ? Ref.update(remaining, (all) =>
                            all.map((candidate) =>
                              candidate.id === command.threadId
                                ? {
                                    ...candidate,
                                    limitRecovery: {
                                      runId: candidate.latestRunId!,
                                      resetAt: FUTURE_RESET_AT,
                                      autoResume: true,
                                    },
                                  }
                                : candidate,
                            ),
                          )
                        : Effect.void,
                  ),
                  Effect.as({ sequence: 1, storedEvents: [] }),
                ),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                autoPilotFailover: false,
                autoResumeLimitedThreads: true,
                providerInstances: {
                  [codex]: {
                    driver: ProviderDriverKind.make("codex"),
                    maxConcurrentRuns: 1,
                  },
                },
              }),
            }),
          ),
        ),
      );

      // Tick 1 (active-run count query fails): resume is deferred, but arming metadata still runs.
      yield* sweep();
      assert.deepEqual(
        (yield* Ref.get(commands)).map(
          (command) => `${command.type}:${"threadId" in command ? command.threadId : ""}`,
        ),
        ["thread.metadata.update:future-unarmed-1"],
      );

      // Tick 2 (active-run count query recovers): due thread now resumes cleanly.
      yield* Ref.set(countsAvailable, true);
      yield* sweep();
      assert.deepEqual(
        (yield* Ref.get(commands)).map(
          (command) => `${command.type}:${"threadId" in command ? command.threadId : ""}`,
        ),
        ["thread.metadata.update:future-unarmed-1", "message.dispatch:due-thread-1"],
      );
    }),
);

it.effect(
  "never resumes or arms the auditor's scheduled wakes, which only run as the proven fire",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const codexProvider = makeProvider("codex", "codex", ["gpt-5.3-codex"]);
      const auditorWake =
        "director-worker:wake:agent-goal:org:system-auditor:1797855878220:scheduled";
      const auditorUnarmed =
        "director-worker:wake:agent-goal:org:system-auditor:1797855878221:manual";
      const auditorOtherGoal =
        "director-worker:wake:agent-goal:org:system-auditor:goal:weekly:1797855878222:scheduled";
      const otherAuditorGoal =
        "director-worker:wake:agent-goal:org:audit-extra:1797855878223:scheduled";
      const departmentWake =
        "director-worker:wake:agent-goal:org:platform-engineering:1797855878224:scheduled";
      const candidates = [
        makeCandidate(auditorWake, { createdBy: "agent", creationSource: "server" }),
        makeCandidate(auditorUnarmed, {
          createdBy: "agent",
          creationSource: "server",
          limitRecovery: null,
        }),
        makeCandidate(auditorOtherGoal, { createdBy: "agent", creationSource: "server" }),
        makeCandidate(otherAuditorGoal, { createdBy: "agent", creationSource: "server" }),
        makeCandidate(departmentWake, { createdBy: "agent", creationSource: "server" }),
      ];
      const commands = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([codexProvider]),
            }),
            Layer.mock(AgentWorkspace.AgentWorkspace)({
              threadAgent: (threadId) =>
                Effect.succeed(
                  threadId === departmentWake
                    ? { agentId: "org:platform-engineering", archived: false }
                    : // A further goal owned by the auditor carries another task id.
                      threadId === otherAuditorGoal
                      ? { agentId: "org:system-auditor", archived: false }
                      : null,
                ),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Effect.succeed(candidates),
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

      yield* sweep();
      const sent = yield* Ref.get(commands);
      // Only the department wake is resumed; nothing (resume, arm or move) touches the auditor.
      assert.deepEqual(
        sent.map((command) => `${command.type}:${"threadId" in command ? command.threadId : ""}`),
        [`message.dispatch:${departmentWake}`],
      );
    }),
);

it.effect("a limited board run is not moved onto Claude 2 at its agent floor; a person's is", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(PAST_RESET_MS);
    const model = "claude-opus-5-5";
    const board = "director-worker:wake:board-1";
    const movedTo = (usedPercent: number | null) =>
      Effect.gen(function* () {
        const claude2 = {
          ...makeProvider("claude-2", "claudeAgent", [model]),
          ...(usedPercent !== null && {
            usageLimits: {
              checkedAt: DateTime.formatIso(DateTime.makeUnsafe(PAST_RESET_MS)),
              windows: [{ kind: "weekly", id: "seven_day", label: "Week", usedPercent }],
            },
          }),
        } as ServerProvider;
        const commands = yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]);
        const guide = Layer.succeed(ModelGuide.ModelGuide, {
          current: Effect.succeed({
            version: 1 as const,
            accounts: { "claude-2": { name: "Claude 2", agentFloorPercent: 40 } },
            models: {},
            jobs: {} as never,
          }),
          set: () => Effect.void,
        });
        const sweep = yield* makeSweep.pipe(
          Effect.provide(
            Layer.mergeAll(
              guide,
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                getProviders: Effect.succeed([
                  makeProvider("codex", "codex", ["gpt-5.3-codex"]),
                  claude2,
                ]),
              }),
              Layer.mock(RoutingService.RoutingService)({
                failoverTarget: ({ onlyInstanceIds }) =>
                  Effect.succeed(
                    onlyInstanceIds === undefined || onlyInstanceIds.includes("claude-2")
                      ? ({
                          selection: { instanceId: ProviderInstanceId.make("claude-2"), model },
                        } as never)
                      : null,
                  ),
              }),
              Layer.mock(AgentWorkspace.AgentWorkspace)({
                threadAgent: (threadId) =>
                  Effect.succeed(
                    threadId === board
                      ? { agentId: "org:platform-engineering", archived: false }
                      : null,
                  ),
              }),
              Layer.mock(ProviderQuotaStore.ProviderQuotaStore)({
                inspect: () => Effect.succeed({ blocked: false } as never),
                hasEarlyClear: () => Effect.succeed(false),
                isClearedSince: () => Effect.succeed(false),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getLimitRecoveryCandidates: () =>
                  Effect.succeed([
                    makeCandidate("person-thread", { usageLimitResetAt: FUTURE_RESET_AT }),
                    makeCandidate(board, { usageLimitResetAt: FUTURE_RESET_AT }),
                  ]),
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
                  autoPilotFailover: true,
                  autoResumeLimitedThreads: true,
                  autoPilotAccounts: { [ProviderInstanceId.make("claude-2")]: { use: true } },
                }),
              }),
            ),
          ),
        );
        yield* sweep();
        return (yield* Ref.get(commands))
          .flatMap((command) =>
            command.type === "message.dispatch" ? [String(command.threadId)] : [],
          )
          .toSorted();
      });
    assert.deepEqual(yield* movedTo(59), [board, "person-thread"]);
    assert.deepEqual(yield* movedTo(60), ["person-thread"]);
    assert.deepEqual(yield* movedTo(null), ["person-thread"]);
  }),
);

it.effect(
  "leaves director-worker:item:* board item retries to DirectorKernel (never arms, moves, or resumes them)",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const dispatched = yield* Ref.make<Array<string>>([]);
      const failoverCalls = yield* Ref.make<Array<string>>([]);
      const futureReset = FUTURE_RESET_AT;

      const armedBoardItem = makeCandidate("director-worker:item:item_cancelled", {
        limitRecovery: {
          runId: RunId.make("run:director-worker:item:item_cancelled"),
          resetAt: RESET_AT,
          autoResume: true,
          snooze: false,
        },
      });
      const instanceScopedBoardItem = makeCandidate("director-worker:item:item_queued:on:codex", {
        usageLimitResetAt: futureReset,
        limitRecovery: null,
      });
      const interactiveThread = makeCandidate("interactive-thread-after-item", {
        latestRunCompletedAt: DateTime.makeUnsafe(STOPPED_AT_MS + 10_000),
        createdBy: "user",
        creationSource: "web",
      });

      assert.equal(isDirectorBoardItemThread(armedBoardItem.id), true);
      assert.equal(isDirectorBoardItemThread(instanceScopedBoardItem.id), true);
      assert.equal(isDirectorBoardItemThread("director-worker:wake:board-1"), false);
      assert.equal(isDirectorBoardItemThread("director-planner:director:codex"), false);
      assert.equal(limitRecoveryCommand(armedBoardItem, true, PAST_RESET_MS, false, false), null);
      assert.equal(
        limitRecoveryCommand(instanceScopedBoardItem, true, PAST_RESET_MS, false, false),
        null,
      );

      const codexProvider = {
        instanceId: ProviderInstanceId.make("codex"),
        driver: "codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated", type: "oauth" },
        models: [{ slug: "gpt-5.4" }],
      } as unknown as ServerProvider;

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([codexProvider]),
            }),
            Layer.mock(AgentWorkspace.AgentWorkspace)({
              threadAgent: () =>
                Effect.succeed({ agentId: "org:platform-engineering", archived: false }),
            }),
            Layer.mock(RoutingService.RoutingService)({
              failoverTarget: (input) =>
                Ref.update(failoverCalls, (ids) => [...ids, input.threadId]).pipe(Effect.as(null)),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () =>
                Effect.succeed([armedBoardItem, instanceScopedBoardItem, interactiveThread]),
              getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Ref.update(dispatched, (list) => [
                  ...list,
                  `${command.type}:${"threadId" in command ? command.threadId : ""}`,
                ]).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                autoPilotFailover: true,
                autoResumeLimitedThreads: true,
              }),
            }),
          ),
        ),
      );

      yield* sweep();

      assert.deepEqual(yield* Ref.get(failoverCalls), []);
      assert.deepEqual(yield* Ref.get(dispatched), [
        "message.dispatch:interactive-thread-after-item",
      ]);
    }),
);

it.effect(
  "dispatches only a single-flight canary for two eligible non-director scheduled threads after cooldown expiry and keeps the second deferred while the canary has no output",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const codex = ProviderInstanceId.make("codex");
      const codexProvider = makeProvider("codex", "codex", ["gpt-5.3-codex"]);
      const firstScheduled = makeScheduledProjectCandidate("521eeab5", 0);
      const secondScheduled = makeScheduledProjectCandidate("9164196b", 1_000);

      const remaining = yield* Ref.make<
        ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>
      >([firstScheduled, secondScheduled]);
      const activeCounts = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
      const canaryState = yield* Ref.make<{
        readonly status: "starting" | "running" | "completed";
        readonly turnItems: ReadonlyArray<Record<string, unknown>>;
      }>({ status: "starting", turnItems: [] });
      const dispatched = yield* Ref.make<Array<string>>([]);

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([codexProvider]),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Ref.get(remaining),
              getActiveRunCountsByProviderInstanceId: () => Ref.get(activeCounts),
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Ref.get(canaryState).pipe(
                  Effect.map((state) =>
                    makeCanaryProjection({
                      threadId,
                      instanceId: codex,
                      previousRunId: firstScheduled.latestRunId!,
                      canaryRunId: RunId.make("run:canary-1"),
                      status: state.status,
                      turnItems: state.turnItems,
                    }),
                  ),
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "message.dispatch") {
                    yield* Ref.update(dispatched, (ids) => [...ids, command.threadId]);
                    yield* Ref.update(remaining, (all) =>
                      all.filter((candidate) => candidate.id !== command.threadId),
                    );
                    yield* Ref.set(activeCounts, new Map([["codex", 1]]));
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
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

      // Sweep 1: only 1 canary dispatches even though activeRuns=0 and MAX_LIMIT_RESUMES_PER_INSTANCE_PER_SWEEP=2.
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [firstScheduled.id]);

      // Sweep 2 (5s later): canary is still starting/running with zero provider output; second scheduled thread remains deferred.
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(canaryState, { status: "running", turnItems: [] });
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [firstScheduled.id]);
    }),
);

it.effect(
  "does not resume the second scheduled thread during the re-armed cooldown when the post-reset canary hits a usage-limit refusal",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const codex = ProviderInstanceId.make("codex");
      const codexProvider = makeProvider("codex", "codex", ["gpt-5.3-codex"]);
      const firstScheduled = makeScheduledProjectCandidate("521eeab5", 0);
      const secondScheduled = makeScheduledProjectCandidate("9164196b", 1_000);

      const remaining = yield* Ref.make<
        ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>
      >([firstScheduled, secondScheduled]);
      const activeCounts = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
      const canaryRefused = yield* Ref.make(false);
      const dispatched = yield* Ref.make<Array<string>>([]);

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([codexProvider]),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Ref.get(remaining),
              getActiveRunCountsByProviderInstanceId: () => Ref.get(activeCounts),
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Ref.get(canaryRefused).pipe(
                  Effect.map((refused) =>
                    makeCanaryProjection({
                      threadId,
                      instanceId: codex,
                      previousRunId: firstScheduled.latestRunId!,
                      canaryRunId: RunId.make("run:canary-refused"),
                      status: refused ? "failed" : "starting",
                      turnItems: refused
                        ? [
                            {
                              id: TurnItemId.make("err-canary-limit"),
                              threadId,
                              runId: RunId.make("run:canary-refused"),
                              nodeId: "root-2",
                              type: "error",
                              status: "failed",
                              ordinal: 1,
                              updatedAt: DateTime.makeUnsafe(PAST_RESET_MS + 2_000),
                              failure: {
                                class: "usage_limit",
                                message: "Usage limit reached",
                                code: "usage_limit",
                                retryable: true,
                                resetAt: FUTURE_RESET_AT,
                              },
                            },
                          ]
                        : [],
                    }),
                  ),
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "message.dispatch") {
                    yield* Ref.update(dispatched, (ids) => [...ids, command.threadId]);
                    yield* Ref.update(remaining, (all) =>
                      all.filter((candidate) => candidate.id !== command.threadId),
                    );
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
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

      // Sweep 1: dispatches only the first scheduled thread as the single-flight canary.
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [firstScheduled.id]);

      // Canary immediately fails with a usage_limit refusal and a fresh FUTURE_RESET_AT cooldown.
      yield* Ref.set(canaryRefused, true);
      yield* Ref.set(activeCounts, new Map());

      // Sweep 2 (mid-cooldown): second scheduled thread STILL has expired RESET_AT, yet MUST NOT resume during re-armed cooldown.
      yield* TestClock.adjust("5 seconds");
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [firstScheduled.id]);

      // Sweep 3 (still before FUTURE_RESET_AT): remains blocked.
      yield* TestClock.setTime(Date.parse(FUTURE_RESET_AT) - 10_000);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [firstScheduled.id]);

      // Sweep 4 (after FUTURE_RESET_AT expires): second scheduled thread is now allowed as the next single-flight canary.
      yield* TestClock.setTime(Date.parse(FUTURE_RESET_AT) + 5_000);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [firstScheduled.id, secondScheduled.id]);
    }),
);

it.effect(
  "resumes remaining eligible scheduled threads normally once the post-reset canary confirms provider health by completing or producing output",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const codex = ProviderInstanceId.make("codex");
      const codexProvider = makeProvider("codex", "codex", ["gpt-5.3-codex"]);
      const scheduledA = makeScheduledProjectCandidate("a", 0);
      const scheduledB = makeScheduledProjectCandidate("b", 1_000);
      const scheduledC = makeScheduledProjectCandidate("c", 2_000);

      const remaining = yield* Ref.make<
        ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>
      >([scheduledA, scheduledB, scheduledC]);
      const activeCounts = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
      const canaryStatus = yield* Ref.make<{
        readonly status: "running" | "completed";
        readonly turnItems: ReadonlyArray<Record<string, unknown>>;
      }>({ status: "running", turnItems: [] });
      const perSweepDispatched = yield* Ref.make<Array<string>>([]);

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([codexProvider]),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Ref.get(remaining),
              getActiveRunCountsByProviderInstanceId: () => Ref.get(activeCounts),
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Ref.get(canaryStatus).pipe(
                  Effect.map((state) =>
                    makeCanaryProjection({
                      threadId,
                      instanceId: codex,
                      previousRunId: scheduledA.latestRunId!,
                      canaryRunId: RunId.make("run:canary-a"),
                      status: state.status,
                      turnItems: state.turnItems,
                    }),
                  ),
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "message.dispatch") {
                    yield* Ref.update(perSweepDispatched, (ids) => [...ids, command.threadId]);
                    yield* Ref.update(remaining, (all) =>
                      all.filter((candidate) => candidate.id !== command.threadId),
                    );
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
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

      // Sweep 1: only canary scheduledA is dispatched.
      yield* sweep();
      assert.deepEqual(yield* Ref.get(perSweepDispatched), [scheduledA.id]);

      // Canary scheduledA is still running (1 active run) and emits assistant output -> confirms provider health!
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(activeCounts, new Map([["codex", 1]]));
      yield* Ref.set(canaryStatus, {
        status: "running",
        turnItems: [
          {
            id: TurnItemId.make("msg-canary-output"),
            threadId: scheduledA.id,
            runId: RunId.make("run:canary-a"),
            nodeId: "root-2",
            type: "assistant_message",
            status: "in_progress",
            ordinal: 1,
            text: "Checking the latest report now.",
            streaming: true,
            updatedAt: DateTime.makeUnsafe(PAST_RESET_MS + 4_000),
          },
        ],
      });

      // Sweep 2: provider health confirmed; with 1 active run and cap=2, scheduledB resumes immediately.
      yield* Ref.set(perSweepDispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(perSweepDispatched), [scheduledB.id]);

      // Sweep 3: scheduledA finishes (0 active runs) -> scheduledC resumes normally.
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(activeCounts, new Map());
      yield* Ref.set(canaryStatus, { status: "completed", turnItems: [] });
      yield* Ref.set(perSweepDispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(perSweepDispatched), [scheduledC.id]);
    }),
);

it.effect(
  "recovers single-flight without deadlocking when a post-reset canary aborts for a non-usage-limit reason",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const codex = ProviderInstanceId.make("codex");
      const codexProvider = makeProvider("codex", "codex", ["gpt-5.3-codex"]);
      const scheduledA = makeScheduledProjectCandidate("abort-a", 0);
      const scheduledB = makeScheduledProjectCandidate("abort-b", 1_000);
      const scheduledC = makeScheduledProjectCandidate("abort-c", 2_000);

      const remaining = yield* Ref.make<
        ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>
      >([scheduledA, scheduledB, scheduledC]);
      const dispatched = yield* Ref.make<Array<string>>([]);

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([codexProvider]),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Ref.get(remaining),
              getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  makeCanaryProjection({
                    threadId,
                    instanceId: codex,
                    previousRunId: RunId.make(`run:${threadId}`),
                    canaryRunId: RunId.make(`canary:${threadId}`),
                    status: threadId === scheduledA.id ? "cancelled" : "completed",
                  }),
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "message.dispatch") {
                    yield* Ref.update(dispatched, (ids) => [...ids, command.threadId]);
                    yield* Ref.update(remaining, (all) =>
                      all.filter((candidate) => candidate.id !== command.threadId),
                    );
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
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

      // Sweep 1: scheduledA probes as canary.
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [scheduledA.id]);

      // Sweep 2: scheduledA was cancelled (neither healthy nor usage_limit) -> scheduledB probes single-flight (scheduledC stays deferred).
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(dispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [scheduledB.id]);

      // Sweep 3: scheduledB completed cleanly -> scheduledC resumes normally.
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(dispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [scheduledC.id]);
    }),
);

// Orchestrator.ts:4774-4810 accepts a limit resume it refuses (metadata event only, no run);
// Orchestrator.ts:10963-11040 then replays that receipt as success for the same commandId.
it.effect("REVIEW REPRO: a resume that starts no run wedges siblings on the instance", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(PAST_RESET_MS);
    const candidate = (
      id: string,
      offsetMs: number,
    ): ProjectionStore.ProjectionLimitRecoveryCandidate => {
      const threadId = ThreadId.make(id);
      const runId = RunId.make(`run:${id}`);
      const completedAt = DateTime.makeUnsafe(STOPPED_AT_MS + offsetMs);
      return {
        id: threadId,
        status: "failed",
        lastErrorClass: "usage_limit",
        usageLimitResetAt: RESET_AT,
        latestRunId: runId,
        latestRunCompletedAt: completedAt,
        updatedAt: completedAt,
        archivedAt: null,
        settledOverride: null,
        pendingRuntimeRequest: null,
        limitRecovery: { runId, resetAt: RESET_AT, autoResume: true },
        snoozedUntil: null,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.3-codex" },
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        origin: "scheduled",
        createdBy: "system",
        creationSource: "server",
      };
    };
    const stuck = candidate("thread:stuck", 0);
    const sibling = candidate("thread:sibling", 1_000);
    const dispatched = yield* Ref.make<Array<Array<string>>>([]);
    const tick = yield* Ref.make<Array<string>>([]);
    const sweep = yield* makeSweep.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () => Effect.succeed([stuck, sibling]),
            getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
            getRecoveryThreadIds: () => Effect.succeed([]),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadRecords: (threadId) =>
              Effect.succeed({
                thread: {
                  id: threadId,
                  archivedAt: null,
                  deletedAt: null,
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  modelSelection: {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-5.3-codex",
                  },
                  limitRecovery: null,
                },
                runs: [
                  {
                    id: RunId.make(`run:${threadId}`),
                    status: "failed",
                    ordinal: 1,
                    rootNodeId: "root",
                    completedAt: DateTime.makeUnsafe(STOPPED_AT_MS),
                  },
                ],
                turnItems: [],
                providerSessions: [],
              } as never),
            dispatch: (command) =>
              Effect.gen(function* () {
                if (command.type === "message.dispatch") {
                  yield* Ref.update(tick, (ids) => [...ids, command.threadId]);
                }
                return { sequence: 1, storedEvents: [] };
              }),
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
    for (let i = 0; i < 6; i++) {
      yield* Ref.set(tick, []);
      yield* sweep();
      const ids = yield* Ref.get(tick);
      yield* Ref.update(dispatched, (all) => [...all, ids]);
    }
    const all = yield* Ref.get(dispatched);
    assert.isTrue(
      all.flat().includes(sibling.id),
      `sibling never resumed in 6 sweeps: ${all.map((ids) => `[${ids.join(",")}]`).join(", ")}`,
    );
  }),
);

it.effect(
  "skips a decider-refused metadata-only resume without consuming the canary slot and lets healthy siblings advance",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const codex = ProviderInstanceId.make("codex");
      const codexProvider = makeProvider("codex", "codex", ["gpt-5.3-codex"]);
      const refused = makeScheduledProjectCandidate("refused-meta", 0);
      const siblingA = makeScheduledProjectCandidate("sibling-a", 1_000);
      const siblingB = makeScheduledProjectCandidate("sibling-b", 2_000);

      const remaining = yield* Ref.make<
        ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>
      >([refused, siblingA, siblingB]);
      const perSweepDispatched = yield* Ref.make<Array<string>>([]);

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([codexProvider]),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Ref.get(remaining),
              getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  makeCanaryProjection({
                    threadId,
                    instanceId: codex,
                    previousRunId: RunId.make(`run:${threadId}`),
                    canaryRunId: RunId.make(`canary:${threadId}`),
                    status: "completed",
                  }),
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "message.dispatch") {
                    yield* Ref.update(perSweepDispatched, (ids) => [...ids, command.threadId]);
                    if (command.threadId === refused.id) {
                      // Simulates Orchestrator.ts:4774-4810 metadata-only refusal (no run created).
                      return {
                        sequence: 1,
                        storedEvents: [{ event: { type: "thread.metadata-updated" } }],
                      } as never;
                    }
                    yield* Ref.update(remaining, (all) =>
                      all.filter((candidate) => candidate.id !== command.threadId),
                    );
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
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

      // Sweep 1: refused returns metadata-only (no run), so siblingA immediately probes single-flight
      // in the same sweep while siblingB stays deferred.
      yield* sweep();
      assert.deepEqual(yield* Ref.get(perSweepDispatched), [refused.id, siblingA.id]);

      // Sweep 2: siblingA completes and confirms provider health; refused is NOT re-dispatched and
      // siblingB resumes normally.
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(perSweepDispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(perSweepDispatched), [siblingB.id]);
    }),
);

it.effect(
  "releases a hung in-flight canary once POST_RESET_CANARY_MAX_AGE_MS elapses even when projection reads succeed",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const codex = ProviderInstanceId.make("codex");
      const codexProvider = makeProvider("codex", "codex", ["gpt-5.3-codex"]);
      const hungA = makeScheduledProjectCandidate("hung-a", 0);
      const siblingB = makeScheduledProjectCandidate("hung-sibling-b", 1_000);
      const siblingC = makeScheduledProjectCandidate("hung-sibling-c", 2_000);
      const queuedThreadId = ThreadId.make("queued-after-hung-canary");

      const remaining = yield* Ref.make<
        ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>
      >([hungA, siblingB, siblingC]);
      const activeCounts = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
      const dispatched = yield* Ref.make<Array<string>>([]);
      const queuedResumed = yield* Ref.make<Array<string>>([]);

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([codexProvider]),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Ref.get(remaining),
              getActiveRunCountsByProviderInstanceId: () => Ref.get(activeCounts),
              getRecoveryThreadIds: () => Effect.succeed([queuedThreadId]),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) => {
                if (threadId === queuedThreadId) {
                  return Effect.succeed({
                    thread: {
                      id: queuedThreadId,
                      archivedAt: null,
                      deletedAt: null,
                      providerInstanceId: codex,
                      modelSelection: { instanceId: codex, model: "gpt-5.3-codex" },
                      limitRecovery: null,
                    },
                    runs: [
                      {
                        id: RunId.make("run:queued-failed"),
                        status: "failed",
                        ordinal: 1,
                        rootNodeId: "root",
                        completedAt: DateTime.makeUnsafe(STOPPED_AT_MS),
                      },
                      { id: RunId.make("run:queued-next"), status: "queued", ordinal: 2 },
                    ],
                    turnItems: [
                      {
                        id: TurnItemId.make("err-queued-limit"),
                        runId: RunId.make("run:queued-failed"),
                        nodeId: "root",
                        type: "error",
                        status: "failed",
                        ordinal: 1,
                        updatedAt: DateTime.makeUnsafe(STOPPED_AT_MS),
                        failure: {
                          class: "usage_limit",
                          message: "Usage limit reached",
                          code: "usage_limit",
                          retryable: true,
                          resetAt: RESET_AT,
                        },
                      },
                    ],
                    providerSessions: [],
                  } as never);
                }
                // Projection reads succeed on every sweep: hungA stays running with zero output forever;
                // siblingB completes cleanly once probed.
                return Effect.succeed(
                  makeCanaryProjection({
                    threadId,
                    instanceId: codex,
                    previousRunId: RunId.make(`run:${threadId}`),
                    canaryRunId: RunId.make(`canary:${threadId}`),
                    status: threadId === hungA.id ? "running" : "completed",
                    turnItems: [],
                  }),
                );
              },
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "message.dispatch") {
                    yield* Ref.update(dispatched, (ids) => [...ids, command.threadId]);
                    // Keep hungA in activeCounts (1 hung run still open) and remove sibling once dispatched.
                    if (command.threadId !== hungA.id) {
                      yield* Ref.update(remaining, (all) =>
                        all.filter((candidate) => candidate.id !== command.threadId),
                      );
                    }
                    yield* Ref.set(activeCounts, new Map([["codex", 1]]));
                  } else if (command.type === "queue.resume") {
                    yield* Ref.update(queuedResumed, (ids) => [...ids, command.threadId]);
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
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

      // Sweep 1 (t = 0): hungA probes as single-flight canary; siblingB, siblingC, and queuedThread stay gated.
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [hungA.id]);
      assert.deepEqual(yield* Ref.get(queuedResumed), []);

      // Sweep 2 (t = maxAge - 1s): projection read succeeds with status="running" and zero output;
      // still below POST_RESET_CANARY_MAX_AGE_MS so siblings and queued release stay blocked.
      yield* TestClock.setTime(PAST_RESET_MS + POST_RESET_CANARY_MAX_AGE_MS - 1_000);
      yield* Ref.set(dispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), []);
      assert.deepEqual(yield* Ref.get(queuedResumed), []);

      // Sweep 3 (t = maxAge): projection read still succeeds with status="running" and zero output,
      // and hungA is still in candidates & activeCounts=1. Max-age guard releases the hung canary,
      // skips hungA (so it is not re-picked), and lets siblingB probe single-flight while siblingC stays deferred.
      yield* TestClock.setTime(PAST_RESET_MS + POST_RESET_CANARY_MAX_AGE_MS);
      yield* Ref.set(dispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [siblingB.id]);
      assert.deepEqual(yield* Ref.get(queuedResumed), []);

      // Sweep 4: siblingB completes cleanly -> confirms provider health; siblingC resumes and queuedThread unblocks.
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(activeCounts, new Map());
      yield* Ref.set(dispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [siblingC.id]);
      assert.deepEqual(yield* Ref.get(queuedResumed), [queuedThreadId]);
    }),
);

it.effect(
  "defers failover moves onto a target scope with an in-flight post-reset canary or re-armed cooldown and retries without 60s cooldown once confirmed",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const codex = ProviderInstanceId.make("codex");
      const claude1 = ProviderInstanceId.make("claude-1");
      const codexProvider = makeProvider("codex", "codex", ["gpt-5.3-codex"]);
      const claudeProvider = makeProvider("claude-1", "claudeAgent", ["claude-opus-4-6"]);

      const claudeCanary1 = makeScheduledProjectCandidate("claude-canary-1", 0, {
        modelSelection: { instanceId: claude1, model: "claude-opus-4-6" },
      });
      const claudeCanary2 = makeScheduledProjectCandidate("claude-canary-2", 1_000, {
        modelSelection: { instanceId: claude1, model: "claude-opus-4-6" },
      });
      const codexFailover = makeCandidate("thread:codex-failover", {
        usageLimitResetAt: FUTURE_RESET_AT,
        limitRecovery: {
          runId: RunId.make("run:thread:codex-failover"),
          resetAt: FUTURE_RESET_AT,
          autoResume: true,
        },
        modelSelection: { instanceId: codex, model: "gpt-5.3-codex" },
      });

      const remaining = yield* Ref.make<
        ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>
      >([claudeCanary1, claudeCanary2, codexFailover]);
      const claudeCanary1Refused = yield* Ref.make(false);
      const claudeCanary2Confirmed = yield* Ref.make(false);
      const dispatched = yield* Ref.make<
        Array<{ readonly type: string; readonly threadId: string }>
      >([]);
      const rearmedResetAt = "2026-12-21T08:00:00.000Z";

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([codexProvider, claudeProvider]),
            }),
            Layer.mock(RoutingService.RoutingService)({
              failoverTarget: () =>
                Effect.succeed({
                  selection: { instanceId: claude1, model: "claude-opus-4-6" },
                } as never),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Ref.get(remaining),
              getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Effect.gen(function* () {
                  if (threadId === claudeCanary1.id) {
                    const refused = yield* Ref.get(claudeCanary1Refused);
                    return makeCanaryProjection({
                      threadId,
                      instanceId: claude1,
                      previousRunId: claudeCanary1.latestRunId!,
                      canaryRunId: RunId.make("run:claude-canary-1-probe"),
                      status: refused ? "failed" : "running",
                      turnItems: refused
                        ? [
                            {
                              id: TurnItemId.make("err-claude-canary-1"),
                              threadId,
                              runId: RunId.make("run:claude-canary-1-probe"),
                              nodeId: "root-2",
                              type: "error",
                              status: "failed",
                              ordinal: 1,
                              updatedAt: DateTime.makeUnsafe(PAST_RESET_MS + 2_000),
                              failure: {
                                class: "usage_limit",
                                message: "Usage limit reached",
                                code: "usage_limit",
                                retryable: true,
                                resetAt: rearmedResetAt,
                              },
                            },
                          ]
                        : [],
                    });
                  }
                  const confirmed = yield* Ref.get(claudeCanary2Confirmed);
                  return makeCanaryProjection({
                    threadId,
                    instanceId: claude1,
                    previousRunId: claudeCanary2.latestRunId!,
                    canaryRunId: RunId.make("run:claude-canary-2-probe"),
                    status: confirmed ? "completed" : "running",
                  });
                }),
              dispatch: (command) =>
                Effect.gen(function* () {
                  yield* Ref.update(dispatched, (all) => [
                    ...all,
                    { type: command.type, threadId: "threadId" in command ? command.threadId : "" },
                  ]);
                  if (command.type === "message.dispatch") {
                    yield* Ref.update(remaining, (all) =>
                      all.filter((candidate) => candidate.id !== command.threadId),
                    );
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                autoPilotFailover: true,
                autoResumeLimitedThreads: true,
                autoPilotAccounts: {
                  "claude-1": { use: true },
                },
              }),
            }),
          ),
        ),
      );

      // Sweep 1: claudeCanary1 launches as single-flight canary on claude-1:claude-opus-4-6.
      // codexFailover targeting claude-1:claude-opus-4-6 MUST defer without moving.
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [
        { type: "message.dispatch", threadId: claudeCanary1.id },
      ]);

      // Sweep 2 (+5s): claudeCanary1 hits usage_limit and re-arms cooldown on claude-1.
      // codexFailover remains deferred by the target's re-armed cooldown.
      yield* Ref.set(claudeCanary1Refused, true);
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(dispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), []);

      // Sweep 3 (after rearmedResetAt): claudeCanary2 probes single-flight; codexFailover still defers.
      yield* TestClock.setTime(Date.parse(rearmedResetAt) + 5_000);
      yield* Ref.set(dispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [
        { type: "message.dispatch", threadId: claudeCanary2.id },
      ]);

      // Sweep 4 (+5s — well under the 60s failover retry cooldown): claudeCanary2 confirms health,
      // so codexFailover moves immediately without waiting 60s.
      yield* Ref.set(claudeCanary2Confirmed, true);
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(dispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [
        { type: "provider.switch", threadId: codexFailover.id },
        { type: "message.dispatch", threadId: codexFailover.id },
      ]);
    }),
);

it.effect(
  "gates failover moves onto an unconfirmed post-reset target behind a single-flight canary and holds sibling failovers until confirmed",
  () =>
    Effect.gen(function* () {
      const holdResetAt = "2026-12-21T07:23:09.000Z";
      yield* TestClock.setTime(STOPPED_AT_MS + 10_000);
      const codex = ProviderInstanceId.make("codex");
      const claude1 = ProviderInstanceId.make("claude-1");
      const codexProvider = makeProvider("codex", "codex", ["gpt-5.3-codex"]);
      const claudeProvider = makeProvider("claude-1", "claudeAgent", ["claude-opus-4-6"]);

      const moveA = makeCandidate("thread:move-a", {
        usageLimitResetAt: FUTURE_RESET_AT,
        latestRunCompletedAt: DateTime.makeUnsafe(STOPPED_AT_MS),
        limitRecovery: {
          runId: RunId.make("run:thread:move-a"),
          resetAt: FUTURE_RESET_AT,
          autoResume: true,
        },
        modelSelection: { instanceId: codex, model: "gpt-5.3-codex" },
      });
      const moveB = makeCandidate("thread:move-b", {
        usageLimitResetAt: FUTURE_RESET_AT,
        latestRunCompletedAt: DateTime.makeUnsafe(STOPPED_AT_MS + 1_000),
        limitRecovery: {
          runId: RunId.make("run:thread:move-b"),
          resetAt: FUTURE_RESET_AT,
          autoResume: true,
        },
        modelSelection: { instanceId: codex, model: "gpt-5.3-codex" },
      });

      const remaining = yield* Ref.make<
        ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>
      >([moveA, moveB]);
      const moveAConfirmed = yield* Ref.make(false);
      const movedThreads = yield* Ref.make<Array<string>>([]);

      const quotaLayer = ProviderQuotaStore.layer.pipe(Layer.provide(KeyValueStore.layerMemory));
      const quotaService = yield* ProviderQuotaStore.ProviderQuotaStore.pipe(
        Effect.provide(quotaLayer),
      );
      yield* quotaService.record(claude1, holdResetAt, claudeProvider).pipe(Effect.orDie);

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(ProviderQuotaStore.ProviderQuotaStore, quotaService),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([codexProvider, claudeProvider]),
            }),
            Layer.mock(RoutingService.RoutingService)({
              failoverTarget: () =>
                Effect.succeed({
                  selection: { instanceId: claude1, model: "claude-opus-4-6" },
                } as never),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Ref.get(remaining),
              getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Ref.get(moveAConfirmed).pipe(
                  Effect.map((confirmed) =>
                    makeCanaryProjection({
                      threadId,
                      instanceId: claude1,
                      previousRunId: moveA.latestRunId!,
                      canaryRunId: RunId.make("run:move-a-probe"),
                      status: confirmed ? "completed" : "running",
                    }),
                  ),
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "message.dispatch") {
                    yield* Ref.update(movedThreads, (ids) => [...ids, command.threadId]);
                    yield* Ref.update(remaining, (all) =>
                      all.filter((candidate) => candidate.id !== command.threadId),
                    );
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                autoPilotFailover: true,
                autoResumeLimitedThreads: true,
                autoPilotAccounts: {
                  "claude-1": { use: true },
                },
              }),
            }),
          ),
        ),
      );

      // Sweep 1: claude-1 has an active quota hold -> neither moves, and claude-1 is marked unconfirmed.
      yield* sweep();
      assert.deepEqual(yield* Ref.get(movedThreads), []);

      // Sweep 2 (after claude-1 hold expires): ONLY moveA moves as single-flight canary; moveB defers.
      yield* TestClock.setTime(PAST_RESET_MS);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(movedThreads), [moveA.id]);

      // Sweep 3 (+5s, moveA still running with zero output): moveB stays deferred.
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(movedThreads, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(movedThreads), []);

      // Sweep 4 (+5s, still < 60s): moveA confirms health -> moveB moves immediately.
      yield* Ref.set(moveAConfirmed, true);
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(movedThreads, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(movedThreads), [moveB.id]);
    }),
);

it.effect(
  "tracks post-reset canary confirmation and model-scoped cooldowns per (instanceId, model) without letting one model ungate a separate exhausted model on the same instance",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const claude2 = ProviderInstanceId.make("claude-2");
      const claude2Provider = makeProvider("claude-2", "claudeAgent", [
        "claude-opus-4-6",
        "claude-fable-5-2",
      ]);

      const opusA = makeScheduledProjectCandidate("opus-a", 0, {
        modelSelection: { instanceId: claude2, model: "claude-opus-4-6" },
      });
      const opusB = makeScheduledProjectCandidate("opus-b", 1_000, {
        modelSelection: { instanceId: claude2, model: "claude-opus-4-6" },
      });
      const opusC = makeScheduledProjectCandidate("opus-c", 2_000, {
        modelSelection: { instanceId: claude2, model: "claude-opus-4-6" },
      });
      const fableA = makeScheduledProjectCandidate("fable-a", 3_000, {
        modelSelection: { instanceId: claude2, model: "claude-fable-5-2" },
      });
      const fableB = makeScheduledProjectCandidate("fable-b", 4_000, {
        modelSelection: { instanceId: claude2, model: "claude-fable-5-2" },
      });
      const fableC = makeScheduledProjectCandidate("fable-c", 5_000, {
        modelSelection: { instanceId: claude2, model: "claude-fable-5-2" },
      });

      const remaining = yield* Ref.make<
        ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>
      >([opusA, opusB, opusC, fableA, fableB, fableC]);
      const fableBConfirmed = yield* Ref.make(false);
      const dispatched = yield* Ref.make<Array<string>>([]);

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([claude2Provider]),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Ref.get(remaining),
              getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Effect.gen(function* () {
                  if (threadId === fableA.id) {
                    return makeCanaryProjection({
                      threadId,
                      instanceId: claude2,
                      previousRunId: fableA.latestRunId!,
                      canaryRunId: RunId.make("run:fable-a-probe"),
                      status: "failed",
                      turnItems: [
                        {
                          id: TurnItemId.make("err-fable-scope"),
                          threadId,
                          runId: RunId.make("run:fable-a-probe"),
                          nodeId: "root-2",
                          type: "error",
                          status: "failed",
                          ordinal: 1,
                          updatedAt: DateTime.makeUnsafe(PAST_RESET_MS + 2_000),
                          failure: {
                            class: "usage_limit",
                            message: "Fable quota exceeded",
                            code: "usage_limit",
                            retryable: true,
                            resetAt: FUTURE_RESET_AT,
                            limitScope: ["fable"],
                          },
                        },
                      ],
                    });
                  }
                  if (threadId === fableB.id) {
                    const confirmed = yield* Ref.get(fableBConfirmed);
                    return makeCanaryProjection({
                      threadId,
                      instanceId: claude2,
                      previousRunId: fableB.latestRunId!,
                      canaryRunId: RunId.make("run:fable-b-probe"),
                      status: confirmed ? "completed" : "running",
                    });
                  }
                  return makeCanaryProjection({
                    threadId,
                    instanceId: claude2,
                    previousRunId: RunId.make(`run:${threadId}`),
                    canaryRunId: RunId.make(`canary:${threadId}`),
                    status: "completed",
                  });
                }),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "message.dispatch") {
                    yield* Ref.update(dispatched, (ids) => [...ids, command.threadId]);
                    yield* Ref.update(remaining, (all) =>
                      all.filter((candidate) => candidate.id !== command.threadId),
                    );
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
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

      // Sweep 1: opusA probes for claude-2:claude-opus-4-6, fableA probes for claude-2:claude-fable-5-2;
      // siblings opusB/opusC and fableB/fableC remain held behind their respective model canaries.
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [opusA.id, fableA.id]);

      // Sweep 2 (+5s): opusA confirms, while fableA hits a model-scoped ["fable"] usage_limit.
      // opusB and opusC resume on claude-opus-4-6 (cap=2), while fableB/fableC stay blocked.
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(dispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [opusB.id, opusC.id]);

      // Sweep 3 (still before FUTURE_RESET_AT): opus confirmation MUST NOT have cleared ["fable"] cooldown.
      yield* TestClock.setTime(Date.parse(FUTURE_RESET_AT) - 10_000);
      yield* Ref.set(dispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), []);

      // Sweep 4 (after FUTURE_RESET_AT expires): fableB probes single-flight while fableC stays held
      // (proving opus's earlier confirmation did NOT ungate claude-2:claude-fable-5-2).
      yield* TestClock.setTime(Date.parse(FUTURE_RESET_AT) + 5_000);
      yield* Ref.set(dispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [fableB.id]);

      // Sweep 5 (+5s): fableB confirms -> fableC resumes normally.
      yield* Ref.set(fableBConfirmed, true);
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(dispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [fableC.id]);
    }),
);

it.effect(
  "invalidates all model scopes on an instance when a canary hits an account-wide usage_limit refusal",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const claude2 = ProviderInstanceId.make("claude-2");
      const claude2Provider = makeProvider("claude-2", "claudeAgent", [
        "claude-opus-4-6",
        "claude-fable-5-2",
      ]);

      const opusA = makeScheduledProjectCandidate("acct-opus-a", 0, {
        modelSelection: { instanceId: claude2, model: "claude-opus-4-6" },
      });
      const fableA = makeScheduledProjectCandidate("acct-fable-a", 1_000, {
        modelSelection: { instanceId: claude2, model: "claude-fable-5-2" },
      });
      const opusB = makeScheduledProjectCandidate("acct-opus-b", 2_000, {
        modelSelection: { instanceId: claude2, model: "claude-opus-4-6" },
      });
      const opusC = makeScheduledProjectCandidate("acct-opus-c", 3_000, {
        modelSelection: { instanceId: claude2, model: "claude-opus-4-6" },
      });

      const remaining = yield* Ref.make<
        ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>
      >([opusA, fableA]);
      const opusBConfirmed = yield* Ref.make(false);
      const dispatched = yield* Ref.make<Array<string>>([]);

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([claude2Provider]),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Ref.get(remaining),
              getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
              getRecoveryThreadIds: () => Effect.succeed([]),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Effect.gen(function* () {
                  if (threadId === fableA.id) {
                    return makeCanaryProjection({
                      threadId,
                      instanceId: claude2,
                      previousRunId: fableA.latestRunId!,
                      canaryRunId: RunId.make("run:acct-fable-a-probe"),
                      status: "failed",
                      turnItems: [
                        {
                          id: TurnItemId.make("err-acct-wide"),
                          threadId,
                          runId: RunId.make("run:acct-fable-a-probe"),
                          nodeId: "root-2",
                          type: "error",
                          status: "failed",
                          ordinal: 1,
                          updatedAt: DateTime.makeUnsafe(PAST_RESET_MS + 2_000),
                          failure: {
                            class: "usage_limit",
                            message: "Account-wide usage limit reached",
                            code: "usage_limit",
                            retryable: true,
                            resetAt: FUTURE_RESET_AT,
                          },
                        },
                      ],
                    });
                  }
                  if (threadId === opusB.id) {
                    const confirmed = yield* Ref.get(opusBConfirmed);
                    return makeCanaryProjection({
                      threadId,
                      instanceId: claude2,
                      previousRunId: opusB.latestRunId!,
                      canaryRunId: RunId.make("run:acct-opus-b-probe"),
                      status: confirmed ? "completed" : "running",
                    });
                  }
                  return makeCanaryProjection({
                    threadId,
                    instanceId: claude2,
                    previousRunId: opusA.latestRunId!,
                    canaryRunId: RunId.make("run:acct-opus-a-probe"),
                    status: "completed",
                  });
                }),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "message.dispatch") {
                    yield* Ref.update(dispatched, (ids) => [...ids, command.threadId]);
                    yield* Ref.update(remaining, (all) =>
                      all.filter((candidate) => candidate.id !== command.threadId),
                    );
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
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

      // Sweep 1: both opusA and fableA launch single-flight canaries on their respective models.
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [opusA.id, fableA.id]);

      // Sweep 2: opusA confirms, then fableA reconciles as an ACCOUNT-WIDE usage_limit refusal
      // (no limitScope). Subsequent opusB and opusC MUST be blocked by the account-wide cooldown.
      yield* Ref.set(remaining, [opusB, opusC]);
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(dispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), []);

      // Sweep 3 (after FUTURE_RESET_AT expires): opus's prior confirmation was invalidated, so
      // ONLY opusB probes single-flight while opusC stays held.
      yield* TestClock.setTime(Date.parse(FUTURE_RESET_AT) + 5_000);
      yield* Ref.set(dispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [opusB.id]);

      // Sweep 4 (+5s): opusB confirms -> opusC resumes normally.
      yield* Ref.set(opusBConfirmed, true);
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(dispatched, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [opusC.id]);
    }),
);

it.effect(
  "holds queued sibling threads on an unconfirmed (instanceId, model) scope across aborted and still-limited canaries instead of flooding on the next sweep",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const codex = ProviderInstanceId.make("codex");
      const codexProvider = makeProvider("codex", "codex", ["gpt-5.3-codex", "gpt-5.4-codex"]);
      const loop1Abort = makeScheduledProjectCandidate("loop1-abort", 0, {
        modelSelection: { instanceId: codex, model: "gpt-5.3-codex" },
      });

      const queuedA = ThreadId.make("queued-sibling-a");
      const queuedB = ThreadId.make("queued-sibling-b");
      const queuedC = ThreadId.make("queued-sibling-c");
      const otherModelQueued = ThreadId.make("queued-other-model");

      const makeQueuedThreadProjection = (input: {
        readonly threadId: ThreadId;
        readonly model: string;
        readonly headRunStatus: "queued" | "running" | "completed" | "failed";
        readonly headRunItems?: ReadonlyArray<Record<string, unknown>>;
        readonly trailingQueuedRun?: boolean;
      }) => ({
        thread: {
          id: input.threadId,
          archivedAt: null,
          deletedAt: null,
          providerInstanceId: codex,
          modelSelection: { instanceId: codex, model: input.model },
          limitRecovery: null,
          updatedAt: DateTime.makeUnsafe(STOPPED_AT_MS),
        },
        runs: [
          {
            id: RunId.make(`run:${input.threadId}:failed`),
            status: "failed",
            ordinal: 1,
            rootNodeId: "root",
            completedAt: DateTime.makeUnsafe(STOPPED_AT_MS),
          },
          {
            id: RunId.make(`run:${input.threadId}:head`),
            status: input.headRunStatus,
            ordinal: 2,
            rootNodeId: "root-2",
          },
          ...(input.trailingQueuedRun
            ? [
                {
                  id: RunId.make(`run:${input.threadId}:tail`),
                  status: "queued",
                  ordinal: 3,
                  rootNodeId: "root-3",
                },
              ]
            : []),
        ],
        turnItems: [
          {
            id: TurnItemId.make(`err:${input.threadId}:failed`),
            runId: RunId.make(`run:${input.threadId}:failed`),
            nodeId: "root",
            type: "error",
            status: "failed",
            ordinal: 1,
            updatedAt: DateTime.makeUnsafe(STOPPED_AT_MS),
            failure: {
              class: "usage_limit",
              message: "Usage limit reached",
              code: "usage_limit",
              retryable: true,
              resetAt: RESET_AT,
            },
          },
          ...(input.headRunItems ?? []),
        ],
        providerSessions: [],
      });

      const remainingCandidates = yield* Ref.make<
        ReadonlyArray<ProjectionStore.ProjectionLimitRecoveryCandidate>
      >([loop1Abort]);
      const queuedIds = yield* Ref.make<ReadonlyArray<ThreadId>>([
        queuedA,
        queuedB,
        queuedC,
        otherModelQueued,
      ]);
      const queuedAState = yield* Ref.make<"queued" | "running" | "usage_limit">("queued");
      const queuedBState = yield* Ref.make<"queued" | "running" | "completed">("queued");
      const otherModelState = yield* Ref.make<"queued" | "completed">("queued");
      const dispatched = yield* Ref.make<Array<string>>([]);
      const queuedResumed = yield* Ref.make<Array<string>>([]);

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([codexProvider]),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Ref.get(remainingCandidates),
              getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
              getRecoveryThreadIds: () => Ref.get(queuedIds),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Effect.gen(function* () {
                  if (threadId === loop1Abort.id) {
                    return makeCanaryProjection({
                      threadId,
                      instanceId: codex,
                      previousRunId: loop1Abort.latestRunId!,
                      canaryRunId: RunId.make("run:loop1-abort-probe"),
                      status: "cancelled",
                    });
                  }
                  if (threadId === otherModelQueued) {
                    const state = yield* Ref.get(otherModelState);
                    return makeQueuedThreadProjection({
                      threadId,
                      model: "gpt-5.4-codex",
                      headRunStatus: state,
                    }) as never;
                  }
                  if (threadId === queuedA) {
                    const state = yield* Ref.get(queuedAState);
                    return makeQueuedThreadProjection({
                      threadId,
                      model: "gpt-5.3-codex",
                      headRunStatus:
                        state === "usage_limit"
                          ? "failed"
                          : state === "running"
                            ? "running"
                            : "queued",
                      trailingQueuedRun: true,
                      headRunItems:
                        state === "usage_limit"
                          ? [
                              {
                                id: TurnItemId.make("err-queued-a-limit"),
                                threadId,
                                runId: RunId.make(`run:${queuedA}:head`),
                                nodeId: "root-2",
                                type: "error",
                                status: "failed",
                                ordinal: 1,
                                updatedAt: DateTime.makeUnsafe(PAST_RESET_MS + 10_000),
                                failure: {
                                  class: "usage_limit",
                                  message: "Still rate-limited",
                                  code: "usage_limit",
                                  retryable: true,
                                  resetAt: FUTURE_RESET_AT,
                                },
                              },
                            ]
                          : [],
                    }) as never;
                  }
                  if (threadId === queuedB) {
                    const state = yield* Ref.get(queuedBState);
                    return makeQueuedThreadProjection({
                      threadId,
                      model: "gpt-5.3-codex",
                      headRunStatus: state,
                      trailingQueuedRun: true,
                    }) as never;
                  }
                  return makeQueuedThreadProjection({
                    threadId,
                    model: "gpt-5.3-codex",
                    headRunStatus: "queued",
                  }) as never;
                }),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "message.dispatch") {
                    yield* Ref.update(dispatched, (ids) => [...ids, command.threadId]);
                    yield* Ref.update(remainingCandidates, (all) =>
                      all.filter((candidate) => candidate.id !== command.threadId),
                    );
                  } else if (command.type === "queue.resume") {
                    yield* Ref.update(queuedResumed, (ids) => [...ids, command.threadId]);
                    if (command.threadId === otherModelQueued) {
                      yield* Ref.set(otherModelState, "completed");
                      yield* Ref.update(queuedIds, (ids) =>
                        ids.filter((id) => id !== otherModelQueued),
                      );
                    } else if (command.threadId === queuedA) {
                      yield* Ref.set(queuedAState, "running");
                    } else if (command.threadId === queuedB) {
                      yield* Ref.set(queuedBState, "running");
                    } else if (command.threadId === queuedC) {
                      yield* Ref.update(queuedIds, (ids) => ids.filter((id) => id !== queuedC));
                    }
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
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

      // Sweep 1: loop1Abort probes codex:gpt-5.3-codex; otherModelQueued probes its separate
      // codex:gpt-5.4-codex scope. Queued siblings on gpt-5.3-codex all stay held.
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [loop1Abort.id]);
      assert.deepEqual(yield* Ref.get(queuedResumed), [otherModelQueued]);

      // Sweep 2 (+5s): loop1Abort reconciled as cancelled (aborted). Recovery for codex:gpt-5.3-codex
      // is STILL unconfirmed -> ONLY queuedA probes single-flight; queuedB and queuedC DO NOT flood.
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(dispatched, []);
      yield* Ref.set(queuedResumed, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(queuedResumed), [queuedA]);

      // Sweep 3 (+5s): queuedA's resumed head run is still running with zero output -> queuedB/C stay held.
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(queuedResumed, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(queuedResumed), []);

      // Sweep 4 (+5s): queuedA fails with usage_limit -> re-arms cooldown; queuedB/C stay held.
      yield* Ref.set(queuedAState, "usage_limit");
      yield* Ref.update(queuedIds, (ids) => ids.filter((id) => id !== queuedA));
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(queuedResumed, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(queuedResumed), []);

      // Sweep 5 (after FUTURE_RESET_AT expires): ONLY queuedB probes single-flight; queuedC stays held.
      yield* TestClock.setTime(Date.parse(FUTURE_RESET_AT) + 5_000);
      yield* Ref.set(queuedResumed, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(queuedResumed), [queuedB]);

      // Sweep 6 (+5s): queuedB's head run completes (even with trailing queued run ordinal=3 still queued) ->
      // confirms codex:gpt-5.3-codex health and releases queuedC.
      yield* Ref.set(queuedBState, "completed");
      yield* Ref.update(queuedIds, (ids) => ids.filter((id) => id !== queuedB));
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(queuedResumed, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(queuedResumed), [queuedC]);
    }),
);

it.effect(
  "holds queued sibling threads behind a single-flight probe when a Loop 1 canary is refused metadata-only",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(PAST_RESET_MS);
      const codex = ProviderInstanceId.make("codex");
      const codexProvider = makeProvider("codex", "codex", ["gpt-5.3-codex"]);
      const refusedLoop1 = makeScheduledProjectCandidate("refused-loop1-queued", 0);
      const queuedA = ThreadId.make("queued-after-refused-a");
      const queuedB = ThreadId.make("queued-after-refused-b");

      const queuedAConfirmed = yield* Ref.make(false);
      const queuedIds = yield* Ref.make<ReadonlyArray<ThreadId>>([queuedA, queuedB]);
      const dispatched = yield* Ref.make<Array<string>>([]);
      const queuedResumed = yield* Ref.make<Array<string>>([]);

      const sweep = yield* makeSweep.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([codexProvider]),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitRecoveryCandidates: () => Effect.succeed([refusedLoop1]),
              getActiveRunCountsByProviderInstanceId: () => Effect.succeed(new Map()),
              getRecoveryThreadIds: () => Ref.get(queuedIds),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Ref.get(queuedAConfirmed).pipe(
                  Effect.map((confirmed) => ({
                    thread: {
                      id: threadId,
                      archivedAt: null,
                      deletedAt: null,
                      providerInstanceId: codex,
                      modelSelection: { instanceId: codex, model: "gpt-5.3-codex" },
                      limitRecovery: null,
                      updatedAt: DateTime.makeUnsafe(STOPPED_AT_MS),
                    },
                    runs: [
                      {
                        id: RunId.make(`run:${threadId}:failed`),
                        status: "failed",
                        ordinal: 1,
                        rootNodeId: "root",
                        completedAt: DateTime.makeUnsafe(STOPPED_AT_MS),
                      },
                      {
                        id: RunId.make(`run:${threadId}:head`),
                        status: threadId === queuedA && confirmed ? "completed" : "queued",
                        ordinal: 2,
                        rootNodeId: "root-2",
                      },
                    ],
                    turnItems: [
                      {
                        id: TurnItemId.make(`err:${threadId}:failed`),
                        runId: RunId.make(`run:${threadId}:failed`),
                        nodeId: "root",
                        type: "error",
                        status: "failed",
                        ordinal: 1,
                        updatedAt: DateTime.makeUnsafe(STOPPED_AT_MS),
                        failure: {
                          class: "usage_limit",
                          message: "Usage limit reached",
                          code: "usage_limit",
                          retryable: true,
                          resetAt: RESET_AT,
                        },
                      },
                    ],
                    providerSessions: [],
                  })) as never,
                ),
              dispatch: (command) =>
                Effect.gen(function* () {
                  if (command.type === "message.dispatch") {
                    yield* Ref.update(dispatched, (ids) => [...ids, command.threadId]);
                    return {
                      sequence: 1,
                      storedEvents: [{ event: { type: "thread.metadata-updated" } }],
                    } as never;
                  }
                  if (command.type === "queue.resume") {
                    yield* Ref.update(queuedResumed, (ids) => [...ids, command.threadId]);
                    yield* Ref.update(queuedIds, (ids) =>
                      ids.filter((id) => id !== command.threadId),
                    );
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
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

      // Sweep 1: refusedLoop1 returns metadata-only refusal; scope stays unconfirmed, so ONLY queuedA
      // probes single-flight while queuedB remains held (no queued flood).
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), [refusedLoop1.id]);
      assert.deepEqual(yield* Ref.get(queuedResumed), [queuedA]);

      // Sweep 2 (+5s): queuedA completes -> confirms health; refusedLoop1 is NOT retried and queuedB releases.
      yield* Ref.set(queuedAConfirmed, true);
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(dispatched, []);
      yield* Ref.set(queuedResumed, []);
      yield* sweep();
      assert.deepEqual(yield* Ref.get(dispatched), []);
      assert.deepEqual(yield* Ref.get(queuedResumed), [queuedB]);
    }),
);
