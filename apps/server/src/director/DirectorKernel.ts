import {
  ProviderInstanceId,
  type DirectorBoardError,
  type DirectorItemId,
  type DirectorStopSecondRead,
  type DirectorKernelMode,
  type Director2Settings,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import { restartDispatches } from "../orchestration-v2/RestartContinuation.ts";
import { restartHeld, restartStopKind } from "../orchestration-v2/RestartStop.ts";
import { hostMemoryUsedPercent } from "../orchestration-v2/RunAdmission.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { isUnstartedScheduleStop } from "../scheduledTasks/unstartedScheduleRun.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as RoutingService from "../routing/RoutingService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as UsageService from "../usage/UsageService.ts";
import { isClaudeOnlyLane } from "./ClaudeOnlyLanes.ts";
import {
  BASE_OVERTIME_MULTIPLIER,
  HEARTBEAT_MS,
  LEASE_MS,
  PROVIDER_HOLD_RECHECK_MS,
  MAX_WAIT_NOTES,
  advanceCircuits,
  decide,
  describeAction,
  exhaustedRetries,
  providerWait,
  reduceActions,
  secondReadsDue,
  type DirectorAction,
  type DirectorWake,
  type KernelItem,
  type KernelState,
  type PendingEvidence,
  type PlannerReason,
  type RunExecutionTiming,
  type RunOutcome,
  type StartupRunReconciliation,
} from "./DirectorDecide.ts";
import { draftReport, isDraftItem } from "./draftItems.ts";
import * as DirectorDispatch from "./DirectorDispatch.ts";
import * as DirectorStore from "./DirectorStore.ts";
import * as ModelGuide from "./ModelGuide.ts";
import {
  blockedProviderKeysFor,
  claimCanary,
  describeCircuitTransition,
  findCanaryProvider,
  halfOpenCircuit,
  openCircuit,
  openProviderKeys,
  releaseCanary,
  selectionKeyOrInstance,
  startBlockedProviderKeysFor,
  type ProviderCircuitState,
} from "./ProviderCircuitBreaker.ts";
import {
  activeStandingRuleTextsFor,
  DIAGNOSIS_STEP,
  activeStandingRulesFor,
  itemStopChecks,
  stopRuleWords,
  stopSecondReadOn,
  stopTextHash,
} from "./DirectorPolicy.ts";
import { estimateRunCostUsd } from "./runCost.ts";
import * as Evidence from "./Evidence.ts";

/**
 * The single fiber that runs `decide`. It wakes on board changes, run and evidence reports, and a
 * 5-minute heartbeat.
 * - `director2.shadow` on: writes what it would do to the timeline, once per change, and touches
 *   nothing else. Shadow wins over `enabled`, so turning shadow off is the step to live.
 * - `director2.enabled` on and `shadow` off: persists each decision, then acts on it (start a
 *   run, stop a stalled one, check evidence, ask the planner).
 */
export class DirectorKernel extends Context.Service<
  DirectorKernel,
  {
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    /** Hands the kernel a fact: a run finished, a worker reported done, evidence was checked. */
    readonly wake: (wake: DirectorWake) => Effect.Effect<void>;
    /** Runs one decision now and returns its actions. Live side effects run in the background. */
    readonly step: (wake: DirectorWake) => Effect.Effect<ReadonlyArray<DirectorAction>>;
    /**
     * Waits for every side effect in flight and decides on the wakes they queued, until nothing
     * is left. For tests and diagnostics; the running kernel drains on its own.
     */
    readonly settle: Effect.Effect<void>;
  }
>()("t3/director/DirectorKernel") {}

/** Fallback review model when neither ModelGuide nor ServerSettings names one. */
const DEFAULT_SECOND_READ_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-fable-5-2",
};
const sameModelSelection = (a: ModelSelection, b: ModelSelection): boolean =>
  a.instanceId === b.instanceId && a.model === b.model;
const SECOND_READ_TIMEOUT = "3 minutes";
/** Second reads in flight at once; each is one review-model call. */
const SECOND_READS_AT_ONCE = 2;

const modeFromSettings = (settings: Director2Settings): DirectorKernelMode =>
  settings.shadow ? "shadow" : settings.enabled ? "live" : "off";

/**
 * What the planner may do in suggest mode: propose. Everything it adds stays a suggestion until
 * Owner presses Do it, so without these turns an outcome would never gain anything to approve.
 */
const isProposalAsk = (action: DirectorAction) =>
  action.type === "planner" &&
  (action.reason === "initiative_breakdown" || action.reason === "needs_lane");

/** Provider activity renews a lease at most this often, so a chatty run writes little. */
const PROGRESS_THROTTLE_MS = 60_000;

/** Shadow repeats the same decision every wake, since nothing changes; log each one once. */
const shadowKey = (action: DirectorAction) =>
  `${"itemId" in action && action.itemId !== null ? action.itemId : action.type === "planner" ? action.initiativeId : "board"}:${action.type}`;
const shadowSignature = (action: DirectorAction) => {
  switch (action.type) {
    case "dispatch":
      return action.laneAgentId;
    case "park":
      return action.handoff.reason;
    case "hold":
    case "board_hold":
    case "planner":
    case "interrupt":
      return String(action.reason);
    case "escalate":
      return action.question;
    case "requeue":
      return action.error;
    case "keep_waiting":
      return String(action.note);
    case "complete":
      return action.detail;
    case "charge":
      return String(action.usd);
    case "verify":
    case "renew":
      return "";
  }
};

/** Turn items that mean the worker is doing something even when it prints nothing. */
const WORKING_ITEM_TYPES: ReadonlySet<string> = new Set([
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
]);

const runOutcome = (status: string): RunOutcome | null =>
  status === "completed"
    ? "completed"
    : status === "interrupted" || status === "cancelled"
      ? "interrupted"
      : status === "failed" || status === "rolled_back"
        ? "failed"
        : null;

/**
 * What the board says about a failed run, read from its conversation. A zero-spend usage
 * refusal gets the account and reset explanation. Other failures keep the provider's error.
 */
export const failedRunDetail = (
  shell: {
    readonly modelSelection: { readonly instanceId: string };
    readonly lastError?: string | null | undefined;
    readonly lastErrorClass?: string | null | undefined;
    readonly usageLimitResetAt?: string | null | undefined;
  } | null,
  costUsd: number,
): string | null => {
  if (shell === null) return null;
  if (shell.lastErrorClass === "usage_limit" && costUsd === 0)
    return `The run stopped at once without doing any work: the account it runs on (${shell.modelSelection.instanceId}) is on a usage hold${shell.usageLimitResetAt ? ` until ${shell.usageLimitResetAt}` : ""}. It waits for the reset, or runs on another account if its agent's model is moved there.`;
  const error = shell.lastError?.trim();
  if (!error) return null;
  return `The run failed: ${error.length > 300 ? `${error.slice(0, 299)}…` : error}`;
};

/** What a failed run's wake carries beyond its status: the text, the failure class and the reset. */
export const failedRunInfo = (
  shell: Parameters<typeof failedRunDetail>[0],
  costUsd: number,
): {
  readonly detail?: string;
  readonly failureClass?: string;
  readonly resetAt?: string;
} => {
  const detail = failedRunDetail(shell, costUsd);
  return {
    ...(detail === null ? {} : { detail }),
    ...(shell?.lastErrorClass ? { failureClass: shell.lastErrorClass } : {}),
    ...(shell?.usageLimitResetAt ? { resetAt: shell.usageLimitResetAt } : {}),
  };
};

/** A comparable form of an item's acceptance lines, so a correction is noticed. */
const acceptanceKey = (acceptance: KernelItem["acceptance"]) =>
  acceptance
    .map((spec) =>
      Object.entries(spec)
        .map(([key, value]) => `${key}=${String(value)}`)
        .join("\u0001"),
    )
    .join("\u0002");

const PLANNER_ASK: Record<PlannerReason, string> = {
  initiative_breakdown:
    "This outcome has no work yet. Break it into items, each with one agent and checkable evidence. Add them with item_create, each with its jobKind (planning, build, review, copy, research or sweep) so the model guide picks its model.",
  item_failed_final: "Automatic retries stopped for this item.",
  dependency_failed: "This item depends on work that did not finish.",
  evidence_blocked: "This item's evidence is blocked.",
  director_triage:
    "A worker asked a question on this item. Inspect it first before involving Owner.",
  director_review:
    "This internal item finished without an automated acceptance check. Inspect the worker's output and approve, revise, or escalate.",
  item_failed_twice:
    "This item failed twice. Decide whether to change its spec, reassign it, split it, or ask Owner.",
  evidence_ambiguous:
    "The evidence for this item could not be checked automatically. Judge whether it is done, or ask Owner.",
  needs_lane: "This item has no agent. Assign the best-suited agent on the team.",
};

const RESTART_STOP_RESUME_WINDOW_MS = 3 * 60 * 60 * 1000;

const runEpochMs = (value: DateTime.Utc | string | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return DateTime.toEpochMillis(value);
};

/**
 * Follows orchestration-v2 `restartContinuationOfRunId` links from a tracked run id to the latest
 * continuation run in the chain, guarding against cycles.
 */
const resolveRunChain = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  startRunId: string,
): {
  readonly source: OrchestrationV2Run | undefined;
  readonly tip: OrchestrationV2Run | undefined;
  readonly continued: boolean;
} => {
  const source = runs.find((candidate) => candidate.id === startRunId);
  if (source === undefined) return { source: undefined, tip: undefined, continued: false };
  let tip = source;
  const seen = new Set<string>([source.id]);
  while (true) {
    let next: OrchestrationV2Run | undefined;
    for (const candidate of runs) {
      if (candidate.restartContinuationOfRunId !== tip.id || seen.has(candidate.id)) continue;
      if (next === undefined || (candidate.ordinal ?? 0) > (next.ordinal ?? 0)) next = candidate;
    }
    if (next === undefined) break;
    seen.add(next.id);
    tip = next;
  }
  return { source, tip, continued: tip.id !== source.id };
};

/**
 * Returns the full restart continuation chain containing `runId` (from earliest root to latest
 * tip) without cycles, or empty when `runId` is not present in `runs`.
 */
const resolveFullContinuationChain = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  runId: string,
): ReadonlyArray<OrchestrationV2Run> => {
  const byId = new Map(runs.map((run) => [run.id as string, run]));
  const anchor = byId.get(runId);
  if (anchor === undefined) return [];
  let root = anchor;
  const backSeen = new Set<string>([root.id]);
  while (root.restartContinuationOfRunId !== undefined) {
    const parent = byId.get(root.restartContinuationOfRunId);
    if (parent === undefined || backSeen.has(parent.id)) break;
    backSeen.add(parent.id);
    root = parent;
  }
  const chain: Array<OrchestrationV2Run> = [root];
  const fwdSeen = new Set<string>([root.id]);
  let tip = root;
  while (true) {
    let next: OrchestrationV2Run | undefined;
    for (const candidate of runs) {
      if (candidate.restartContinuationOfRunId !== tip.id || fwdSeen.has(candidate.id)) continue;
      if (next === undefined || (candidate.ordinal ?? 0) > (next.ordinal ?? 0)) next = candidate;
    }
    if (next === undefined) break;
    fwdSeen.add(next.id);
    chain.push(next);
    tip = next;
  }
  return chain;
};

const isAdmissionWaitingRun = (run: OrchestrationV2Run): boolean =>
  (run.status === "starting" && run.admissionHoldReason !== undefined) || run.status === "queued";

/**
 * Resolves authoritative execution timing for `item`'s current attempt from orchestration-v2 runs.
 * Returns `timing: null` when no authoritative timing is available (missing run record or a
 * lightweight test double that omits `startedAt` on a non-held run), allowing `DirectorDecide` to
 * fall back to `item.startedAt`.
 */
const resolveAttemptTiming = (
  item: KernelItem,
  runs: ReadonlyArray<OrchestrationV2Run>,
  now: number,
  gracefulStop?: string,
): {
  readonly timing: RunExecutionTiming | null;
  readonly tip: OrchestrationV2Run | undefined;
} => {
  const dispatchMs = item.startedAt === null ? null : Date.parse(item.startedAt);
  const chain = item.runId === null ? [] : resolveFullContinuationChain(runs, item.runId);
  const attemptRuns = new Map<string, OrchestrationV2Run>(chain.map((run) => [run.id, run]));
  let tip: OrchestrationV2Run | undefined = chain.length > 0 ? chain[chain.length - 1] : undefined;

  // Include the full restart continuation chain plus any sibling runs in the same attempt
  // (such as `keep_waiting` turns requested at or after this attempt's dispatch timestamp,
  // including the brief window after `keep_waiting` clears `item.runId` before `attachRun`).
  if (dispatchMs !== null && !Number.isNaN(dispatchMs)) {
    for (const run of runs) {
      if (attemptRuns.has(run.id)) continue;
      if (
        tip !== undefined &&
        tip.ordinal !== undefined &&
        run.ordinal !== undefined &&
        run.ordinal > tip.ordinal
      )
        continue;
      const requestedMs = runEpochMs(run.requestedAt);
      if (requestedMs !== null && requestedMs >= dispatchMs) {
        attemptRuns.set(run.id, run);
      }
    }
  }
  if (attemptRuns.size === 0) return { timing: null, tip: undefined };
  if (tip === undefined) {
    for (const run of attemptRuns.values()) {
      if (tip === undefined || (run.ordinal ?? 0) >= (tip.ordinal ?? 0)) {
        tip = run;
      }
    }
  }
  const resolvedTip = tip!;

  let earliestStartedMs: number | null = null;
  let sawExplicitStartedAt = false;
  for (const run of attemptRuns.values()) {
    if (run.startedAt !== undefined) sawExplicitStartedAt = true;
    const startedMs = runEpochMs(run.startedAt);
    if (startedMs !== null && (earliestStartedMs === null || startedMs < earliestStartedMs)) {
      earliestStartedMs = startedMs;
    }
  }

  // A restart stop and its linked successor delimit a period when this attempt could
  // not execute. Quiet time, ordinary sibling boundaries and clock jumps are not stops.
  // Keep the actual first start for lease/progress comparisons.
  const stopped =
    (resolvedTip.status === "cancelled" && resolvedTip.stoppedByRestart === true) ||
    resolvedTip.id === gracefulStop;
  let restartGapMs = 0;
  if (earliestStartedMs !== null && (stopped || attemptRuns.size > 1)) {
    const ordered = [...attemptRuns.values()].sort((a, b) => a.ordinal - b.ordinal);
    let through = earliestStartedMs;
    for (const [index, parent] of ordered.entries()) {
      const end = runEpochMs(parent.completedAt);
      const start = runEpochMs(parent.startedAt);
      if (end === null || end < through || end > now || (start !== null && end < start)) continue;
      const next = ordered[index + 1];
      const linked = next?.restartContinuationOfRunId === parent.id;
      if (
        !(linked && (parent.status === "interrupted" || parent.stoppedByRestart === true)) &&
        !(parent === resolvedTip && stopped)
      )
        continue;
      const resume =
        next === undefined
          ? now
          : (runEpochMs(next.startedAt) ?? runEpochMs(next.completedAt) ?? now);
      if (resume < end || resume > now) continue;
      restartGapMs += resume - end;
      through = resume;
    }
  }
  const restart = {
    ...(restartGapMs > 0 ? { restartGapMs } : {}),
    ...(stopped ? { restartStopped: true } : {}),
    ...(resolvedTip.restartContinuationOfRunId !== undefined &&
    (runOutcome(resolvedTip.status) === null || resolvedTip.status === "completed")
      ? { continuation: { runId: resolvedTip.id, completed: resolvedTip.status === "completed" } }
      : {}),
  };

  const admissionWaiting = isAdmissionWaitingRun(resolvedTip);
  const admissionWaitStartMs = admissionWaiting ? runEpochMs(resolvedTip.requestedAt) : null;
  const admissionWaitStartedAt =
    admissionWaitStartMs !== null
      ? DateTime.formatIso(DateTime.makeUnsafe(admissionWaitStartMs))
      : null;
  if (earliestStartedMs !== null) {
    return {
      tip: resolvedTip,
      timing: {
        ...restart,
        activeStartedAt: DateTime.formatIso(DateTime.makeUnsafe(earliestStartedMs)),
        admissionWaiting,
        ...(admissionWaitStartedAt !== null ? { admissionWaitStartedAt } : {}),
      },
    };
  }
  if (sawExplicitStartedAt || admissionWaiting) {
    return {
      tip: resolvedTip,
      timing: {
        ...restart,
        activeStartedAt: null,
        admissionWaiting,
      },
    };
  }
  return { tip: resolvedTip, timing: null };
};

const hasLaterNonQueuedRun = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  tip: OrchestrationV2Run,
): boolean =>
  tip.ordinal !== undefined &&
  runs.some(
    (candidate) =>
      candidate.id !== tip.id &&
      candidate.status !== "queued" &&
      candidate.ordinal !== undefined &&
      candidate.ordinal > tip.ordinal,
  );

const isNeverStartedRestartRun = (
  source: OrchestrationV2Run,
  tip: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
): boolean => {
  if (tip.id !== source.id) return false;
  if (
    source.status !== "cancelled" ||
    source.stoppedByRestart !== true ||
    source.startedAt !== null
  )
    return false;
  if (source.restartContinuationOfRunId !== undefined) return false;
  if (hasLaterNonQueuedRun(runs, source)) return false;
  if (
    source.activeAttemptId != null &&
    providerTurns.some((turn) => turn.runAttemptId === source.activeAttemptId)
  )
    return false;
  if (restartStopKind(source.id, turnItems) === "person" || restartHeld(source.id, turnItems))
    return false;
  const sourceItems = turnItems.filter((item) => item.runId === source.id);
  return isUnstartedScheduleStop(
    source.status,
    sourceItems.map((item) => ({
      type: item.type,
      id: item.id,
      forServerRestart: item.type === "run_interrupt_request" && item.forServerRestart === true,
    })),
  );
};

const hasPriorUnstartedRestartRun = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  source: OrchestrationV2Run,
): boolean =>
  runs.some(
    (candidate) =>
      candidate.id !== source.id &&
      (source.ordinal === undefined ||
        candidate.ordinal === undefined ||
        candidate.ordinal < source.ordinal) &&
      candidate.status === "cancelled" &&
      candidate.stoppedByRestart === true &&
      candidate.startedAt === null,
  );

// Evidence runs outside the decision fiber. A correction or new attempt can
// land before the result drains, even if the item is still verifying.
type KernelWake = DirectorWake & { readonly checkedRevision?: number };

const make = Effect.gen(function* () {
  const store = yield* DirectorStore.DirectorStore;
  const settings = yield* ServerSettingsService;
  const host = yield* HostResources.HostResources;
  const dispatch = yield* DirectorDispatch.DirectorDispatch;
  const evidence = yield* Evidence.Evidence;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const outbox = yield* Effect.serviceOption(EffectOutbox.EffectOutboxV2);
  const usage = yield* Effect.serviceOption(UsageService.UsageService);
  const textGeneration = yield* Effect.serviceOption(TextGeneration.TextGeneration);
  const modelGuide = yield* Effect.serviceOption(ModelGuide.ModelGuide);
  const routing = yield* Effect.serviceOption(RoutingService.RoutingService);
  const wakes = yield* Queue.unbounded<KernelWake>();
  const mode = yield* Ref.make<DirectorKernelMode>("off");
  // What shadow mode already recorded, rebuilt from the timeline when shadow mode starts.
  const shadowLog = new Map<string, string>();
  let shadowSeeded = false;
  const seedShadowLog = store.shadowSignatures.pipe(
    Effect.map((saved) => {
      shadowLog.clear();
      for (const [key, signature] of saved) shadowLog.set(key, signature);
      shadowSeeded = true;
    }),
  );
  /** Worker conversations of running items, so provider events find their item. */
  const tracked = new Map<
    ThreadId,
    { readonly itemId: DirectorItemId; runId: string; step?: string }
  >();
  const lastProgress = new Map<DirectorItemId, number>();
  const checking = new Set<DirectorItemId>();
  /** Items whose `dispatch.start` fiber is still in flight before `attachRun` finishes. */
  const inFlightDispatches = new Set<DirectorItemId>();
  /** Runs observed held in orchestration-v2 admission, keyed by `itemId:runId`. */
  const heldRuns = new Set<string>();
  /** When a previously admission-held run was released into provider startup before `startedAt`. */
  const admittedAtByRun = new Map<string, number>();
  /**
   * The last pending evidence read per verifying item, so a wait is visible on the timeline once
   * (again only when what was read changes) and the 24 hour question can say what was read.
   */
  const pendingEvidence = new Map<DirectorItemId, PendingEvidence>();
  /**
   * Items whose last run ended while the worker's own work was still pending (a background task
   * or watcher, or no evidence_submit yet). Read once by the evidence check that follows.
   */
  const endedWaiting = new Map<DirectorItemId, boolean>();
  /** Keep-waiting notes sent per item, for its current attempt only. */
  const notesSent = new Map<DirectorItemId, { readonly attempt: number; readonly count: number }>();
  /** When each item parked on a usage hold last had its hold read, for the once-a-minute limit. */
  const holdCheckedAt = new Map<DirectorItemId, number>();
  /** When each open provider circuit was last probed for quota hold lift, throttled per provider. */
  const holdCheckedAtByProvider = new Map<string, number>();
  /** Per-`(instanceId, model)` circuit breaker states. */
  const providerCircuits = new Map<string, ProviderCircuitState>();
  /** Last known `(instanceId:model)` key per item, preserved across retries and dispatch failures. */
  const itemLastProvider = new Map<DirectorItemId, string>();
  /** Short-lived cache for `resolveProvider` results keyed by item, revision, and circuit signature. */
  const resolvedProviderCache = new Map<
    DirectorItemId,
    {
      readonly revision: number;
      readonly sig: string;
      readonly at: number;
      readonly key: string | null;
    }
  >();
  /** The acceptance each verifying item was last checked against, so a correction re-checks. */
  const checkedAcceptance = new Map<DirectorItemId, string>();
  /** The last ambiguous verdict per item, so a repeat neither wakes the kernel nor is logged. */
  const lastAmbiguous = new Map<DirectorItemId, string>();
  let lastRecheck = 0;
  // Side effects outlive the step that decided them; they run in the kernel's own scope.
  const effects = yield* FiberSet.make();
  const runEffect = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("Director kernel effect failed", Cause.pretty(cause)),
      ),
    );
  const background = <A, E>(effect: Effect.Effect<A, E>) =>
    FiberSet.run(effects, runEffect(effect)).pipe(Effect.asVoid);
  const offer = (wake: KernelWake) => Queue.offer(wakes, wake).pipe(Effect.asVoid);

  /** Items whose second read is in flight, so a wake meanwhile starts no second call. */
  const reading = new Set<DirectorItemId>();
  /** Second reads made since the server started; they are not charged to the daily budget. */
  let secondReadsMade = 0;
  /**
   * One second read of a flagged item: the review model's verdict, or `stop` when it may not be
   * read now (`skipped`: the budget is spent, or an urgent job found no free slot), no review
   * model is reachable, or the call fails, times out or answers out of shape. Stored against the
   * item's text hash, so the same text is never read twice.
   */
  const resolveSecondReadModel = Effect.gen(function* () {
    const guide = Option.isSome(modelGuide) ? yield* modelGuide.value.current : null;
    const guidePick =
      guide === null
        ? null
        : ModelGuide.resolveItemModel({ guide, jobKind: "review", pinned: null });
    const currentSettings = yield* settings.getSettings;
    const configuredTextGen = currentSettings.textGenerationModelSelection?.model.trim()
      ? currentSettings.textGenerationModelSelection
      : null;

    const primary: ModelSelection =
      guidePick?.selection ?? configuredTextGen ?? DEFAULT_SECOND_READ_MODEL;
    const explicitFallback: ModelSelection | null =
      guidePick?.fallback ?? ModelGuide.fallbackForSelection(guide, primary);
    const failoverFallback: ModelSelection | null =
      explicitFallback ??
      (configuredTextGen !== null && !sameModelSelection(configuredTextGen, primary)
        ? configuredTextGen
        : !sameModelSelection(DEFAULT_SECOND_READ_MODEL, primary)
          ? DEFAULT_SECOND_READ_MODEL
          : null);

    const moved = Option.isSome(routing)
      ? yield* routing.value
          .scheduledRunAccount({
            current: primary,
            fallback: failoverFallback,
            what: "the stop-check second read",
            onlyWhenHeld: true,
          })
          .pipe(Effect.orElseSucceed(() => null))
      : null;

    const selected = moved?.selection ?? primary;
    const retryFallback =
      explicitFallback !== null && !sameModelSelection(explicitFallback, selected)
        ? explicitFallback
        : null;
    return { selected, retryFallback };
  });

  const secondRead = (
    item: KernelItem,
    skipped: string | null,
    standingRules: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      const stops = itemStopChecks(item);
      if (stops.length === 0) return;
      const matches = stops.map((stop) => ({ rule: stopRuleWords(stop), evidence: stop.evidence }));
      const rule = [...new Set(matches.map((match) => match.rule))].join("; ");
      const evidence = matches.map((match) => match.evidence).join(" | ");
      const failed = (reason: string) => ({ verdict: "stop" as const, reason });
      const record = (result: TextGeneration.StopCheckReviewResult, model: string) =>
        Effect.gen(function* () {
          const read: DirectorStopSecondRead = {
            verdict: result.verdict,
            rule,
            evidence: evidence.slice(0, 400),
            reason: result.reason.slice(0, 600),
            model,
            textHash: stopTextHash(item, standingRules),
            at: DateTime.formatIso(yield* DateTime.now),
          };
          yield* store.recordStopSecondRead({ itemId: item.id, read });
        });
      if (isClaudeOnlyLane(item.laneAgentId))
        return yield* record(failed("Private lane. Owner must review this stop."), "none");
      const review = Option.getOrUndefined(textGeneration)?.reviewStopCheck;
      const { selected, retryFallback } = yield* resolveSecondReadModel;
      let usedModel = selected.model;
      const runReview = (selection: ModelSelection) =>
        review!({
          cwd: process.cwd(),
          title: item.title,
          spec: item.spec,
          matches,
          ...(standingRules.length > 0 ? { standingRules } : {}),
          modelSelection: selection,
        }).pipe(
          Effect.timeoutOrElse({
            duration: SECOND_READ_TIMEOUT,
            orElse: () => Effect.succeed(failed("The second read took too long.")),
          }),
        );
      const verdict =
        skipped !== null
          ? failed(skipped)
          : review === undefined
            ? failed("No review model is available on this server.")
            : yield* runReview(selected).pipe(
                Effect.catchCause((primaryCause) =>
                  retryFallback === null
                    ? Effect.logWarning(
                        "Director second read failed",
                        Cause.pretty(primaryCause),
                      ).pipe(
                        Effect.as(failed("The second read failed, so the job waits for Owner.")),
                      )
                    : Effect.logWarning(
                        "Director second read primary model failed; trying fallback",
                        {
                          primary: selected.model,
                          fallback: retryFallback.model,
                          cause: Cause.pretty(primaryCause),
                        },
                      ).pipe(
                        Effect.andThen(
                          Effect.sync(() => {
                            usedModel = retryFallback.model;
                          }),
                        ),
                        Effect.andThen(runReview(retryFallback)),
                        Effect.catchCause((fallbackCause) =>
                          Effect.logWarning(
                            "Director second read fallback failed",
                            Cause.pretty(fallbackCause),
                          ).pipe(
                            Effect.as(
                              failed("The second read failed, so the job waits for Owner."),
                            ),
                          ),
                        ),
                      ),
                ),
              );
      if (skipped === null && review !== undefined) {
        secondReadsMade += 1;
        yield* Effect.logInfo("Director second read", {
          itemId: item.id,
          verdict: verdict.verdict,
          secondReadsSinceStart: secondReadsMade,
        });
      }
      yield* record(verdict, usedModel);
    }).pipe(
      // Free the slot before the wake, so the wake can start the next waiting read.
      Effect.ensuring(
        Effect.sync(() => reading.delete(item.id)).pipe(Effect.andThen(offer({ type: "changed" }))),
      ),
    );

  /**
   * Starts the second reads the board is waiting on, urgent first and then in dispatch order,
   * each once and at most `SECOND_READS_AT_ONCE` at a time; the rest start on a later wake. An
   * urgent job that finds no free slot is not left behind a backlog: it stops for Owner at once.
   */
  const startSecondReads = (state: KernelState) => {
    const due = secondReadsDue(state).filter((item) => !reading.has(item.id));
    const slots = Math.max(0, SECOND_READS_AT_ONCE - reading.size);
    const budgetSpent =
      state.limits.dailyBudgetUsd !== null && state.spentTodayUsd >= state.limits.dailyBudgetUsd;
    const starts: ReadonlyArray<readonly [KernelItem, string | null]> = [
      ...due
        .slice(0, slots)
        .map(
          (item) =>
            [
              item,
              budgetSpent ? "Today's budget is used up, so no second read was made." : null,
            ] as const,
        ),
      ...due
        .slice(slots)
        .filter((item) => item.priority === "urgent")
        .map(
          (item) =>
            [
              item,
              "Every second-read slot was busy, so this urgent job goes to Owner at once.",
            ] as const,
        ),
    ];
    return Effect.forEach(
      starts,
      ([item, skipped]) =>
        Effect.sync(() => reading.add(item.id)).pipe(
          Effect.andThen(
            background(
              secondRead(
                item,
                skipped,
                activeStandingRuleTextsFor(state.standingRules ?? [], item.laneAgentId),
              ),
            ),
          ),
        ),
      { discard: true },
    );
  };

  const titleOf = (state: KernelState, action: DirectorAction) =>
    "itemId" in action && action.itemId !== null
      ? (state.items.find((item) => item.id === action.itemId)?.title ?? null)
      : null;

  const logShadow = (state: KernelState, actions: ReadonlyArray<DirectorAction>) =>
    Effect.forEach(
      actions,
      (action) => {
        if (action.type === "renew") return Effect.void;
        const key = shadowKey(action);
        const signature = shadowSignature(action);
        if (shadowLog.get(key) === signature) return Effect.void;
        shadowLog.set(key, signature);
        const target = "itemId" in action && action.itemId !== null ? action.itemId : null;
        return store.appendEvent({
          kind: `shadow.${action.type}`,
          actor: "kernel",
          summary: `Would: ${describeAction(action, titleOf(state, action))}`,
          itemId: target,
          initiativeId:
            action.type === "planner"
              ? action.initiativeId
              : (state.items.find((item) => item.id === target)?.initiativeId ?? null),
          laneAgentId: action.type === "dispatch" ? action.laneAgentId : null,
          detail: { action, shadowKey: key, shadowSignature: signature },
        });
      },
      { discard: true },
    );

  const runCostUsd = estimateRunCostUsd(threads, usage, Option.some(settings));

  const plannerText = (
    state: KernelState,
    action: Extract<DirectorAction, { type: "planner" }>,
    current: DirectorKernelMode,
  ) => {
    const item =
      action.itemId === null ? undefined : state.items.find((i) => i.id === action.itemId);
    const error = action.handoff ? action.handoff.error : item?.lastError;
    const activeRules =
      item?.laneAgentId != null
        ? activeStandingRulesFor(state.standingRules ?? [], item.laneAgentId)
        : (state.standingRules ?? []).filter(
            (rule) => rule.active && !isClaudeOnlyLane(rule.laneAgentId),
          );
    const standingRuleLines = activeRules.map((rule) =>
      rule.scope === "lane" && rule.laneAgentId
        ? `- [${rule.laneAgentId}] ${rule.ruleText}`
        : `- [board] ${rule.ruleText}`,
    );
    return [
      `Director kernel: ${PLANNER_ASK[action.reason]}`,
      ...(action.handoff?.reason === "final_failure" && (item?.attempts ?? 0) >= 2
        ? [DIAGNOSIS_STEP]
        : []),
      ...(action.handoff?.reason === "director_triage"
        ? [
            "Chief-of-Staff Triage Protocol: First call item_inspect on this item (and search KB/codebase if needed) to see the worker's transcript, events, check-ins, and standing rules.",
            "- If you can answer from standing rules, KB, codebase, or operational judgment (and it is NOT an ironclad hard stop), call item_answer directly so the worker keeps moving without interrupting Owner.",
            "- If it is obsolete or duplicate, close it with item_close and a clear note. If it needs a spec/lane/model fix, use item_update or item_assign.",
            "- ONLY if it genuinely requires the owner's executive judgment or an ironclad hard stop, call item_escalate_to_owner with a plain question, your clear recommendation, what you already checked, and 2-4 short choices.",
          ]
        : action.handoff?.reason === "director_review"
          ? [
              "Completion Review Protocol: First call item_inspect on this item to review the worker's summary and transcript.",
              "- If the internal work is complete and solid (and not a hard stop), call item_answer with decision='approve' to mark it done without bothering Owner.",
              "- If it needs revision or verifiable acceptance checks, use item_update or item_answer with feedback to send it back to the worker.",
              "- Only call item_escalate_to_owner if the owner's judgment is genuinely required.",
            ]
          : action.handoff
            ? [
                "The item is parked. Call item_inspect first to see why it stopped. Use item_update to change the work or its model, or item_assign to hand it off with a fresh attempt budget. Close obsolete work with item_close and a note. Use item_escalate_to_owner only for a real owner decision, with your recommendation.",
              ]
            : []),
      ...(item
        ? [
            "",
            `Item ${item.id}: "${item.title}" (state ${action.handoff ? "queued for Director review" : item.state}, attempt ${item.attempts} of ${item.maxAttempts}, agent ${item.laneAgentId ?? "none"}).`,
            item.spec,
            ...(item.question ? [`Worker's question: ${item.question}`] : []),
            ...(item.questionChoices && item.questionChoices.length > 0
              ? [`Worker's choices: ${item.questionChoices.join(" | ")}`]
              : []),
            ...(error && error !== item.question ? [`Last problem: ${error}`] : []),
          ]
        : []),
      ...(action.initiativeId ? ["", `Outcome ${action.initiativeId}.`] : []),
      ...(standingRuleLines.length > 0
        ? [
            "",
            "Standing rules approved by Owner (apply these preferences instead of re-asking Owner; ironclad hard-stop rules below still apply):",
            ...standingRuleLines,
          ]
        : []),
      "",
      "You are the Director: you plan and hand work to the agents on the team, and the kernel starts and checks it. Read board_status first, then use the Director board tools. This request is yours to act on, whatever your older profile text says about adopted responsibilities or not creating work.",
      ...(current === "shadow"
        ? [
            "The board is in suggest mode: what you add waits for Owner to press Do it, so propose freely and start nothing yourself.",
          ]
        : []),
      "Before escalating engineering work, check the current review model guide, PR head, and related board items. Reuse one conflict repair per PR. Routine independent reviewer assignment and standing merge instructions belong to engineering. Require a fresh review when the head changes and respect all thread finish hard stops.",
      "If approval is already recorded, check completion separately. State the outstanding owner action without asking for the same approval again.",
      "Never send client messages, buy, delete data or change pricing; those go to Owner.",
    ].join("\n");
  };

  const notesFor = (item: KernelItem) => {
    const entry = notesSent.get(item.id);
    return entry !== undefined && entry.attempt === item.attempts ? entry.count : 0;
  };

  const verify = (item: KernelItem) =>
    checking.has(item.id)
      ? Effect.void
      : Effect.gen(function* () {
          checking.add(item.id);
          const workerWaiting = endedWaiting.get(item.id) === true;
          endedWaiting.delete(item.id);
          const acceptance = acceptanceKey(item.acceptance);
          checkedAcceptance.set(item.id, acceptance);
          const result = yield* evidence
            .check({ acceptance: item.acceptance, projectId: item.projectId })
            .pipe(Effect.ensuring(Effect.sync(() => checking.delete(item.id))));
          if (result.verdict === "pending" || result.verdict === "ambiguous") {
            const current = yield* store.workerEvidence(item.id);
            if (current.state !== "verifying" || current.revision !== item.revision) {
              yield* offer({ type: "changed" });
              return;
            }
          }
          // Pending (checks running, a site not answering) is tried again on a later heartbeat.
          if (result.verdict === "pending") {
            lastAmbiguous.delete(item.id);
            const previous = pendingEvidence.get(item.id);
            pendingEvidence.set(item.id, {
              detail: result.detail,
              pullRequestOpen: result.pullRequestOpen === true,
              ...(result.siteHold && { siteHold: result.siteHold }),
            });
            if (
              previous?.detail === result.detail &&
              previous.siteHold?.dueAt === result.siteHold?.dueAt &&
              previous.siteHold?.target === result.siteHold?.target
            )
              return;
            yield* store
              .appendEvent({
                kind: "item.evidence_pending",
                actor: "kernel",
                summary: `Evidence not settled yet: ${result.detail}`,
                itemId: item.id,
                initiativeId: item.initiativeId,
                laneAgentId: item.laneAgentId,
                detail: {
                  detail: result.detail,
                  pullRequestOpen: result.pullRequestOpen === true,
                  attempt: item.attempts,
                  ...(result.siteHold && { siteHold: result.siteHold }),
                  nextStep: result.siteHold
                    ? "Keep checking for a merge during the site hold. Reassess the hold at its deadline."
                    : "Recheck the pending evidence on the next heartbeat.",
                },
              })
              .pipe(Effect.ignore);
            return;
          }
          pendingEvidence.delete(item.id);
          // An unclear line asks the planner once; read again with the same answer, it is not
          // news, so it neither wakes the kernel nor lands on the timeline again.
          if (result.verdict === "ambiguous") {
            const signature = `${acceptance}\n${result.detail}`;
            if (lastAmbiguous.get(item.id) === signature) return;
            lastAmbiguous.set(item.id, signature);
            yield* store
              .appendEvent({
                kind: "item.evidence_ambiguous",
                actor: "kernel",
                summary: `Evidence could not be checked: ${result.detail}`,
                itemId: item.id,
                initiativeId: item.initiativeId,
                laneAgentId: item.laneAgentId,
                detail: { detail: result.detail },
              })
              .pipe(Effect.ignore);
          } else lastAmbiguous.delete(item.id);
          const report = isDraftItem(item)
            ? yield* store.eventsPage({ itemId: item.id, limit: 50 }).pipe(
                Effect.map((page) => draftReport(page.events, item)),
                Effect.orElseSucceed(() => null),
              )
            : null;
          yield* offer({
            type: "evidence_result",
            itemId: item.id,
            checkedRevision: item.revision,
            verdict: result.verdict,
            detail: result.detail,
            ...(report === null ? {} : { report }),
            ...(workerWaiting ? { workerWaiting, notesSent: notesFor(item) } : {}),
          });
        });

  /**
   * Whether a worker's turn ended with its own work still pending: a background task or watcher
   * in its conversation, or no evidence_submit in this attempt. Unreadable counts as not waiting,
   * so the plain failure path stays as it was.
   */
  const workerStillWaiting = (threadId: ThreadId, itemId: DirectorItemId) =>
    Effect.gen(function* () {
      const records = yield* threads.getThreadRecords(threadId, ["providerThreads"]);
      if (
        records.providerThreads.some((thread) => (thread.pendingBackgroundTasks?.length ?? 0) > 0)
      )
        return true;
      const page = yield* store.eventsPage({ itemId, limit: 50 });
      // Newest first: a report before the attempt's dispatch is from this attempt.
      for (const event of page.events) {
        if (event.kind === "item.reported") return false;
        if (event.kind === "item.dispatch") return true;
      }
      return true;
    }).pipe(Effect.orElseSucceed(() => false));

  /** Notes, before a completed run is reported, whether its worker stopped too early. */
  const noteEnded = (threadId: ThreadId, itemId: DirectorItemId, outcome: RunOutcome) =>
    outcome !== "completed"
      ? Effect.sync(() => endedWaiting.delete(itemId))
      : workerStillWaiting(threadId, itemId).pipe(
          Effect.tap((waiting) => Effect.sync(() => endedWaiting.set(itemId, waiting))),
        );

  const waitNote = (item: KernelItem, note: number, detail: string) =>
    [
      `The board checked your evidence when your turn ended, and it does not pass yet: ${detail}`,
      "",
      "Your turn ended while your own work was still pending (a background command or watcher, or no evidence_submit yet). Ending a turn does not wait for a watcher, and the board does not wake you when one finishes.",
      "Keep working in the foreground now: run the remaining wait as a foreground command with a long timeout writing to a log, and if it has not ended, block on that log, for example `timeout 570 tail -n +1 -f <log> | grep -m1 '^EXIT'`, until it ends. Then make sure the evidence is in place, call evidence_submit, and end your turn.",
      `This is note ${note} of ${MAX_WAIT_NOTES} for attempt ${item.attempts}; after the last one a failing check counts as a failed attempt.`,
    ].join("\n");

  const hasActiveCircuits = (): boolean => {
    for (const circuit of providerCircuits.values()) {
      if (circuit.status === "open" || circuit.status === "half_open") return true;
    }
    return false;
  };

  const circuitSignature = (now: number): string => {
    const parts: string[] = [];
    for (const [key, circuit] of providerCircuits) {
      if (circuit.status === "open") {
        const active = circuit.openUntilMs === null || now < circuit.openUntilMs;
        parts.push(`${key}:${active ? "open" : "open_expired"}`);
      } else if (circuit.status === "half_open") {
        parts.push(`${key}:half_open:${circuit.canaryItemId ?? ""}`);
      }
    }
    parts.sort();
    return parts.join("|");
  };

  /**
   * Resolves each open item's target `(instanceId:model)` circuit key, passing currently blocked
   * circuits so fallback-capable items resolve onto healthy fallbacks while pinned and
   * private/Claude-only items preserve their isolation.
   *
   * To bound per-wake work:
   * - In steady state (no `open`/`half_open` circuits), only items parked on `provider_limit` call
   *   `resolveProvider` (so post-restart seeding still resolves them); other queued items use their
   *   cheap static model/history key.
   * - When circuits are active, statically ineligible queued items (questions, unresolved
   *   dependencies, paused lane/initiative, handling handoffs) skip `resolveProvider`, and results
   *   for eligible items are cached by `(itemId, revision, circuitSignature)` for up to a minute.
   */
  const resolveItemProviders = (
    state: KernelState,
    wake: KernelWake,
    now: number,
  ): Effect.Effect<Map<DirectorItemId, string>> =>
    Effect.gen(function* () {
      const activeCircuits = hasActiveCircuits();
      const blockedProviders = blockedProviderKeysFor(providerCircuits, now);
      const sig = circuitSignature(now);
      const providers = new Map<DirectorItemId, string>();
      const openItemIds = new Set(state.items.map((item) => item.id));
      for (const cachedId of resolvedProviderCache.keys()) {
        if (!openItemIds.has(cachedId)) resolvedProviderCache.delete(cachedId);
      }
      const initiativesById = new Map(state.initiatives.map((init) => [init.id, init]));
      const lanesById = new Map(state.lanes.map((lane) => [lane.agentId, lane]));
      const fallbackKey = (item: KernelState["items"][number]) =>
        selectionKeyOrInstance(item.ranOn?.selection) ??
        itemLastProvider.get(item.id) ??
        selectionKeyOrInstance(item.model?.selection) ??
        null;
      const staticKey = (item: KernelState["items"][number]) =>
        selectionKeyOrInstance(item.model?.selection) ??
        selectionKeyOrInstance(item.ranOn?.selection) ??
        itemLastProvider.get(item.id) ??
        null;
      const isStaticallyIneligible = (item: KernelState["items"][number]): boolean => {
        if (item.question !== null || item.handlingReason != null || item.laneAgentId === null)
          return true;
        if (item.dependsOn.some((depId) => openItemIds.has(depId))) return true;
        if (item.initiativeId !== null) {
          const initiative = initiativesById.get(item.initiativeId);
          if (initiative !== undefined && initiative.status !== "active") return true;
        }
        const lane = lanesById.get(item.laneAgentId);
        if (lane?.paused) return true;
        return false;
      };
      for (const item of state.items) {
        if (item.state === "running" || item.state === "verifying") {
          const key = fallbackKey(item);
          if (key !== null) providers.set(item.id, key);
          continue;
        }
        if (item.state === "queued") {
          const needsSeedResolution =
            item.holdReason === "provider_limit" || providerWait(item, now);
          if (
            dispatch.resolveProvider === undefined ||
            (!activeCircuits && !needsSeedResolution) ||
            (activeCircuits && !needsSeedResolution && isStaticallyIneligible(item))
          ) {
            const key = staticKey(item);
            if (key !== null) providers.set(item.id, key);
            continue;
          }
          const cached = resolvedProviderCache.get(item.id);
          if (
            cached !== undefined &&
            cached.revision === item.revision &&
            cached.sig === sig &&
            wake.type !== "heartbeat" &&
            wake.type !== "startup" &&
            now - cached.at < PROVIDER_HOLD_RECHECK_MS
          ) {
            if (cached.key !== null) providers.set(item.id, cached.key);
            continue;
          }
          const key = yield* dispatch
            .resolveProvider(
              item,
              blockedProviders.size > 0 ? { openProviders: blockedProviders } : undefined,
            )
            .pipe(Effect.orElseSucceed(() => fallbackKey(item)));
          resolvedProviderCache.set(item.id, { revision: item.revision, sig, at: now, key });
          if (key !== null) providers.set(item.id, key);
        }
      }
      if (
        (wake.type === "dispatch_failed" || wake.type === "run_finished") &&
        wake.providerKey != null &&
        wake.providerKey.length > 0
      ) {
        itemLastProvider.set(wake.itemId, wake.providerKey);
        providers.set(wake.itemId, wake.providerKey);
      }
      return providers;
    });

  /**
   * Of the items waiting on a provider usage hold, those the hold no longer stops: it was lifted
   * or narrowed to other models, or the item's model moved to an account without one. Threads
   * re-read the quota on every turn; a parked item has no turn, so it is read here on each wake.
   * Also tracks which open provider circuits had their underlying `(instanceId, model)` quota hold
   * lifted, throttled per provider rather than per queued item.
   */
  const checkProviderHolds = (
    state: KernelState,
    itemProviders: ReadonlyMap<DirectorItemId, string>,
    now: number,
  ) =>
    Effect.gen(function* () {
      const waiting = state.items.filter((item) => providerWait(item, now));
      const openProviders = openProviderKeys(providerCircuits, now);
      const circuitHeldIds = new Set(
        state.items
          .filter(
            (item) =>
              item.state === "queued" &&
              item.holdReason === "provider_limit" &&
              openProviders.has(itemProviders.get(item.id) ?? ""),
          )
          .map((item) => item.id),
      );
      for (const id of holdCheckedAt.keys()) {
        if (!waiting.some((item) => item.id === id) && !circuitHeldIds.has(id)) {
          holdCheckedAt.delete(id);
        }
      }
      for (const providerKey of holdCheckedAtByProvider.keys()) {
        if (!openProviders.has(providerKey)) {
          holdCheckedAtByProvider.delete(providerKey);
        }
      }
      // A burst of board changes wakes the kernel many times a minute; each item's hold is read
      // at most once a minute, and the 5-minute heartbeat reads it on a quiet board.
      const due = waiting.filter(
        (item) => now - (holdCheckedAt.get(item.id) ?? -Infinity) >= PROVIDER_HOLD_RECHECK_MS,
      );
      const liftedItems = new Set<DirectorItemId>();
      const liftedProviders = new Set<string>();
      const checkedProviders = new Set<string>();
      const hasDirectProviderCheck = dispatch.providerKeyHeld !== undefined;
      for (const item of due) {
        holdCheckedAt.set(item.id, now);
        const providerKey = itemProviders.get(item.id);
        const held = yield* dispatch.providerHeld(item);
        if (!held) {
          liftedItems.add(item.id);
        }
        if (!hasDirectProviderCheck && providerKey !== undefined) {
          checkedProviders.add(providerKey);
          holdCheckedAtByProvider.set(providerKey, now);
          if (!held) liftedProviders.add(providerKey);
        }
      }
      // Probe each open circuit at most once per minute per provider so lifting the quota hold can
      // transition the circuit to half_open. When `providerKeyHeld` is available, check the exact
      // `(instanceId, model)` quota directly so a fallback-capable item cannot falsely lift an open
      // primary circuit.
      for (const providerKey of openProviders) {
        if (checkedProviders.has(providerKey)) continue;
        if (
          now - (holdCheckedAtByProvider.get(providerKey) ?? -Infinity) <
          PROVIDER_HOLD_RECHECK_MS
        )
          continue;
        if (dispatch.providerKeyHeld !== undefined) {
          holdCheckedAtByProvider.set(providerKey, now);
          checkedProviders.add(providerKey);
          const held = yield* dispatch.providerKeyHeld(providerKey);
          if (!held) liftedProviders.add(providerKey);
          continue;
        }
        const sample = state.items.find(
          (item) =>
            item.state === "queued" &&
            item.holdReason === "provider_limit" &&
            itemProviders.get(item.id) === providerKey,
        );
        if (sample === undefined) continue;
        holdCheckedAtByProvider.set(providerKey, now);
        holdCheckedAt.set(sample.id, now);
        checkedProviders.add(providerKey);
        const held = yield* dispatch.providerHeld(sample);
        if (!held) liftedProviders.add(providerKey);
      }
      return { liftedItems, liftedProviders };
    });

  /**
   * Seeds circuit state when the kernel starts (or observes) items already parked on
   * `provider_limit` with no in-memory circuit entry yet, preventing a post-restart thundering herd.
   */
  const seedProviderCircuits = (
    state: KernelState,
    itemProviders: ReadonlyMap<DirectorItemId, string>,
    liftedItems: ReadonlySet<DirectorItemId>,
    now: number,
  ) => {
    const parkedByProvider = new Map<string, Array<KernelState["items"][number]>>();
    for (const item of state.items) {
      if (item.state !== "queued") continue;
      if (item.holdReason !== "provider_limit" || item.usageLimitHold !== true) continue;
      const providerKey = itemProviders.get(item.id);
      if (providerKey === undefined || providerCircuits.has(providerKey)) continue;
      const list = parkedByProvider.get(providerKey) ?? [];
      list.push(item);
      parkedByProvider.set(providerKey, list);
    }
    for (const [providerKey, items] of parkedByProvider) {
      const stillWaiting = items.filter(
        (item) => providerWait(item, now) && !liftedItems.has(item.id),
      );
      if (stillWaiting.length > 0) {
        const earliestReset = Math.min(
          ...stillWaiting
            .map((item) =>
              item.nextAttemptAt === null ? Infinity : Date.parse(item.nextAttemptAt),
            )
            .filter((ts) => Number.isFinite(ts) && ts > now),
        );
        providerCircuits.set(
          providerKey,
          openCircuit(now, {
            openUntilMs: Number.isFinite(earliestReset) ? earliestReset : null,
            consecutiveTrips: 1,
            reason: `Seeded open circuit for ${providerKey} from parked provider_limit items.`,
          }),
        );
      } else {
        providerCircuits.set(
          providerKey,
          halfOpenCircuit(now, {
            consecutiveTrips: 1,
            reason: `Seeded half-open circuit for ${providerKey} to probe with a single canary.`,
          }),
        );
      }
    }
  };

  /**
   * Reads authoritative execution timing from orchestration-v2 for active runs (and for a
   * verifying item during `evidence_result` so `keep_waiting` excludes queue wait too), plus
   * live worker busy signals whenever a running item's lease has expired.
   */
  const applyAdmissionTransition = (
    itemId: DirectorItemId,
    tip: OrchestrationV2Run | undefined,
    timing: RunExecutionTiming | null,
    now: number,
  ): RunExecutionTiming | null => {
    if (tip === undefined) return timing;
    const runKey = `${itemId}:${tip.id}`;
    if (isAdmissionWaitingRun(tip)) {
      heldRuns.add(runKey);
      admittedAtByRun.delete(runKey);
      return timing;
    }
    if (tip.status === "starting" && tip.startedAt === null && heldRuns.has(runKey)) {
      const admittedMs = admittedAtByRun.get(runKey) ?? now;
      admittedAtByRun.set(runKey, admittedMs);
      return timing === null
        ? null
        : { ...timing, admittedAt: DateTime.formatIso(DateTime.makeUnsafe(admittedMs)) };
    }
    if (tip.startedAt !== null && tip.startedAt !== undefined) {
      heldRuns.delete(runKey);
      admittedAtByRun.delete(runKey);
    }
    return timing;
  };

  const inspectActiveRuns = (state: KernelState, wake: DirectorWake, now: number) =>
    Effect.forEach(
      state.items.filter(
        (item) =>
          item.threadId != null &&
          (item.state === "running" ||
            (item.state === "queued" && item.runId !== null && item.startedAt !== null) ||
            (item.state === "verifying" &&
              wake.type === "evidence_result" &&
              wake.itemId === item.id)),
      ),
      (item) => {
        const leaseExpired =
          item.state === "running" &&
          item.leaseExpiresAt != null &&
          Date.parse(item.leaseExpiresAt) <= now;
        const pastBaseOvertime =
          item.state === "running" &&
          item.startedAt != null &&
          now - Date.parse(item.startedAt) >=
            BASE_OVERTIME_MULTIPLIER * item.expectedMinutes * 60_000;
        const read =
          leaseExpired || pastBaseOvertime
            ? threads.getThreadRecords(item.threadId!, ["runs", "turnItems", "providerThreads"], {
                turnItemStatuses: ["running"],
              })
            : threads
                .getThreadRecords(item.threadId!, ["runs"])
                .pipe(Effect.map(({ runs }) => ({ runs, turnItems: [], providerThreads: [] })));
        return Effect.gen(function* () {
          const records = yield* read;
          const runs = records.runs;
          const initial = resolveAttemptTiming(item, runs, now);
          const tip = initial.tip;
          let resolvedTiming = initial.timing;
          if (tip?.status === "interrupted") {
            const stops = yield* threads.getThreadRecords(item.threadId!, ["turnItems"], {
              turnItemRunIds: [tip.id],
              turnItemTypes: ["run_interrupt_request"],
            });
            if (restartStopKind(tip.id, stops.turnItems) === "server_restart")
              resolvedTiming = resolveAttemptTiming(item, runs, now, tip.id).timing;
          }
          const timing = applyAdmissionTransition(item.id, tip, resolvedTiming, now);
          const tipId = tip?.id ?? item.runId;
          const busy =
            (leaseExpired || pastBaseOvertime) &&
            ((tip !== undefined && isAdmissionWaitingRun(tip)) ||
              records.turnItems.some(
                (turnItem) =>
                  (turnItem.runId === undefined || turnItem.runId === tipId) &&
                  WORKING_ITEM_TYPES.has(turnItem.type),
              ) ||
              records.providerThreads.some(
                (thread) => (thread.pendingBackgroundTasks?.length ?? 0) > 0,
              ));
          return { itemId: item.id, busy, timing };
        }).pipe(
          // An unreadable thread falls back to quiet and `item.startedAt`, as before.
          Effect.catchCause(() => Effect.succeed(null)),
        );
      },
    ).pipe(
      Effect.map((entries) => {
        const busyItems = new Set<DirectorItemId>();
        const runTiming = new Map<DirectorItemId, RunExecutionTiming>();
        for (const entry of entries) {
          if (entry === null) continue;
          if (entry.busy) busyItems.add(entry.itemId);
          if (entry.timing !== null) runTiming.set(entry.itemId, entry.timing);
        }
        return { busyItems, runTiming };
      }),
    );

  /** Why a failed run failed, from its conversation; empty (today's status-only wake) otherwise. */
  const failureInfo = (threadId: ThreadId, outcome: RunOutcome, costUsd: number) =>
    outcome !== "failed"
      ? Effect.succeed({})
      : threads.getThreadShell(threadId).pipe(
          Effect.map((shell) => ({
            ...failedRunInfo(shell, costUsd),
            ...(selectionKeyOrInstance(shell?.modelSelection)
              ? { providerKey: selectionKeyOrInstance(shell?.modelSelection) }
              : {}),
          })),
          Effect.orElseSucceed(() => ({})),
        );

  /**
   * Checks whether orchestration-v2 still has a restart continuation pending for `tip`, either via
   * the crash-recovery outbox (`effect:restart-continuation:<runId>`) or via graceful
   * `server_restart` resumption.
   */
  const continuationPending = (
    tip: OrchestrationV2Run,
    runs: ReadonlyArray<OrchestrationV2Run>,
    turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
    continueAfterUpdate: boolean,
    now: number,
  ) =>
    Effect.gen(function* () {
      if (hasLaterNonQueuedRun(runs, tip)) return "none" as const;
      const stop = restartStopKind(tip.id, turnItems);
      if (stop === "person" || restartHeld(tip.id, turnItems)) return "none" as const;
      if (tip.status === "cancelled" && tip.stoppedByRestart === true) {
        if (Option.isSome(outbox)) {
          const effect = yield* outbox.value
            .get(`effect:restart-continuation:${tip.id}`)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isSome(effect)) {
            if (effect.value.status === "pending" || effect.value.status === "running")
              return "pending" as const;
            if (effect.value.status === "succeeded") return "recheck" as const;
          }
          return "none" as const;
        }
        // Without EffectOutboxV2 wired (unit tests), wait up to LEASE_MS for started restart runs
        // when automatic continuation is enabled.
        if (
          continueAfterUpdate &&
          (tip.startedAt !== null || tip.restartContinuationOfRunId !== undefined)
        ) {
          const completedAt = runEpochMs(tip.completedAt);
          if (completedAt === null || now - completedAt <= LEASE_MS) return "pending" as const;
        }
        return "none" as const;
      }
      if (tip.status === "interrupted" && stop === "server_restart" && continueAfterUpdate) {
        const completedAt = runEpochMs(tip.completedAt);
        if (completedAt !== null && now - completedAt <= RESTART_STOP_RESUME_WINDOW_MS)
          return "pending" as const;
      }
      return "none" as const;
    });

  const continueAfterUpdateFor = (
    allSettings: Parameters<typeof resolveProjectSettings>[0],
    projectId: KernelItem["projectId"],
  ) =>
    projectId
      ? resolveProjectSettings(allSettings, projectId).settings.continueThreadsAfterServerUpdate
      : allSettings.continueThreadsAfterServerUpdate;

  const alreadyResumedUnstartedRestart = (
    itemId: DirectorItemId,
    source: OrchestrationV2Run,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) =>
    Effect.gen(function* () {
      if (hasPriorUnstartedRestartRun(runs, source)) return true;
      // The timeline API returns JSON text. Query the persisted reason directly,
      // even when the original run has aged out of the thread's history.
      return yield* store.hasRestartRefund(itemId);
    });

  /**
   * Reconciles each running item on a `startup` wake against orchestration-v2 runs, restart
   * continuations, and the effect outbox so server restarts neither duplicate active/pending runs
   * nor lose never-started `stoppedByRestart` runs.
   */
  const inspectStartupRuns = (
    state: KernelState,
    wake: Extract<DirectorWake, { type: "startup" }>,
    allSettings: Parameters<typeof resolveProjectSettings>[0],
    now: number,
  ) =>
    Effect.forEach(
      state.items.filter(
        (item) =>
          item.state === "running" &&
          item.question === null &&
          (wake.itemId === undefined || item.id === wake.itemId),
      ),
      (item) =>
        Effect.gen(function* (): Effect.fn.Return<
          readonly [DirectorItemId, StartupRunReconciliation] | null,
          DirectorBoardError
        > {
          if (inFlightDispatches.has(item.id)) {
            return [
              item.id,
              {
                status: "active",
                ...(item.runId !== null ? { runId: item.runId } : {}),
              },
            ] as const;
          }
          if (item.threadId === null) return null;
          const readRecords = () =>
            threads.getThreadRecords(item.threadId!, ["runs", "turnItems", "providerTurns"]);
          const initial = yield* readRecords().pipe(Effect.orElseSucceed(() => null));
          if (initial === null) return null;
          if (item.runId === null) {
            const active = [...initial.runs]
              .toSorted((a, b) => (b.ordinal ?? 0) - (a.ordinal ?? 0))
              .find((run) => runOutcome(run.status) === null);
            return active === undefined
              ? null
              : ([item.id, { status: "active", runId: active.id }] as const);
          }
          let records = initial;
          let { source, tip } = resolveRunChain(records.runs, item.runId);
          if (source === undefined || tip === undefined) return null;

          const projectId = records.thread?.projectId ?? item.projectId;
          const continueAfterUpdate = continueAfterUpdateFor(allSettings, projectId);

          if (runOutcome(tip.status) === null) {
            return [item.id, { status: "active", runId: tip.id }] as const;
          }
          if (tip.status === "completed") {
            return [item.id, { status: "completed", runId: tip.id }] as const;
          }

          const pending = yield* continuationPending(
            tip,
            records.runs,
            records.turnItems ?? [],
            continueAfterUpdate,
            now,
          );
          if (pending === "recheck") {
            const refreshed = yield* readRecords().pipe(Effect.orElseSucceed(() => null));
            if (refreshed !== null) {
              records = refreshed;
              const nextChain = resolveRunChain(records.runs, item.runId);
              if (nextChain.source !== undefined && nextChain.tip !== undefined) {
                source = nextChain.source;
                tip = nextChain.tip;
                if (runOutcome(tip.status) === null)
                  return [item.id, { status: "active", runId: tip.id }] as const;
                if (tip.status === "completed")
                  return [item.id, { status: "completed", runId: tip.id }] as const;
              }
            }
          } else if (pending === "pending") {
            return [item.id, { status: "continuation_pending", runId: tip.id }] as const;
          }

          if (
            isNeverStartedRestartRun(
              source,
              tip,
              records.runs,
              records.turnItems ?? [],
              records.providerTurns ?? [],
            )
          ) {
            const alreadyResumed = yield* alreadyResumedUnstartedRestart(
              item.id,
              source,
              records.runs,
            );
            if (!alreadyResumed) {
              return [item.id, { status: "unstarted_restart", runId: source.id }] as const;
            }
            return [
              item.id,
              {
                status: "failed",
                runId: source.id,
                outcome: "interrupted",
                detail: "The server restarted again before this run started.",
              },
            ] as const;
          }

          // A started run stopped by restart with no continuation pending falls back to verifying
          // evidence so completed work is not discarded before any retry.
          if (tip.status === "cancelled" && tip.stoppedByRestart === true) return null;

          const outcome = runOutcome(tip.status);
          if (outcome === null || outcome === "completed") {
            return [item.id, { status: "completed", runId: tip.id }] as const;
          }
          const costUsd = yield* runCostUsd(item.threadId, tip.id);
          const failure = yield* failureInfo(item.threadId, outcome, costUsd);
          return [
            item.id,
            {
              status: "failed",
              runId: tip.id,
              outcome,
              ...failure,
              costUsd,
            },
          ] as const;
        }),
    ).pipe(
      Effect.map(
        (entries) =>
          new Map<DirectorItemId, StartupRunReconciliation>(
            entries.filter(
              (entry): entry is readonly [DirectorItemId, StartupRunReconciliation] =>
                entry !== null,
            ),
          ),
      ),
    );

  /** Reports a run that already ended, following any orchestration-v2 restart continuation chain. */
  const reconcileRun = (threadId: ThreadId, itemId: DirectorItemId, runId: string) =>
    Effect.gen(function* () {
      let records = yield* threads.getThreadRecords(threadId, [
        "runs",
        "turnItems",
        "providerTurns",
      ]);
      let { tip, continued } = resolveRunChain(records.runs, runId);
      if (tip === undefined) return;
      if (continued) {
        tracked.set(threadId, { itemId, runId: tip.id });
        yield* store.attachRun({ itemId, threadId, runId: tip.id }).pipe(Effect.ignore);
      }
      let outcome = runOutcome(tip.status);
      if (outcome === null) return;

      const allSettings = yield* settings.getSettings;
      const continueAfterUpdate = continueAfterUpdateFor(
        allSettings,
        records.thread?.projectId ?? null,
      );
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      if (
        (tip.status === "cancelled" && tip.stoppedByRestart === true) ||
        (tip.status === "interrupted" &&
          restartStopKind(tip.id, records.turnItems ?? []) === "server_restart")
      ) {
        const pending = yield* continuationPending(
          tip,
          records.runs,
          records.turnItems ?? [],
          continueAfterUpdate,
          now,
        );
        if (pending === "pending") return;
        if (pending === "recheck") {
          records = yield* threads.getThreadRecords(threadId, [
            "runs",
            "turnItems",
            "providerTurns",
          ]);
          const nextChain = resolveRunChain(records.runs, runId);
          if (nextChain.tip !== undefined) {
            tip = nextChain.tip;
            if (tip.id !== runId) {
              tracked.set(threadId, { itemId, runId: tip.id });
              yield* store.attachRun({ itemId, threadId, runId: tip.id }).pipe(Effect.ignore);
            }
            outcome = runOutcome(tip.status);
            if (outcome === null) return;
          }
        }
        if (tip.status === "cancelled" && tip.stoppedByRestart === true) {
          return yield* offer({ type: "startup", itemId });
        }
      }

      if (outcome === null) return;
      tracked.delete(threadId);
      const costUsd = yield* runCostUsd(threadId, tip.id);
      const failure = yield* failureInfo(threadId, outcome, costUsd);
      yield* noteEnded(threadId, itemId, outcome);
      yield* offer({ type: "run_finished", itemId, runId: tip.id, outcome, ...failure, costUsd });
    }).pipe(Effect.ignore);

  /** Acts on decisions already persisted. Each effect reports back by waking the kernel. */
  const perform = (
    state: KernelState,
    after: KernelState,
    actions: ReadonlyArray<DirectorAction>,
    now: number,
  ) =>
    Effect.forEach(
      actions,
      (action) => {
        const item =
          "itemId" in action && action.itemId !== null
            ? state.items.find((candidate) => candidate.id === action.itemId)
            : undefined;
        const afterItem =
          "itemId" in action && action.itemId !== null
            ? after.items.find((candidate) => candidate.id === action.itemId)
            : undefined;
        switch (action.type) {
          case "dispatch": {
            const target = afterItem ?? item;
            if (target === undefined) return Effect.void;
            const dispatchRules = activeStandingRuleTextsFor(
              state.standingRules ?? [],
              action.laneAgentId,
            );
            const openProviders = startBlockedProviderKeysFor(providerCircuits, now, target.id);
            const startCall =
              openProviders.size > 0
                ? dispatch.start(
                    { ...target, laneAgentId: action.laneAgentId },
                    action.attempt,
                    dispatchRules.length > 0 ? dispatchRules : undefined,
                    { openProviders },
                  )
                : dispatchRules.length > 0
                  ? dispatch.start(
                      { ...target, laneAgentId: action.laneAgentId },
                      action.attempt,
                      dispatchRules,
                    )
                  : dispatch.start({ ...target, laneAgentId: action.laneAgentId }, action.attempt);
            // Keep the recovery lock until the replacement is visible. Ordinary
            // dispatches still launch in the background.
            const launch = item?.state === "queued" && item.runId !== null ? runEffect : background;
            return Effect.sync(() => {
              inFlightDispatches.add(target.id);
            }).pipe(
              Effect.andThen(
                launch(
                  startCall.pipe(
                    Effect.tap((run) =>
                      Effect.gen(function* () {
                        tracked.set(run.threadId, { itemId: target.id, runId: run.runId });
                        const actualProviderKey = selectionKeyOrInstance(run.ranOn?.selection);
                        if (actualProviderKey !== null) {
                          itemLastProvider.set(target.id, actualProviderKey);
                          const claimedProvider = findCanaryProvider(providerCircuits, target.id);
                          if (claimedProvider !== null && claimedProvider !== actualProviderKey) {
                            const circuit = providerCircuits.get(claimedProvider);
                            if (circuit !== undefined) {
                              const releaseReason = `Canary item ${target.id} started on ${actualProviderKey} instead of ${claimedProvider}; releasing probe slot.`;
                              providerCircuits.set(
                                claimedProvider,
                                releaseCanary(circuit, now, releaseReason),
                              );
                              resolvedProviderCache.clear();
                              holdCheckedAtByProvider.delete(claimedProvider);
                              yield* store
                                .appendEvent({
                                  kind: "provider.circuit",
                                  actor: "kernel",
                                  itemId: target.id,
                                  summary: releaseReason,
                                  detail: {
                                    providerKey: claimedProvider,
                                    actualProviderKey,
                                    from: "half_open",
                                    to: "half_open",
                                    reason: releaseReason,
                                  },
                                })
                                .pipe(Effect.ignore);
                              yield* offer({ type: "changed" });
                            }
                          }
                        }
                      }),
                    ),
                    Effect.flatMap((run) => store.attachRun({ itemId: target.id, ...run })),
                    Effect.catchTag("DirectorDispatchError", (error) =>
                      offer({
                        type: "dispatch_failed",
                        itemId: target.id,
                        detail: error.reason,
                        ...(error.providerLimit === true
                          ? {
                              providerLimit: true,
                              ...(error.usageLimit !== undefined
                                ? { usageLimit: error.usageLimit }
                                : {}),
                              resetAt: error.resetAt ?? null,
                            }
                          : {}),
                        ...(error.providerKey ? { providerKey: error.providerKey } : {}),
                      }),
                    ),
                    Effect.ensuring(Effect.sync(() => inFlightDispatches.delete(target.id))),
                  ),
                ),
              ),
            );
          }
          case "interrupt": {
            const target = afterItem ?? item;
            if (target?.threadId == null) return Effect.void;
            return background(
              dispatch.interrupt({
                itemId: target.id,
                threadId: target.threadId,
                runId: action.runId,
                projectId: target.projectId,
                reason: `Director watchdog: ${action.reason}`,
              }),
            );
          }
          case "verify": {
            const target = afterItem ?? item;
            return target === undefined ? Effect.void : background(verify(target));
          }
          case "keep_waiting": {
            if (item?.threadId == null) return Effect.void;
            const threadId = item.threadId;
            notesSent.set(item.id, { attempt: item.attempts, count: action.note });
            const moved = threadId.split(":on:")[1];
            const key = `${item.id}:${DirectorDispatch.directorRunKey(item, item.attempts)}:wait-${action.note}${moved ? `:${moved}` : ""}`;
            return background(
              dispatch
                .note({
                  itemId: item.id,
                  threadId,
                  projectId: item.projectId,
                  key,
                  text: waitNote(item, action.note, action.detail),
                })
                .pipe(
                  Effect.tap((run) =>
                    Effect.sync(() => tracked.set(threadId, { itemId: item.id, runId: run.runId })),
                  ),
                  Effect.flatMap((run) =>
                    store.attachRun({ itemId: item.id, threadId, runId: run.runId }),
                  ),
                  Effect.catchTag("DirectorDispatchError", (error) =>
                    offer({ type: "dispatch_failed", itemId: item.id, detail: error.reason }),
                  ),
                ),
            );
          }
          case "planner":
            // Never build a prompt for private work, even if a new decision path asks for one.
            if (action.itemId !== null && (!item || isClaudeOnlyLane(item.laneAgentId)))
              return Effect.void;
            return background(
              Effect.gen(function* () {
                const { directorAgentId, paused, hold, items, initiatives } = yield* store.board;
                if (paused || hold !== null) return;
                if (
                  afterItem &&
                  !items.some((i) => i.id === afterItem.id && i.revision === afterItem.revision)
                )
                  return;
                if (
                  action.initiativeId &&
                  initiatives.some((i) => i.id === action.initiativeId && i.status !== "active")
                )
                  return;
                const current = yield* Ref.get(mode);
                const asked =
                  directorAgentId === null
                    ? false
                    : yield* dispatch.askPlanner({
                        directorAgentId,
                        key: `${action.reason}:${action.itemId ?? action.initiativeId}:${DateTime.toEpochMillis(yield* DateTime.now)}`,
                        // Use board facts only. Routine reviews and scout prompts stay at
                        // the configured effort, even if they describe difficult work.
                        escalate:
                          action.reason === "initiative_breakdown" ||
                          action.reason === "item_failed_twice" ||
                          (action.reason === "item_failed_final" && (item?.attempts ?? 0) >= 2),
                        text: plannerText(state, action, current),
                      });
                if (!asked)
                  yield* store.appendEvent({
                    kind: "planner.unavailable",
                    actor: "kernel",
                    summary:
                      "No Director agent conversation to ask. Choose the Director agent, or answer this on the board.",
                    itemId: action.itemId,
                    initiativeId: action.initiativeId,
                  });
              }),
            );
          default:
            return Effect.void;
        }
      },
      { discard: true },
    );

  const step = (wake: KernelWake) =>
    Effect.gen(function* () {
      const allSettings = yield* settings.getSettings;
      const director2 = allSettings.director2;
      const current = modeFromSettings(director2);
      if (current === "off") return [];
      const resources = yield* host.read;
      const read = yield* store.kernelState({
        hostMemoryUsedPercent: hostMemoryUsedPercent(resources),
        hostMemoryAvailableBytes: resources.availableMemoryBytes,
      });
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      if (
        wake.type === "evidence_result" &&
        wake.checkedRevision !== undefined &&
        !read.items.some(
          (item) => item.id === wake.itemId && item.revision === wake.checkedRevision,
        )
      ) {
        yield* offer({ type: "changed" });
        return [];
      }
      const verifying = (id: DirectorItemId) =>
        read.items.some((item) => item.id === id && item.state === "verifying");
      for (const map of [pendingEvidence, checkedAcceptance, lastAmbiguous])
        for (const id of map.keys()) if (!verifying(id)) map.delete(id);
      for (const item of read.items) {
        if (
          item.state === "verifying" &&
          checkedAcceptance.get(item.id) !== acceptanceKey(item.acceptance)
        ) {
          pendingEvidence.delete(item.id);
          lastAmbiguous.delete(item.id);
        }
      }
      // After a delayed heartbeat, read the PR again before asking about a
      // timeout. An old receipt cannot prove either a current hold or a merge.
      for (const [id, pending] of pendingEvidence) {
        if (pending.siteHold && now - pending.siteHold.checkedAt >= 2 * HEARTBEAT_MS)
          pendingEvidence.delete(id);
      }
      for (const id of notesSent.keys())
        if (!read.items.some((item) => item.id === id)) notesSent.delete(id);
      for (const id of itemLastProvider.keys())
        if (!read.items.some((item) => item.id === id)) itemLastProvider.delete(id);
      if (
        wake.type === "startup" &&
        Object.hasOwn(dispatch, "reconcileSupersededPlannerRuns") &&
        dispatch.reconcileSupersededPlannerRuns !== undefined
      ) {
        const { directorAgentId } = yield* store.board;
        if (directorAgentId !== null) {
          yield* dispatch.reconcileSupersededPlannerRuns({ directorAgentId }).pipe(Effect.ignore);
        }
      }
      const startupRuns =
        wake.type === "startup"
          ? yield* inspectStartupRuns(read, wake, allSettings, now)
          : undefined;
      const activeRuns = yield* inspectActiveRuns(read, wake, now);
      let itemProviders = yield* resolveItemProviders(read, wake, now);
      let holds = yield* checkProviderHolds(read, itemProviders, now);
      seedProviderCircuits(read, itemProviders, holds.liftedItems, now);
      const advanced = advanceCircuits(
        {
          ...read,
          runTiming: activeRuns.runTiming,
          providerHoldLifted: holds.liftedItems,
          providerCircuits,
          itemProviders,
          ...(startupRuns !== undefined ? { startupRuns } : {}),
        },
        wake,
        now,
        { liftedProviders: holds.liftedProviders },
      );
      providerCircuits.clear();
      for (const [providerKey, circuit] of advanced.circuits) {
        providerCircuits.set(providerKey, circuit);
      }
      for (const transition of advanced.transitions) {
        yield* store
          .appendEvent({
            kind: "provider.circuit",
            actor: "kernel",
            summary: describeCircuitTransition(transition),
            ...(transition.canaryItemId !== null ? { itemId: transition.canaryItemId } : {}),
            detail: {
              providerKey: transition.providerKey,
              from: transition.from,
              to: transition.to,
              reason: transition.reason,
              consecutiveTrips: transition.consecutiveTrips,
              ...(transition.openUntilMs !== null
                ? { openUntil: DateTime.formatIso(DateTime.makeUnsafe(transition.openUntilMs)) }
                : {}),
              ...(transition.canaryItemId !== null
                ? { canaryItemId: transition.canaryItemId }
                : {}),
            },
          })
          .pipe(Effect.ignore);
      }
      const routingChanged =
        advanced.closedProviders.size > 0 ||
        advanced.halfOpenedProviders.size > 0 ||
        advanced.openedProviders.size > 0 ||
        advanced.releasedCanaryProviders.size > 0;
      if (routingChanged) {
        resolvedProviderCache.clear();
        const reopenedOrCleared = new Set<string>([
          ...advanced.closedProviders,
          ...advanced.halfOpenedProviders,
          ...advanced.releasedCanaryProviders,
        ]);
        for (const providerKey of reopenedOrCleared) {
          holdCheckedAtByProvider.delete(providerKey);
        }
        itemProviders = yield* resolveItemProviders(read, wake, now);
        if (reopenedOrCleared.size > 0) {
          for (const item of read.items) {
            const providerKey = itemProviders.get(item.id);
            if (providerKey !== undefined && reopenedOrCleared.has(providerKey)) {
              holdCheckedAt.delete(item.id);
            }
          }
          const refreshedHolds = yield* checkProviderHolds(read, itemProviders, now);
          const mergedLifted = new Set([...holds.liftedItems, ...refreshedHolds.liftedItems]);
          holds = { liftedItems: mergedLifted, liftedProviders: refreshedHolds.liftedProviders };
        }
      }
      const state: KernelState = {
        ...read,
        busyItems: activeRuns.busyItems,
        runTiming: activeRuns.runTiming,
        pendingEvidence,
        ambiguousEvidence: new Set(lastAmbiguous.keys()),
        providerHoldLifted: holds.liftedItems,
        providerCircuits: new Map(providerCircuits),
        itemProviders,
        circuitsAdvanced: true,
        ...(startupRuns !== undefined ? { startupRuns } : {}),
        // Suggest mode makes no model calls of its own; its flagged jobs ask Owner as before.
        secondRead: current === "live" && stopSecondReadOn(director2.stopSecondRead),
      };
      // Limit unattended retries using the existing final-failure handoff. Keep
      // the configured budget intact for the Director and explicit restarts.
      const decisionState: KernelState = {
        ...state,
        items: state.items.map((item) =>
          item.maxAttempts > 2 && item.attempts >= 2 ? { ...item, maxAttempts: 2 } : item,
        ),
      };
      yield* startSecondReads(decisionState);
      const actions = decide(decisionState, wake, now);
      if (wake.type !== "heartbeat" && wake.type !== "changed" && wake.type !== "run_progress")
        yield* store.appendEvent({
          kind: "kernel.wake",
          actor: "kernel",
          summary: `Woke for ${wake.type.replaceAll("_", " ")}.`,
          itemId: "itemId" in wake ? (wake.itemId ?? null) : null,
          detail: { wake },
        });
      if (current === "shadow") {
        if (!shadowSeeded) yield* seedShadowLog;
        // Suggest mode: items Owner said "Do it" to, and anything already running, take the live
        // path; every other item only becomes a suggestion.
        const live = new Set(
          decisionState.items
            .filter(
              (item) =>
                item.handlingReason !== undefined ||
                exhaustedRetries(item, now) ||
                item.dispatchAcceptedAt !== null ||
                item.state === "running" ||
                item.state === "verifying",
            )
            .map((item) => item.id),
        );
        const onLive = (action: DirectorAction) =>
          "itemId" in action && action.itemId !== null && live.has(action.itemId);
        // Clear a hold persisted in live mode in the same transaction as any proposals.
        const proposals = actions.filter(
          (action) =>
            (isProposalAsk(action) && !onLive(action)) ||
            (action.type === "board_hold" && state.hold !== null),
        );
        yield* logShadow(
          state,
          actions.filter((action) => !onLive(action) && !isProposalAsk(action)),
        );
        if (live.size === 0) {
          if (proposals.length > 0 || tracked.size > 0) yield* runLive(state, proposals, now);
          return actions;
        }
        // Decide again with the suggestions set aside, so they neither take slots nor start.
        const suggestionsAside: KernelState = {
          ...decisionState,
          items: decisionState.items.map((item) =>
            live.has(item.id) || item.state !== "queued" ? item : { ...item, state: "needs_owner" },
          ),
        };
        yield* runLive(
          state,
          [...proposals, ...decide(suggestionsAside, wake, now).filter(onLive)],
          now,
        );
        return actions;
      }
      yield* runLive(state, actions, now);
      return actions;
    }).pipe(
      // A failed decision is logged and the next wake tries again; the kernel never stops.
      Effect.catchCause((cause) =>
        Effect.logWarning("Director kernel step failed", Cause.pretty(cause)).pipe(
          Effect.andThen(
            store
              .appendEvent({
                kind: "kernel.error",
                actor: "kernel",
                summary: "The Director could not finish a decision; it will try again.",
                detail: { wake: wake.type },
              })
              .pipe(Effect.ignore),
          ),
          Effect.as([] as ReadonlyArray<DirectorAction>),
        ),
      ),
    );

  /** Persists live decisions, then acts on them. */
  const runLive = (state: KernelState, actions: ReadonlyArray<DirectorAction>, now: number) => {
    const deferred = new Set<DirectorAction>();
    let commit = Effect.suspend(() =>
      applyLive(
        state,
        deferred.size === 0 ? actions : actions.filter((action) => !deferred.has(action)),
        now,
      ),
    );
    for (const action of actions) {
      if (action.type !== "dispatch") continue;
      const item = state.items.find((candidate) => candidate.id === action.itemId);
      if (item?.state !== "queued" || item.runId === null || item.threadId === null) continue;
      const { threadId, runId } = item;
      const next = commit;
      commit = restartDispatches.withLock(
        threadId,
        Effect.gen(function* () {
          const records = yield* threads
            .getThreadRecords(threadId, ["runs"])
            .pipe(Effect.orElseSucceed(() => null));
          // A failed read defers just this dispatch. A new tip wins the race:
          // recompute with its owner before consuming another attempt.
          if (records === null) deferred.add(action);
          else {
            const { tip, continued } = resolveRunChain(records.runs, runId);
            if (
              continued &&
              tip &&
              (runOutcome(tip.status) === null || tip.status === "completed")
            ) {
              deferred.add(action);
              yield* offer({ type: "changed" });
            }
          }
          yield* next;
        }),
      );
    }
    return commit;
  };

  const applyLive = (state: KernelState, actions: ReadonlyArray<DirectorAction>, now: number) =>
    Effect.gen(function* () {
      // A conflict means Owner changed an item mid-decision; his change already woke us again.
      const applied = yield* store.applyActions(state, actions, now).pipe(
        Effect.as(true),
        Effect.catchTag("DirectorBoardError", (error) =>
          error.reason === "conflict" ? Effect.succeed(false) : Effect.fail(error),
        ),
      );
      if (!applied) return;
      const after = actions.length === 0 ? state : reduceActions(state, actions, now).state;
      // Keep entries a dispatch just added (its run id may not be stored yet); drop stale entries
      // when an item stops running or starts a fresh dispatch.
      const running = new Map(
        after.items.filter((item) => item.state === "running").map((item) => [item.id, item]),
      );
      const dispatching = new Set(
        actions.filter((action) => action.type === "dispatch").map((action) => action.itemId),
      );
      for (const [threadId, entry] of tracked) {
        if (running.has(entry.itemId) && !dispatching.has(entry.itemId)) continue;
        // Cancel removes an item from the open snapshot. Interrupt only that
        // specific worker run, never whichever run happens to be active now.
        if (!state.items.some((item) => item.id === entry.itemId)) {
          const closed = yield* store.workerEvidence(entry.itemId).pipe(Effect.option);
          if (Option.isSome(closed) && closed.value.state === "cancelled")
            yield* background(
              dispatch.interrupt({
                itemId: entry.itemId,
                threadId,
                runId: entry.runId,
                projectId: closed.value.projectId,
                reason: "Director item cancelled.",
              }),
            );
        }
        tracked.delete(threadId);
      }
      for (const item of running.values())
        if (
          item.threadId !== null &&
          item.runId !== null &&
          tracked.get(item.threadId)?.runId !== item.runId
        )
          tracked.set(item.threadId, { itemId: item.id, runId: item.runId });
      for (const action of actions) {
        if (action.type !== "dispatch") continue;
        const providerKey = state.itemProviders?.get(action.itemId) ?? null;
        if (providerKey === null) continue;
        itemLastProvider.set(action.itemId, providerKey);
        const circuit = providerCircuits.get(providerKey);
        if (circuit !== undefined && circuit.status === "half_open") {
          providerCircuits.set(providerKey, claimCanary(circuit, action.itemId, now));
        }
      }
      yield* perform(state, after, actions, now);
      // Evidence corrected while the item was verifying is checked again at once.
      for (const item of after.items)
        if (
          item.state === "verifying" &&
          checkedAcceptance.has(item.id) &&
          checkedAcceptance.get(item.id) !== acceptanceKey(item.acceptance) &&
          !actions.some((a) => a.type === "verify" && a.itemId === item.id)
        )
          yield* background(verify(item));
      // Evidence that was still pending (checks running, a site down) is checked again, and a
      // run whose end the event stream missed is read back, so it is not taken for a stall.
      if (now - lastRecheck >= HEARTBEAT_MS) {
        lastRecheck = now;
        for (const item of running.values())
          if (item.threadId !== null && item.runId !== null)
            yield* background(reconcileRun(item.threadId, item.id, item.runId));
        for (const item of after.items)
          if (
            item.state === "verifying" &&
            !actions.some((a) => a.type === "verify" && a.itemId === item.id)
          )
            yield* background(verify(item));
      }
    });

  /** Provider activity on a worker conversation renews its lease; a finished run reports. */
  const onDomainEvent = (event: OrchestrationV2DomainEvent) =>
    Effect.gen(function* () {
      const entry = tracked.get(event.threadId);
      if (entry === undefined) return;
      const isContinuation =
        event.type === "run.updated" && event.payload.restartContinuationOfRunId === entry.runId;
      if (event.type === "run.updated" && (event.payload.id === entry.runId || isContinuation)) {
        if (isContinuation) {
          entry.runId = event.payload.id;
          yield* store
            .attachRun({ itemId: entry.itemId, threadId: event.threadId, runId: event.payload.id })
            .pipe(Effect.ignore);
        }
        if (event.payload.status === "cancelled" && event.payload.stoppedByRestart === true) {
          return yield* offer({ type: "startup", itemId: entry.itemId });
        }
        if (event.payload.status === "interrupted") {
          const turnItems = yield* threads.getThreadRecords(event.threadId, ["turnItems"]).pipe(
            Effect.map((records) => records.turnItems ?? []),
            Effect.orElseSucceed(() => [] as ReadonlyArray<OrchestrationV2TurnItem>),
          );
          if (restartStopKind(event.payload.id, turnItems) === "server_restart") {
            return yield* offer({ type: "startup", itemId: entry.itemId });
          }
        }
        const outcome = runOutcome(event.payload.status);
        const runKey = `${entry.itemId}:${event.payload.id}`;
        if (outcome !== null) {
          tracked.delete(event.threadId);
          heldRuns.delete(runKey);
          admittedAtByRun.delete(runKey);
          const costUsd = yield* runCostUsd(event.threadId, event.payload.id);
          const failure = yield* failureInfo(event.threadId, outcome, costUsd);
          yield* noteEnded(event.threadId, entry.itemId, outcome);
          return yield* offer({
            type: "run_finished",
            itemId: entry.itemId,
            runId: event.payload.id,
            outcome,
            ...failure,
            costUsd,
          });
        }
        entry.runId = event.payload.id;
      }
      if (event.runId !== undefined && event.runId !== entry.runId) return;
      if (event.type === "run.updated" && event.payload.id !== entry.runId) return;
      if (
        event.type === "turn-item.updated" &&
        event.payload.runId !== undefined &&
        event.payload.runId !== entry.runId
      )
        return;
      if (event.type === "turn-item.updated" && event.payload.runId === entry.runId) {
        entry.step = (event.payload.title?.trim() || event.payload.type.replaceAll("_", " ")).slice(
          0,
          160,
        );
      }
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      let bypassThrottle = false;
      if (event.type === "run.updated") {
        const runKey = `${entry.itemId}:${event.payload.id}`;
        if (isAdmissionWaitingRun(event.payload)) {
          heldRuns.add(runKey);
          admittedAtByRun.delete(runKey);
        } else if (
          event.payload.status === "starting" &&
          event.payload.startedAt === null &&
          heldRuns.has(runKey)
        ) {
          if (!admittedAtByRun.has(runKey)) {
            admittedAtByRun.set(runKey, now);
            bypassThrottle = true;
          }
        } else if (event.payload.startedAt !== null && event.payload.startedAt !== undefined) {
          const clearedHeld = heldRuns.delete(runKey);
          const clearedAdmitted = admittedAtByRun.delete(runKey);
          if (clearedHeld || clearedAdmitted) bypassThrottle = true;
        }
      }
      if (!bypassThrottle && now - (lastProgress.get(entry.itemId) ?? 0) < PROGRESS_THROTTLE_MS)
        return;
      lastProgress.set(entry.itemId, now);
      const costUsd = yield* runCostUsd(event.threadId, entry.runId);
      yield* store.noteLiveRun(entry.itemId, entry.runId, {
        costUsd,
        step: entry.step ?? "Working",
      });
      yield* offer({ type: "run_progress", itemId: entry.itemId, runId: entry.runId });
    });

  const applyMode = (settingsValue: Director2Settings) =>
    Effect.gen(function* () {
      const next = modeFromSettings(settingsValue);
      const previous = yield* Ref.getAndSet(mode, next);
      if (previous === next) return;
      // Shadow memory comes from the timeline, so switching off and on records nothing twice.
      if (next === "shadow") yield* seedShadowLog.pipe(Effect.ignore);
      yield* store.setMode(next);
      yield* store
        .appendEvent({
          kind: "kernel.mode",
          actor: "system",
          summary:
            next === "off"
              ? "Director 2.0 is off."
              : next === "shadow"
                ? "The Director is in suggest mode: it proposes work and starts only what Owner says yes to."
                : "Director 2.0 is running work on its own, within its limits.",
          detail: { mode: next, settings: settingsValue },
        })
        .pipe(Effect.ignore);
      if (next !== "off") yield* offer({ type: "startup" });
    });

  // Collapse a burst of board changes and heartbeats into one decision; keep run facts in order.
  const drain = Effect.gen(function* () {
    const first = yield* Queue.take(wakes);
    const rest = yield* Queue.clear(wakes);
    let sweep = false;
    for (const wake of [first, ...rest]) {
      if (wake.type === "heartbeat" || wake.type === "changed") sweep = true;
      else yield* step(wake);
    }
    if (sweep) yield* step({ type: "changed" });
  });

  const start = Effect.gen(function* () {
    // Subscribe before reading, so a change landing in between is not missed.
    const changes = yield* settings.subscribeChanges;
    const initial = yield* settings.getSettings.pipe(Effect.option);
    // A stop-check question the current check no longer matches is withdrawn once at start
    // (2026-11-27); `item.update` does the same for an item it rewords. In every mode: it only
    // corrects the board (the item waits in the queue), and the kernel checks the wording again
    // before anything starts.
    yield* store.clearStaleStops.pipe(
      Effect.catch((error) => Effect.logWarning("Director: stale stop check failed", error)),
    );
    if (initial._tag === "Some") yield* applyMode(initial.value.director2);
    yield* forkParked(Stream.runForEach(changes, (next) => applyMode(next.director2)));
    yield* forkParked(Stream.runForEach(store.changes, () => offer({ type: "changed" })));
    yield* forkParked(
      Stream.runForEach(threads.streamDomainEvents, (event) =>
        tracked.size === 0 ? Effect.void : onDomainEvent(event).pipe(Effect.ignore),
      ),
    );
    yield* forkParked(
      offer({ type: "heartbeat" }).pipe(
        Effect.repeat(Schedule.spaced(HEARTBEAT_MS)),
        Effect.asVoid,
      ),
    );
    yield* forkParked(Effect.forever(drain));
  });

  const settle = Effect.gen(function* () {
    while (true) {
      yield* FiberSet.awaitEmpty(effects);
      const queued = yield* Queue.clear(wakes);
      if (queued.length === 0) return;
      for (const wake of queued) yield* step(wake);
    }
  });

  return DirectorKernel.of({ start, wake: offer, step, settle });
});

export const layer = Layer.effect(DirectorKernel, make);
