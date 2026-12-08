import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  latestRootProviderFailure,
  threadErrorSummary,
  usageLimitBlockedRun,
  usageLimitResetPassed,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { CLAUDE_ACCOUNTS, isClaudeOnlyLane } from "../director/ClaudeOnlyLanes.ts";
import * as ProviderQuotaStore from "../provider/ProviderQuotaStore.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as RoutingService from "../routing/RoutingService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/** The persisted run and reset form the identity of one recovery opportunity. */
export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
  quotaClearedEarly = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (!autoResume && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume,
        snooze: snooze && !quotaClearedEarly && resetMs > nowMs,
      },
    };
  }
  const limitAutoSnoozed =
    quotaClearedEarly &&
    recovery.snooze === true &&
    thread.snoozedUntil != null &&
    DateTime.toEpochMillis(thread.snoozedUntil) === resetMs;
  if (
    !recovery.autoResume ||
    (!quotaClearedEarly && resetMs > nowMs) ||
    (!limitAutoSnoozed &&
      thread.snoozedUntil != null &&
      DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "server",
  };
}

/**
 * Messages queued behind a usage limit start once its reported reset passes,
 * whether or not the owner chose to auto-continue the limited run itself. The
 * id comes from the limited run and its reset, so a repeated sweep repeats nothing.
 */
export function limitQueueReleaseCommand(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "turnItems" | "providerSessions"
  >,
  nowMs: number,
  quotaClearedEarly = false,
): OrchestrationV2Command | null {
  const { thread } = projection;
  if (thread.archivedAt !== null || thread.deletedAt !== null) return null;
  if (!projection.runs.some((run) => run.status === "queued")) return null;
  const sessionError =
    projection.providerSessions
      .filter((session) => session.providerInstanceId === thread.providerInstanceId)
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
      )[0]?.lastError ?? null;
  const limited = usageLimitBlockedRun(projection.runs, projection.turnItems, sessionError);
  if (limited === null) return null;
  const { usageLimitResetAt } = threadErrorSummary(
    latestRootProviderFailure(limited, projection.turnItems),
    sessionError,
  );
  if (
    usageLimitResetAt === null ||
    (!quotaClearedEarly && !usageLimitResetPassed(usageLimitResetAt, nowMs))
  )
    return null;
  // An armed auto-continue resumes the limited run first; the queue follows it.
  if (thread.limitRecovery?.runId === limited.id && thread.limitRecovery.autoResume) return null;
  return {
    type: "queue.resume",
    commandId: CommandId.make(
      `limit-queue-release:${thread.id}:${limited.id}:${Date.parse(usageLimitResetAt)}`,
    ),
    threadId: thread.id,
  };
}

/** How often a thread waiting on its limit is offered to Auto-Pilot again. */
const FAILOVER_RETRY_MS = 60_000;

/**
 * The two commands that move a usage-limited thread to the account Auto-Pilot chose: switch its
 * provider (the next run carries the conversation over as a handoff), then ask it to carry on.
 * Both ids come from the failed run, so a repeated sweep repeats nothing.
 */
export function limitMoveCommands(
  thread: Pick<ProjectionStore.ProjectionLimitRecoveryCandidate, "id" | "latestRunId">,
  selection: ModelSelection,
): readonly [OrchestrationV2Command, OrchestrationV2Command] {
  const identity = `${thread.id}:${thread.latestRunId}`;
  return [
    {
      type: "provider.switch",
      commandId: CommandId.make(`limit-move-switch:${identity}`),
      threadId: thread.id,
      modelSelection: selection,
    },
    {
      type: "message.dispatch",
      commandId: CommandId.make(`limit-move:${identity}`),
      messageId: MessageId.make(`limit-move:${identity}`),
      threadId: thread.id,
      text: "Continue where you left off.",
      attachments: [],
      ...(thread.latestRunId !== null ? { usageLimitMoveOfRunId: thread.latestRunId } : {}),
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "server",
    },
  ];
}

export const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  // Absent where routing is not built (some tests); threads then only wait for the reset.
  const routing = yield* Effect.serviceOption(RoutingService.RoutingService);
  const agents = yield* Effect.serviceOption(AgentWorkspace.AgentWorkspace);
  const quota = yield* Effect.serviceOption(ProviderQuotaStore.ProviderQuotaStore);
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  /**
   * Threads of a Claude-only Director lane (its owner's own and its item workers) move only to
   * another Claude account. Unreadable ownership keeps them on Claude too: a wait for the reset
   * is safe, a move off Claude is not.
   */
  const onlyInstanceIds = (threadId: string) =>
    Option.isNone(agents)
      ? Effect.succeed(undefined)
      : agents.value.threadAgent(threadId).pipe(
          Effect.map((owner) =>
            owner !== null && isClaudeOnlyLane(owner.agentId) ? CLAUDE_ACCOUNTS : undefined,
          ),
          Effect.orElseSucceed(() => CLAUDE_ACCOUNTS),
        );
  // When each limited run was last offered to Auto-Pilot. A thread with nowhere to go is asked
  // again while it waits, because another account or model may have room before its own reset.
  const offered = new Map<string, number>();
  return Effect.fn("UsageLimitRecoveryWorker.sweep")(function* () {
    const preferences = yield* settings.getSettings;
    const now = yield* DateTime.now;
    const providers = Option.isSome(registry) ? yield* registry.value.getProviders : [];
    const providerByInstanceId = new Map<string, ServerProvider>(
      providers.map((provider) => [provider.instanceId, provider] as const),
    );
    const clearedInstanceIds: string[] = [];
    if (Option.isSome(quota)) {
      for (const provider of providers) {
        const earlyClear = yield* quota.value
          .hasEarlyClear(provider)
          .pipe(Effect.orElseSucceed(() => false));
        if (earlyClear) clearedInstanceIds.push(provider.instanceId);
      }
    }
    const isQuotaClearedEarly = (
      instanceId: string,
      model: string,
      failedAtMs: number,
    ): Effect.Effect<boolean> => {
      if (Option.isNone(quota)) return Effect.succeed(false);
      const provider = providerByInstanceId.get(instanceId);
      if (provider === undefined) return Effect.succeed(false);
      return quota.value
        .isClearedSince(provider, model, failedAtMs)
        .pipe(Effect.orElseSucceed(() => false));
    };
    // With Auto-Pilot off the move still runs; it then keeps the thread's model.
    const failover = Option.isSome(routing) && preferences.autoPilotFailover;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      // A thread Auto-Pilot may move is a candidate before anyone chose to wait for its reset.
      autoResume: preferences.autoResumeLimitedThreads || failover,
      snooze: preferences.snoozeLimitedThreads,
      failover,
      ...(clearedInstanceIds.length === 0 ? {} : { clearedInstanceIds }),
    });
    const nowMs = DateTime.toEpochMillis(now);
    const waiting = new Set(candidates.map((thread) => `${thread.id}:${thread.latestRunId}`));
    for (const identity of offered.keys()) if (!waiting.has(identity)) offered.delete(identity);
    for (const thread of candidates) {
      const resetMs = Date.parse(thread.usageLimitResetAt ?? "");
      const identity = `${thread.id}:${thread.latestRunId}`;
      const failedAtMs = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
      const quotaClearedEarly =
        Number.isFinite(resetMs) && resetMs > nowMs
          ? yield* isQuotaClearedEarly(
              thread.modelSelection.instanceId,
              thread.modelSelection.model,
              failedAtMs,
            )
          : false;
      if (
        !quotaClearedEarly &&
        failover &&
        thread.latestRunId &&
        Number.isFinite(resetMs) &&
        resetMs > nowMs &&
        nowMs - (offered.get(identity) ?? Number.NEGATIVE_INFINITY) >= FAILOVER_RETRY_MS
      ) {
        offered.set(identity, nowMs);
        const only = yield* onlyInstanceIds(thread.id);
        const target = yield* routing.pipe(Option.getOrThrow, (service) =>
          service.failoverTarget({
            commandId: `limit-move:${identity}`,
            threadId: thread.id,
            messageId: `limit-move:${identity}`,
            current: thread.modelSelection,
            ...(only === undefined ? {} : { onlyInstanceIds: only }),
          }),
        );
        if (target) {
          const moved = yield* Effect.forEach(
            limitMoveCommands(thread, target.selection),
            (command) => threads.dispatch(command),
          ).pipe(
            Effect.as(true),
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.limit-recovery.move-failed", {
                threadId: thread.id,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );
          if (moved) continue;
        }
      }
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
        quotaClearedEarly,
      );
      if (command === null) continue;
      yield* threads.dispatch(command).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // Queued threads are few: read each one rather than widen the indexed query.
    for (const threadId of yield* projections.getRecoveryThreadIds("queued-runs")) {
      yield* Effect.gen(function* () {
        const projection = yield* threads.getThreadRecords(
          threadId,
          ["runs", "turnItems", "providerSessions"],
          { turnItemTypes: ["error"] },
        );
        const sessionError =
          projection.providerSessions
            .filter(
              (session) => session.providerInstanceId === projection.thread.providerInstanceId,
            )
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
            )[0]?.lastError ?? null;
        const limited = usageLimitBlockedRun(projection.runs, projection.turnItems, sessionError);
        const quotaClearedEarly =
          limited !== null
            ? yield* isQuotaClearedEarly(
                projection.thread.modelSelection.instanceId,
                projection.thread.modelSelection.model,
                DateTime.toEpochMillis(limited.completedAt ?? projection.thread.updatedAt),
              )
            : false;
        const command = limitQueueReleaseCommand(projection, nowMs, quotaClearedEarly);
        if (command !== null) yield* threads.dispatch(command);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.queue-release-failed", {
            threadId,
            cause,
          }),
        ),
      );
    }
  });
});

// The shared scheduler derives due work from persisted failures and recovery
// choices, so restarts need no timer restoration or connected client.
export const workerLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
