import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
  type ProviderInstanceId,
  type RunId,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import {
  latestRootProviderFailure,
  threadErrorSummary,
  usageLimitBlockedRun,
  usageLimitResetPassed,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { accountPacing } from "../director/AccountPacing.ts";
import {
  type OffersDirectorModelOptions,
  offersDirectorModel,
} from "../director/AccountPlacement.ts";
import { CLAUDE_ACCOUNTS, isClaudeOnlyLane } from "../director/ClaudeOnlyLanes.ts";
import { directorItemIdOfThread } from "../director/DirectorDispatch.ts";
import * as ModelGuide from "../director/ModelGuide.ts";
import { providerCircuitKey, selectionCircuitKey } from "../director/ProviderCircuitBreaker.ts";
import * as ProviderQuotaStore from "../provider/ProviderQuotaStore.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as RoutingService from "../routing/RoutingService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as WakeGuard from "../scheduledTasks/WakeAttemptGuard.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const isProjectionStoreThreadNotFoundError = Schema.is(
  ProjectionStore.ProjectionStoreThreadNotFoundError,
);

/**
 * Maximum concurrent/per-sweep limit-resume dispatches allowed on a single provider instance
 * once a post-reset canary has confirmed provider health. Prevents a quota reset from triggering
 * an unbounded thundering-herd burst that immediately re-exhausts the provider, while letting
 * remaining held threads drain over subsequent ticks.
 */
export const MAX_LIMIT_RESUMES_PER_INSTANCE_PER_SWEEP = 2;

/**
 * Fallback local cooldown applied when a post-reset canary hits a `usage_limit` refusal without
 * reporting a future reset timestamp (and no `ProviderQuotaStore` hold supersedes it).
 */
const POST_RESET_CANARY_FALLBACK_COOLDOWN_MS = 5 * 60_000;

/**
 * Upper bound for keeping an in-flight post-reset canary slot held without confirmation (even when
 * projection reads succeed), preventing a hung canary run or repeated inspection failures from
 * blocking recovery on a `(instanceId, model)` scope until service restart.
 */
export const POST_RESET_CANARY_MAX_AGE_MS = 5 * 60_000;

const CANARY_OUTPUT_TURN_ITEM_TYPES = [
  "assistant_message",
  "reasoning",
  "proposed_plan",
  "todo_list",
  "file_change",
  "command_execution",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
  "user_input_request",
  "approval_request",
] as const;

const CANARY_INSPECTION_TURN_ITEM_TYPES = [...CANARY_OUTPUT_TURN_ITEM_TYPES, "error"] as const;

type PostResetCanaryKind = "loop1" | "move" | "queued";

interface PostResetCanaryProbe {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly continuationOfRunId: RunId;
  readonly messageId: MessageId | null;
  readonly targetRunId: RunId | null;
  readonly model: string;
  readonly resetAtMs: number;
  readonly dispatchedAtMs: number;
  readonly kind: PostResetCanaryKind;
}

type PostResetCanaryOutcome =
  | { readonly kind: "in_flight" }
  | { readonly kind: "confirmed" }
  | {
      readonly kind: "usage_limit";
      readonly resetAtMs: number | null;
      readonly limitScope?: ReadonlyArray<string>;
    }
  | { readonly kind: "aborted" };

interface RearmedCanaryCooldown {
  readonly createdAtMs: number;
  readonly untilMs: number;
  readonly limitScope?: ReadonlyArray<string>;
}

interface ScopeLimitMarker {
  readonly atMs: number;
  readonly limitScope?: ReadonlyArray<string>;
}

interface PostResetScopeCanaryState {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  /** Wall-clock ms when a canary last confirmed provider health for this `(instanceId, model)` scope. */
  confirmedAtMs: number | null;
  /**
   * True once this `(instanceId, model)` scope has observed a usage-limit event (candidate failure,
   * quota hold, queued limited run, or unconfirmed canary) and has not yet confirmed recovery.
   */
  unconfirmed: boolean;
  /** Currently in-flight single-flight canary awaiting provider health confirmation for this scope. */
  activeCanary: PostResetCanaryProbe | null;
}

interface AbortedCanaryEntry {
  readonly identity: string;
  readonly threadId: ThreadId;
  readonly kind: PostResetCanaryKind;
}

function latestSessionError(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "providerSessions">,
): string | null {
  return (
    projection.providerSessions
      .filter((session) => session.providerInstanceId === projection.thread.providerInstanceId)
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
      )[0]?.lastError ?? null
  );
}

function isMetadataOnlyRefusal(
  dispatchResult: {
    readonly storedEvents?: ReadonlyArray<{ readonly event: { readonly type: string } }>;
  } | null,
): boolean {
  return (
    dispatchResult !== null &&
    Array.isArray(dispatchResult.storedEvents) &&
    dispatchResult.storedEvents.length > 0 &&
    dispatchResult.storedEvents.every((row) => row.event.type === "thread.metadata-updated")
  );
}

function hasCanaryProviderOutput(
  items: ReadonlyArray<OrchestrationV2ThreadProjection["turnItems"][number]>,
): boolean {
  return items.some((item) => {
    switch (item.type) {
      case "assistant_message":
      case "reasoning":
        return item.text.trim().length > 0;
      case "proposed_plan":
        return item.markdown.trim().length > 0;
      case "todo_list":
      case "file_change":
      case "command_execution":
      case "file_search":
      case "web_search":
      case "dynamic_tool":
      case "subagent":
      case "user_input_request":
      case "approval_request":
        return true;
      default:
        return false;
    }
  });
}

/**
 * Evaluates a post-reset canary thread's projection to determine whether the resumed canary run
 * has confirmed provider health (produced provider output or completed without a usage-limit
 * refusal), failed with a usage-limit refusal, aborted for a non-quota reason, or is still
 * in flight awaiting confirmation.
 */
function evaluatePostResetCanaryProjection(
  canary: PostResetCanaryProbe,
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "turnItems" | "providerSessions"
  >,
): PostResetCanaryOutcome {
  const matchedRuns = projection.runs
    .filter(
      (run) =>
        (canary.targetRunId !== null && run.id === canary.targetRunId) ||
        run.continuationOfRunId === canary.continuationOfRunId ||
        (canary.messageId !== null && run.userMessageId === canary.messageId),
    )
    .toSorted((left, right) => right.ordinal - left.ordinal);
  const previousRun = projection.runs.find((run) => run.id === canary.continuationOfRunId);
  const fallbackRuns =
    matchedRuns.length > 0
      ? matchedRuns
      : projection.runs
          .filter(
            (run) =>
              run.id !== canary.continuationOfRunId &&
              (previousRun === undefined || run.ordinal > previousRun.ordinal),
          )
          .toSorted((left, right) =>
            canary.kind === "queued" ? left.ordinal - right.ordinal : right.ordinal - left.ordinal,
          );
  const canaryRun = fallbackRuns[0];
  if (canaryRun === undefined) {
    if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
      return { kind: "aborted" };
    }
    return projection.runs.some(ThreadManagement.isActiveRun)
      ? { kind: "in_flight" }
      : { kind: "aborted" };
  }

  const runItems = projection.turnItems.filter((item) => item.runId === canaryRun.id);
  const rootFailure = latestRootProviderFailure(canaryRun, runItems);
  const sessionError = latestSessionError(projection);
  const errorSummary = threadErrorSummary(rootFailure, sessionError);
  const usageLimitErrorItem = runItems.find(
    (item) => item.type === "error" && item.failure.class === "usage_limit",
  );

  const isUsageLimitFailure =
    usageLimitErrorItem !== undefined ||
    (canaryRun.status === "failed" &&
      (rootFailure?.class === "usage_limit" || errorSummary.lastErrorClass === "usage_limit"));
  if (isUsageLimitFailure) {
    const resetAt =
      errorSummary.usageLimitResetAt ??
      (usageLimitErrorItem?.type === "error" ? usageLimitErrorItem.failure.resetAt : null) ??
      null;
    const limitScope =
      rootFailure?.limitScope ??
      (usageLimitErrorItem?.type === "error" ? usageLimitErrorItem.failure.limitScope : undefined);
    const parsedResetMs = resetAt !== null ? Date.parse(resetAt) : Number.NaN;
    return {
      kind: "usage_limit",
      resetAtMs: Number.isFinite(parsedResetMs) ? parsedResetMs : null,
      ...(limitScope == null || limitScope.length === 0 ? {} : { limitScope }),
    };
  }
  if (canaryRun.status === "failed") {
    return { kind: "aborted" };
  }

  if (canaryRun.status === "completed" || hasCanaryProviderOutput(runItems)) {
    return { kind: "confirmed" };
  }

  if (
    canaryRun.status === "preparing" ||
    canaryRun.status === "starting" ||
    canaryRun.status === "running" ||
    canaryRun.status === "waiting" ||
    canaryRun.status === "queued"
  ) {
    return { kind: "in_flight" };
  }

  return { kind: "aborted" };
}

/**
 * Resume priority bucket (lower runs first) so Director, board, and interactive threads recover
 * ahead of bulk delegated-task bursts when a provider instance's quota resets.
 */
export function limitRecoveryPriority(
  thread: Pick<
    ProjectionStore.ProjectionLimitRecoveryCandidate,
    "id" | "lineage" | "origin" | "createdBy"
  >,
): number {
  if (
    thread.lineage?.relationshipToParent === "subagent" ||
    thread.id.startsWith("thread:delegated-task:") ||
    thread.origin === "helper"
  ) {
    return 2;
  }
  if (
    thread.id.startsWith("director-planner:") ||
    thread.id.startsWith("director-worker:") ||
    thread.id.startsWith("agent:") ||
    thread.origin === "director"
  ) {
    return 0;
  }
  if (
    thread.origin === "scheduled" ||
    thread.createdBy === "system" ||
    thread.createdBy === "agent"
  ) {
    return 1;
  }
  return 0;
}

export function compareLimitRecoveryCandidates(
  left: ProjectionStore.ProjectionLimitRecoveryCandidate,
  right: ProjectionStore.ProjectionLimitRecoveryCandidate,
): number {
  const priorityDiff = limitRecoveryPriority(left) - limitRecoveryPriority(right);
  if (priorityDiff !== 0) return priorityDiff;
  const leftTime = DateTime.toEpochMillis(left.latestRunCompletedAt ?? left.updatedAt);
  const rightTime = DateTime.toEpochMillis(right.latestRunCompletedAt ?? right.updatedAt);
  if (leftTime !== rightTime) return leftTime - rightTime;
  return left.id.localeCompare(right.id);
}

/**
 * Director board item threads (`director-worker:item:<id>` and `:on:<instance>`) are owned by
 * DirectorKernel: on any `usage_limit` failure, DirectorDecide transitions the item out of
 * `running` (requeueing it with `provider_limit` / backoff, or closing it) and ignores later runs
 * whose `runId` does not match `item.runId`. Leaving these threads to DirectorKernel prevents
 * post-reset races against DirectorKernel's priority order and ProviderCircuitBreaker single-flight
 * canary gate, and stops rogue resumes on cancelled or completed items.
 */
export function isDirectorBoardItemThread(threadId: string): boolean {
  return directorItemIdOfThread(threadId) !== null;
}

/** The persisted run and reset form the identity of one recovery opportunity. */
export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
  quotaClearedEarly = false,
): OrchestrationV2Command | null {
  if (
    isDirectorBoardItemThread(thread.id) ||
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
  const sessionError = latestSessionError(projection);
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

function matchesLimitScope(model: string, limitScope?: ReadonlyArray<string>): boolean {
  return (
    limitScope === undefined ||
    limitScope.length === 0 ||
    limitScope.some((scope) => ProviderQuotaStore.modelInScope(model, scope))
  );
}

function limitScopeKey(limitScope?: ReadonlyArray<string>): string {
  return limitScope === undefined || limitScope.length === 0
    ? ""
    : [...limitScope].toSorted().join(",");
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
  const guide = yield* Effect.serviceOption(ModelGuide.ModelGuide);
  // When each limited run was last offered to Auto-Pilot. A thread with nowhere to go is asked
  // again while it waits, because another account or model may have room before its own reset.
  const offered = new Map<string, number>();
  // Single-flight post-reset canary gate keyed by `(instanceId, model)` circuit key
  // (`providerCircuitKey(instanceId, model)`), matching DirectorKernel's ProviderCircuitBreaker
  // scope. After a cooldown expires, at most 1 resumed, moved, or queued-release thread probes
  // that `(instanceId, model)` scope until provider health is confirmed or a refusal re-arms the
  // cooldown. Confirming one model on an instance never unlocks or clears cooldowns for a sibling
  // model on the same instance.
  const canaryByScope = new Map<string, PostResetScopeCanaryState>();
  // Re-armed cooldowns per instanceId; each entry may be whole-account (`limitScope === undefined`)
  // or model-scoped (`limitScope: [...]`). Kept separate from per-scope confirmation so confirming
  // model A never clears a model-scoped cooldown for model B on the same instance.
  const rearmedCooldownsByInstanceId = new Map<string, Array<RearmedCanaryCooldown>>();
  // Instance-level limit markers (whole-account or model-scoped quota holds / re-armed cooldowns)
  // so even a model not yet seen in `canaryByScope` knows an unconfirmed limit event occurred
  // before failover or resume targets it.
  const limitMarkersByInstanceId = new Map<string, Array<ScopeLimitMarker>>();
  // Maps commandId -> entry for canary dispatches that aborted (decider refused without starting a
  // run, non-quota abort, or max-age timeout). Prevents repeatedly re-selecting the same
  // refused/stuck thread as canary and starving siblings.
  const abortedCanaryCommandIds = new Map<CommandId, AbortedCanaryEntry>();

  const getOrCreateScopeState = (
    instanceId: ProviderInstanceId,
    model: string,
  ): PostResetScopeCanaryState => {
    const scopeKey = providerCircuitKey(instanceId, model);
    let state = canaryByScope.get(scopeKey);
    if (state === undefined) {
      state = {
        instanceId,
        model,
        confirmedAtMs: null,
        unconfirmed: false,
        activeCanary: null,
      };
      canaryByScope.set(scopeKey, state);
    }
    return state;
  };

  const recordLimitMarker = (
    instanceId: ProviderInstanceId,
    atMs: number,
    limitScope?: ReadonlyArray<string>,
  ): void => {
    const normalizedScope =
      limitScope === undefined || limitScope.length === 0 ? undefined : limitScope;
    const markers = limitMarkersByInstanceId.get(instanceId) ?? [];
    const key = limitScopeKey(normalizedScope);
    const existingIndex = markers.findIndex((entry) => limitScopeKey(entry.limitScope) === key);
    if (existingIndex >= 0) {
      const existing = markers[existingIndex]!;
      markers[existingIndex] = {
        atMs: Math.max(existing.atMs, atMs),
        ...(normalizedScope === undefined ? {} : { limitScope: normalizedScope }),
      };
    } else {
      markers.push({
        atMs,
        ...(normalizedScope === undefined ? {} : { limitScope: normalizedScope }),
      });
    }
    limitMarkersByInstanceId.set(instanceId, markers);

    for (const state of canaryByScope.values()) {
      if (state.instanceId !== instanceId) continue;
      if (!matchesLimitScope(state.model, normalizedScope)) continue;
      if (state.confirmedAtMs === null || atMs >= state.confirmedAtMs) {
        state.confirmedAtMs = null;
        state.unconfirmed = true;
      }
    }
  };

  const noteScopeLimitEvent = (
    selection: ModelSelection,
    failedAtMs: number,
    resetMs: number,
    quotaClearedEarly: boolean,
    nowMs: number,
  ): PostResetScopeCanaryState => {
    const state = getOrCreateScopeState(selection.instanceId, selection.model);
    if (
      state.confirmedAtMs === null ||
      failedAtMs > state.confirmedAtMs ||
      (!quotaClearedEarly &&
        Number.isFinite(resetMs) &&
        resetMs <= nowMs &&
        resetMs > state.confirmedAtMs)
    ) {
      state.confirmedAtMs = null;
      state.unconfirmed = true;
    }
    return state;
  };

  const isScopeConfirmedHealthy = (
    state: PostResetScopeCanaryState | undefined,
    failedAtMs: number,
    resetMs: number,
    quotaClearedEarly: boolean,
  ): boolean => {
    if (state === undefined || state.confirmedAtMs === null || state.unconfirmed) return false;
    if (failedAtMs > state.confirmedAtMs) return false;
    if (!quotaClearedEarly && Number.isFinite(resetMs) && resetMs > state.confirmedAtMs) {
      return false;
    }
    const markers = limitMarkersByInstanceId.get(state.instanceId);
    if (
      markers?.some(
        (marker) =>
          matchesLimitScope(state.model, marker.limitScope) && state.confirmedAtMs! <= marker.atMs,
      )
    ) {
      return false;
    }
    return true;
  };

  const isTargetScopeUnconfirmed = (instanceId: ProviderInstanceId, model: string): boolean => {
    const state = canaryByScope.get(providerCircuitKey(instanceId, model));
    if (state !== undefined && (state.activeCanary !== null || state.unconfirmed)) {
      return true;
    }
    const markers = limitMarkersByInstanceId.get(instanceId);
    if (
      markers?.some(
        (marker) =>
          matchesLimitScope(model, marker.limitScope) &&
          (state === undefined ||
            state.confirmedAtMs === null ||
            state.confirmedAtMs <= marker.atMs),
      )
    ) {
      return true;
    }
    return false;
  };

  const matchingActiveCooldowns = (
    instanceId: ProviderInstanceId,
    model: string,
    state: PostResetScopeCanaryState | undefined,
    nowMs: number,
  ): ReadonlyArray<RearmedCanaryCooldown> => {
    const cooldowns = rearmedCooldownsByInstanceId.get(instanceId);
    if (cooldowns === undefined || cooldowns.length === 0) return [];
    return cooldowns.filter(
      (cooldown) =>
        cooldown.untilMs > nowMs &&
        matchesLimitScope(model, cooldown.limitScope) &&
        (state === undefined ||
          state.confirmedAtMs === null ||
          state.confirmedAtMs <= cooldown.createdAtMs),
    );
  };

  const isBlockedByRearmedCooldown = (
    instanceId: ProviderInstanceId,
    model: string,
    state: PostResetScopeCanaryState | undefined,
    nowMs: number,
    quotaClearedEarly: boolean,
  ): boolean => {
    if (quotaClearedEarly) return false;
    return matchingActiveCooldowns(instanceId, model, state, nowMs).length > 0;
  };

  const recordRearmedCooldown = (
    instanceId: ProviderInstanceId,
    createdAtMs: number,
    untilMs: number,
    limitScope?: ReadonlyArray<string>,
  ): void => {
    const normalizedScope =
      limitScope === undefined || limitScope.length === 0 ? undefined : limitScope;
    recordLimitMarker(instanceId, createdAtMs, normalizedScope);
    const cooldowns = rearmedCooldownsByInstanceId.get(instanceId) ?? [];
    const key = limitScopeKey(normalizedScope);
    const existingIndex = cooldowns.findIndex((entry) => limitScopeKey(entry.limitScope) === key);
    if (existingIndex >= 0) {
      const existing = cooldowns[existingIndex]!;
      cooldowns[existingIndex] = {
        createdAtMs: Math.max(existing.createdAtMs, createdAtMs),
        untilMs: Math.max(existing.untilMs, untilMs),
        ...(normalizedScope === undefined ? {} : { limitScope: normalizedScope }),
      };
    } else {
      cooldowns.push({
        createdAtMs,
        untilMs,
        ...(normalizedScope === undefined ? {} : { limitScope: normalizedScope }),
      });
    }
    rearmedCooldownsByInstanceId.set(instanceId, cooldowns);
  };

  return Effect.fn("UsageLimitRecoveryWorker.sweep")(function* () {
    const preferences = yield* settings.getSettings;
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const providers = Option.isSome(registry) ? yield* registry.value.getProviders : [];
    const providerByInstanceId = new Map<string, ServerProvider>(
      providers.map((provider) => [provider.instanceId, provider] as const),
    );
    const activeRunsByInstanceId: ReadonlyMap<string, number> | null = yield* projections
      .getActiveRunCountsByProviderInstanceId()
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.active-run-counts-failed", {
            cause,
          }).pipe(Effect.as(null)),
        ),
      );
    const resumedByInstanceId = new Map<string, number>();
    const quotaBlockedInstanceIds = new Set<string>();
    const quotaBlockedModels = new Set<string>();

    const instanceResumeCap = (instanceId: ProviderInstanceId): number => {
      const configured = preferences.providerInstances?.[instanceId]?.maxConcurrentRuns;
      if (typeof configured === "number" && Number.isFinite(configured) && configured >= 0) {
        return Math.min(MAX_LIMIT_RESUMES_PER_INSTANCE_PER_SWEEP, configured);
      }
      return MAX_LIMIT_RESUMES_PER_INSTANCE_PER_SWEEP;
    };

    const hasResumeBudget = (instanceId: ProviderInstanceId): boolean => {
      if (activeRunsByInstanceId === null) {
        return false;
      }
      const active = activeRunsByInstanceId.get(instanceId) ?? 0;
      const resumed = resumedByInstanceId.get(instanceId) ?? 0;
      return active + resumed < instanceResumeCap(instanceId);
    };

    const recordResumeDispatch = (instanceId: ProviderInstanceId): void => {
      resumedByInstanceId.set(instanceId, (resumedByInstanceId.get(instanceId) ?? 0) + 1);
    };

    // Always re-check ProviderQuotaStore right before launching a resumed run so if an early
    // resume in the same sweep triggers a fresh quota hold, remaining candidates wait cleanly.
    const quotaAllows = (selection: ModelSelection) =>
      Effect.gen(function* () {
        if (Option.isNone(quota)) return true;
        const modelKey = `${selection.instanceId}\0${selection.model}`;
        if (quotaBlockedInstanceIds.has(selection.instanceId) || quotaBlockedModels.has(modelKey)) {
          return false;
        }
        const provider = providerByInstanceId.get(selection.instanceId);
        if (!provider) return true;
        return yield* quota.value.inspect(provider).pipe(
          Effect.map((hold) => {
            if (!ProviderQuotaStore.blocksModel(hold, selection.model)) return true;
            recordLimitMarker(selection.instanceId, nowMs, hold.scope);
            if (hold.scope === undefined) {
              quotaBlockedInstanceIds.add(selection.instanceId);
            } else {
              quotaBlockedModels.add(modelKey);
            }
            return false;
          }),
          Effect.orElseSucceed(() => false),
        );
      });

    // An automatic move of agent work also respects an account's agent floor; a resume on the
    // account the work already holds does not ask.
    const pacing = accountPacing(
      Option.isSome(guide) ? yield* guide.value.current : null,
      providers,
      nowMs,
    );
    const offers = (
      provider: ServerProvider,
      model: string,
      options?: OffersDirectorModelOptions,
    ): boolean =>
      offersDirectorModel(provider, preferences, model, options) &&
      (!options?.requireAutoPilotOptIn ||
        pacing.floor({ instanceId: provider.instanceId, model }) === "clear");
    // General user threads retain their own Auto-Pilot settings. A detached Director
    // worker has lost its lane identity, so it cannot be cleared for cloud work.
    const onlyInstanceIds = (threadId: string, options?: OffersDirectorModelOptions) =>
      Effect.gen(function* () {
        // The loader's primary thread id survives a missing ownership index.
        if (threadId.startsWith("agent:") && isClaudeOnlyLane(threadId.slice("agent:".length)))
          return CLAUDE_ACCOUNTS;
        const director =
          threadId.startsWith("director-worker:") || threadId.startsWith("director-planner:");
        const owner = Option.isSome(agents)
          ? yield* agents.value.threadAgent(threadId).pipe(Effect.result)
          : null;
        if (owner?._tag === "Failure") return CLAUDE_ACCOUNTS;
        if (!owner?.success) return director ? [] : undefined;
        if (isClaudeOnlyLane(owner.success.agentId)) return CLAUDE_ACCOUNTS;
        if (!director) return undefined;
        return providers
          .filter((provider) =>
            provider.models.some((model) => offers(provider, model.slug, options)),
          )
          .map((provider) => provider.instanceId);
      });
    // Recheck both router answers and saved selections. Old threads can name a
    // retired model, a paid provider, or a local instance with a changed endpoint.
    const allowed = (
      only: ReadonlyArray<string> | undefined,
      selection: ModelSelection,
      options?: OffersDirectorModelOptions,
    ) =>
      Effect.gen(function* () {
        if (only !== undefined) {
          const provider = providerByInstanceId.get(selection.instanceId);
          if (
            !only.includes(selection.instanceId) ||
            !provider ||
            !offers(provider, selection.model, options)
          )
            return false;
        }
        return yield* quotaAllows(selection);
      });
    // The auditor's wakes pass the wake guard only as the scheduled fire itself, so a
    // "Continue" resume or an account move is always refused, and the schedule counts
    // that refusal as a failed slot (three switch the auditor off). Leave them alone:
    // after the reset the schedule releases the slot and sends a fresh, provable fire.
    const provenWakeOnly = (threadId: string) =>
      Effect.gen(function* () {
        if (WakeGuard.isAuditorWakeThread(threadId)) return true;
        if (!threadId.startsWith("director-worker:wake:agent-goal:") || Option.isNone(agents))
          return false;
        const owner = yield* agents.value.threadAgent(threadId).pipe(Effect.result);
        return owner._tag === "Success" && owner.success?.agentId === WakeGuard.auditorAgentId;
      });

    // Prune expired re-armed cooldowns (limit markers and unconfirmed flags remain until a
    // post-reset canary confirms health so cooldown expiry still gates behind a single canary).
    for (const [instanceId, cooldowns] of rearmedCooldownsByInstanceId.entries()) {
      const remaining = cooldowns.filter((cooldown) => cooldown.untilMs > nowMs);
      if (remaining.length === 0) {
        rearmedCooldownsByInstanceId.delete(instanceId);
      } else {
        rearmedCooldownsByInstanceId.set(instanceId, remaining);
      }
    }

    const clearedInstanceIds: string[] = [];
    if (Option.isSome(quota)) {
      for (const provider of providers) {
        const earlyClear = yield* quota.value
          .hasEarlyClear(provider)
          .pipe(Effect.orElseSucceed(() => false));
        if (earlyClear) clearedInstanceIds.push(provider.instanceId);
        const hold = yield* quota.value.inspect(provider).pipe(Effect.orElseSucceed(() => null));
        if (hold !== null && hold.blocked) {
          recordLimitMarker(provider.instanceId, nowMs, hold.scope);
        }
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
    const rawCandidates = yield* projections.getLimitRecoveryCandidates({
      now,
      // A thread Auto-Pilot may move is a candidate before anyone chose to wait for its reset.
      autoResume: preferences.autoResumeLimitedThreads || failover,
      snooze: preferences.snoozeLimitedThreads,
      failover,
      ...(clearedInstanceIds.length === 0 ? {} : { clearedInstanceIds }),
    });
    const candidates = rawCandidates.toSorted(compareLimitRecoveryCandidates);
    const candidatesByThreadId = new Map(candidates.map((thread) => [thread.id, thread] as const));

    // Reconcile any in-flight post-reset canaries before inspecting candidates or dispatching.
    for (const [scopeKey, state] of canaryByScope.entries()) {
      const canary = state.activeCanary;
      if (canary === null) continue;

      let outcome: PostResetCanaryOutcome;
      const projectionExit = yield* Effect.suspend(() =>
        threads.getThreadRecords(canary.threadId, ["runs", "turnItems", "providerSessions"], {
          turnItemTypes: CANARY_INSPECTION_TURN_ITEM_TYPES,
        }),
      ).pipe(Effect.exit);
      if (Exit.isSuccess(projectionExit)) {
        outcome = evaluatePostResetCanaryProjection(canary, projectionExit.value);
      } else {
        const currentCandidate = candidatesByThreadId.get(canary.threadId);
        const provider = providerByInstanceId.get(state.instanceId);
        const quotaHold =
          Option.isSome(quota) && provider !== undefined
            ? yield* quota.value.inspect(provider).pipe(Effect.orElseSucceed(() => null))
            : null;
        if (quotaHold !== null && ProviderQuotaStore.blocksModel(quotaHold, canary.model)) {
          const parsedResetMs =
            quotaHold.resetAt != null ? Date.parse(quotaHold.resetAt) : Number.NaN;
          outcome = {
            kind: "usage_limit",
            resetAtMs: Number.isFinite(parsedResetMs) ? parsedResetMs : null,
            ...(quotaHold.scope === undefined ? {} : { limitScope: quotaHold.scope }),
          };
        } else if (
          currentCandidate !== undefined &&
          currentCandidate.latestRunId !== null &&
          currentCandidate.latestRunId !== canary.continuationOfRunId &&
          currentCandidate.lastErrorClass === "usage_limit"
        ) {
          const parsedResetMs =
            currentCandidate.usageLimitResetAt != null
              ? Date.parse(currentCandidate.usageLimitResetAt)
              : Number.NaN;
          outcome = {
            kind: "usage_limit",
            resetAtMs: Number.isFinite(parsedResetMs) ? parsedResetMs : null,
          };
        } else {
          const squashed = Cause.squash(projectionExit.cause);
          const threadMissing =
            isProjectionStoreThreadNotFoundError(squashed) ||
            (typeof squashed === "object" &&
              squashed !== null &&
              "_tag" in squashed &&
              squashed._tag === "ProjectionStoreThreadNotFoundError");
          outcome = threadMissing ? { kind: "aborted" } : { kind: "in_flight" };
        }
      }

      if (
        outcome.kind === "in_flight" &&
        nowMs - canary.dispatchedAtMs >= POST_RESET_CANARY_MAX_AGE_MS
      ) {
        yield* Effect.logWarning("orchestration-v2.limit-recovery.canary-timed-out", {
          instanceId: state.instanceId,
          model: state.model,
          scopeKey,
          threadId: canary.threadId,
          continuationOfRunId: canary.continuationOfRunId,
          ageMs: nowMs - canary.dispatchedAtMs,
        });
        outcome = { kind: "aborted" };
      }

      if (outcome.kind === "confirmed") {
        state.confirmedAtMs = nowMs;
        state.unconfirmed = false;
        state.activeCanary = null;
      } else if (outcome.kind === "usage_limit") {
        state.activeCanary = null;
        state.confirmedAtMs = null;
        state.unconfirmed = true;
        const untilMs =
          outcome.resetAtMs !== null && outcome.resetAtMs > nowMs
            ? outcome.resetAtMs
            : nowMs + POST_RESET_CANARY_FALLBACK_COOLDOWN_MS;
        recordRearmedCooldown(state.instanceId, nowMs, untilMs, outcome.limitScope);
      } else if (outcome.kind === "aborted") {
        state.activeCanary = null;
        state.confirmedAtMs = null;
        state.unconfirmed = true;
        abortedCanaryCommandIds.set(canary.commandId, {
          identity: `${canary.threadId}:${canary.continuationOfRunId}`,
          threadId: canary.threadId,
          kind: canary.kind,
        });
      }
    }

    const waiting = new Set(candidates.map((thread) => `${thread.id}:${thread.latestRunId}`));
    for (const identity of offered.keys()) if (!waiting.has(identity)) offered.delete(identity);
    for (const [commandId, entry] of abortedCanaryCommandIds) {
      if (entry.kind !== "queued" && !waiting.has(entry.identity)) {
        abortedCanaryCommandIds.delete(commandId);
      }
    }

    // Prepare candidates and mark any `(instanceId, model)` scope with an unconfirmed usage-limit
    // failure before dispatching so failover moves cannot stampede a scope whose reset just passed.
    interface PreparedCandidate {
      readonly thread: ProjectionStore.ProjectionLimitRecoveryCandidate;
      readonly identity: string;
      readonly resetMs: number;
      readonly failedAtMs: number;
      readonly quotaClearedEarly: boolean;
      readonly isDueForResume: boolean;
    }
    const preparedCandidates: Array<PreparedCandidate> = [];
    for (const thread of candidates) {
      if (isDirectorBoardItemThread(thread.id)) continue;
      if (yield* provenWakeOnly(thread.id)) continue;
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
      noteScopeLimitEvent(thread.modelSelection, failedAtMs, resetMs, quotaClearedEarly, nowMs);
      preparedCandidates.push({
        thread,
        identity,
        resetMs,
        failedAtMs,
        quotaClearedEarly,
        isDueForResume: quotaClearedEarly || (Number.isFinite(resetMs) && resetMs <= nowMs),
      });
    }

    // Phase 1: Due Loop 1 resumes run before failover moves so a scope whose cooldown just expired
    // launches its own single-flight canary before cross-provider failovers evaluate that target.
    for (const item of preparedCandidates) {
      if (!item.isDueForResume) continue;
      const { thread, identity, resetMs, failedAtMs, quotaClearedEarly } = item;
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
        quotaClearedEarly,
      );
      if (command === null) continue;
      let needsCanary = false;
      if (command.type === "message.dispatch") {
        if (abortedCanaryCommandIds.has(command.commandId)) continue;
        const { instanceId, model } = thread.modelSelection;
        if (!hasResumeBudget(instanceId)) continue;
        const scopeState = getOrCreateScopeState(instanceId, model);
        if (isBlockedByRearmedCooldown(instanceId, model, scopeState, nowMs, quotaClearedEarly)) {
          continue;
        }
        needsCanary = !isScopeConfirmedHealthy(scopeState, failedAtMs, resetMs, quotaClearedEarly);
        if (needsCanary && scopeState.activeCanary !== null) {
          continue;
        }
        if (!(yield* allowed(yield* onlyInstanceIds(thread.id), thread.modelSelection))) continue;
      }
      const dispatchResult = yield* threads.dispatch(command).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }).pipe(Effect.as(null)),
        ),
      );
      if (dispatchResult !== null && command.type === "message.dispatch") {
        if (isMetadataOnlyRefusal(dispatchResult)) {
          if (thread.latestRunId !== null) {
            abortedCanaryCommandIds.set(command.commandId, {
              identity,
              threadId: thread.id,
              kind: "loop1",
            });
          }
          continue;
        }
        const { instanceId, model } = thread.modelSelection;
        recordResumeDispatch(instanceId);
        if (needsCanary && thread.latestRunId !== null) {
          const scopeState = getOrCreateScopeState(instanceId, model);
          scopeState.unconfirmed = true;
          scopeState.activeCanary = {
            commandId: command.commandId,
            threadId: thread.id,
            continuationOfRunId: thread.latestRunId,
            messageId: command.messageId,
            targetRunId: null,
            model,
            resetAtMs: Number.isFinite(resetMs) ? resetMs : nowMs,
            dispatchedAtMs: nowMs,
            kind: "loop1",
          };
        }
      }
    }

    // Phase 2: Future-reset candidates attempt Auto-Pilot failover (gated by target scope canary
    // state so moves cannot stampede an unconfirmed target) and otherwise arm/snooze.
    for (const item of preparedCandidates) {
      if (item.isDueForResume) continue;
      const { thread, identity, resetMs, quotaClearedEarly } = item;
      if (
        failover &&
        thread.latestRunId &&
        Number.isFinite(resetMs) &&
        resetMs > nowMs &&
        nowMs - (offered.get(identity) ?? Number.NEGATIVE_INFINITY) >= FAILOVER_RETRY_MS
      ) {
        offered.set(identity, nowMs);
        const only = yield* onlyInstanceIds(thread.id, { requireAutoPilotOptIn: true });
        const target = yield* routing.pipe(Option.getOrThrow, (service) =>
          service.failoverTarget({
            commandId: `limit-move:${identity}`,
            threadId: thread.id,
            messageId: `limit-move:${identity}`,
            current: thread.modelSelection,
            ...(only === undefined ? {} : { onlyInstanceIds: only }),
          }),
        );
        if (target && !hasResumeBudget(target.selection.instanceId)) {
          // Deferred by pacing for this tick: retry on the next tick instead of cooling down 60s.
          offered.delete(identity);
        } else if (
          target &&
          (yield* allowed(only, target.selection, { requireAutoPilotOptIn: true }))
        ) {
          const targetInstanceId = target.selection.instanceId;
          const targetModel = target.selection.model;
          const targetState = canaryByScope.get(selectionCircuitKey(target.selection));
          const activeTargetCooldowns = matchingActiveCooldowns(
            targetInstanceId,
            targetModel,
            targetState,
            nowMs,
          );
          const targetQuotaClearedEarly =
            activeTargetCooldowns.length > 0
              ? yield* isQuotaClearedEarly(
                  targetInstanceId,
                  targetModel,
                  Math.max(...activeTargetCooldowns.map((cooldown) => cooldown.createdAtMs)),
                )
              : false;
          const targetBlockedByCooldown = isBlockedByRearmedCooldown(
            targetInstanceId,
            targetModel,
            targetState,
            nowMs,
            targetQuotaClearedEarly,
          );
          const targetNeedsCanary = isTargetScopeUnconfirmed(targetInstanceId, targetModel);
          const targetCanaryInFlight =
            targetState !== undefined && targetState.activeCanary !== null;
          const moveCommands = limitMoveCommands(thread, target.selection);
          const dispatchMoveCommand = moveCommands[1];
          const targetMoveAborted =
            targetNeedsCanary && abortedCanaryCommandIds.has(dispatchMoveCommand.commandId);

          if (targetBlockedByCooldown || targetCanaryInFlight) {
            // Deferred by target post-reset canary gate: retry cleanly once recovery is confirmed
            // without imposing the 60s failover retry cooldown.
            offered.delete(identity);
          } else if (!targetMoveAborted) {
            const moveResults = yield* Effect.forEach(moveCommands, (command) =>
              threads.dispatch(command),
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.limit-recovery.move-failed", {
                  threadId: thread.id,
                  cause,
                }).pipe(Effect.as(null)),
              ),
            );
            if (moveResults !== null) {
              if (isMetadataOnlyRefusal(moveResults[1] ?? null)) {
                if (targetNeedsCanary && thread.latestRunId !== null) {
                  abortedCanaryCommandIds.set(dispatchMoveCommand.commandId, {
                    identity,
                    threadId: thread.id,
                    kind: "move",
                  });
                }
                continue;
              }
              recordResumeDispatch(targetInstanceId);
              if (
                targetNeedsCanary &&
                dispatchMoveCommand.type === "message.dispatch" &&
                thread.latestRunId !== null
              ) {
                const activeTargetState = getOrCreateScopeState(targetInstanceId, targetModel);
                activeTargetState.unconfirmed = true;
                activeTargetState.activeCanary = {
                  commandId: dispatchMoveCommand.commandId,
                  threadId: thread.id,
                  continuationOfRunId: thread.latestRunId,
                  messageId: dispatchMoveCommand.messageId,
                  targetRunId: null,
                  model: targetModel,
                  resetAtMs: nowMs,
                  dispatchedAtMs: nowMs,
                  kind: "move",
                };
              }
              continue;
            }
          }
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
          }).pipe(Effect.as(null)),
        ),
      );
    }

    // Queued threads are few: read each one rather than widen the indexed query.
    // Apply the same per-(instanceId, model) post-reset canary discipline as Loop 1 so queued
    // siblings never flood when recovery is unconfirmed (in-flight, aborted, refused, still-limited,
    // or cold after restart without a Loop 1 candidate).
    const queuedThreadIds = yield* projections.getRecoveryThreadIds("queued-runs");
    const queuedThreadIdSet = new Set(queuedThreadIds);
    const activeQueuedIdentities = new Set<string>();
    const failedQueuedReads = new Set<ThreadId>();
    for (const threadId of queuedThreadIds) {
      yield* Effect.gen(function* () {
        const projection = yield* threads.getThreadRecords(
          threadId,
          ["runs", "turnItems", "providerSessions"],
          { turnItemTypes: ["error"] },
        );
        const sessionError = latestSessionError(projection);
        const limited = usageLimitBlockedRun(projection.runs, projection.turnItems, sessionError);
        if (limited === null) return;
        const identity = `${threadId}:${limited.id}`;
        activeQueuedIdentities.add(identity);
        const failedAtMs = DateTime.toEpochMillis(
          limited.completedAt ?? projection.thread.updatedAt,
        );
        const { usageLimitResetAt } = threadErrorSummary(
          latestRootProviderFailure(limited, projection.turnItems),
          sessionError,
        );
        const resetMs = usageLimitResetAt !== null ? Date.parse(usageLimitResetAt) : Number.NaN;
        const selection = projection.thread.modelSelection;
        const quotaClearedEarly = yield* isQuotaClearedEarly(
          selection.instanceId,
          selection.model,
          failedAtMs,
        );
        const command = limitQueueReleaseCommand(projection, nowMs, quotaClearedEarly);
        if (command === null) return;
        const scopeState = noteScopeLimitEvent(
          selection,
          failedAtMs,
          resetMs,
          quotaClearedEarly,
          nowMs,
        );
        if (
          isBlockedByRearmedCooldown(
            selection.instanceId,
            selection.model,
            scopeState,
            nowMs,
            quotaClearedEarly,
          )
        ) {
          return;
        }
        const needsCanary = !isScopeConfirmedHealthy(
          scopeState,
          failedAtMs,
          resetMs,
          quotaClearedEarly,
        );
        if (needsCanary && scopeState.activeCanary !== null) {
          return;
        }
        if (needsCanary && abortedCanaryCommandIds.has(command.commandId)) {
          return;
        }
        if (
          hasResumeBudget(selection.instanceId) &&
          (yield* allowed(yield* onlyInstanceIds(threadId), selection))
        ) {
          const dispatchResult = yield* threads.dispatch(command);
          if (isMetadataOnlyRefusal(dispatchResult)) {
            if (needsCanary) {
              abortedCanaryCommandIds.set(command.commandId, {
                identity,
                threadId,
                kind: "queued",
              });
            }
            return;
          }
          recordResumeDispatch(selection.instanceId);
          if (needsCanary) {
            const nextQueuedRun = projection.runs
              .filter((run) => run.status === "queued")
              .toSorted((left, right) => left.ordinal - right.ordinal)[0];
            scopeState.unconfirmed = true;
            scopeState.activeCanary = {
              commandId: command.commandId,
              threadId,
              continuationOfRunId: limited.id,
              messageId: null,
              targetRunId: nextQueuedRun?.id ?? null,
              model: selection.model,
              resetAtMs: Number.isFinite(resetMs) ? resetMs : nowMs,
              dispatchedAtMs: nowMs,
              kind: "queued",
            };
          }
        }
      }).pipe(
        Effect.catchCause((cause) => {
          failedQueuedReads.add(threadId);
          return Effect.logWarning("orchestration-v2.limit-recovery.queue-release-failed", {
            threadId,
            cause,
          });
        }),
      );
    }
    for (const [commandId, entry] of abortedCanaryCommandIds) {
      if (
        entry.kind === "queued" &&
        !failedQueuedReads.has(entry.threadId) &&
        (!queuedThreadIdSet.has(entry.threadId) || !activeQueuedIdentities.has(entry.identity))
      ) {
        abortedCanaryCommandIds.delete(commandId);
      }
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
