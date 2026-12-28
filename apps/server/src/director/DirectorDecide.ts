/**
 * The Director 2.0 scheduler as a pure function: `decide(state, wake, now)` returns the actions
 * the kernel should take, and `applyAction` is the only place an action changes board state.
 *
 * Rules it keeps:
 * - A failure blocks one item, never the board. There is no global "uncertain" slot.
 * - Every hold is an action, so it lands on the timeline; a hold that has not changed is not
 *   repeated, so heartbeats do not spam it.
 * - Running items hold a lease. A stalled or overtime run is interrupted and retried with backoff,
 *   and after `maxAttempts` the Director rethinks the work.
 * - A worker saying "done" only moves an item to `verifying`; code checks the evidence.
 */
import type {
  DirectorBoardHoldReason,
  DirectorHoldReason,
  DirectorInitiativeId,
  DirectorInitiativeStatus,
  DirectorItem,
  DirectorItemId,
  DirectorItemState,
  DirectorLimits,
  DirectorPriority,
  DirectorQuestionKind,
  DirectorStandingRule,
  DirectorStopSecondRead,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { draftFinished, isDraftItem } from "./draftItems.ts";
import { balanceBackground, type DispatchCounts } from "./BackgroundAllocation.ts";
import { claudeOnlyHold, isClaudeOnlyLane } from "./ClaudeOnlyLanes.ts";
import {
  CANARY_SUSTAINED_PROGRESS_MS,
  closeCircuit,
  effectiveCircuitStatus,
  evaluateOpenCircuit,
  findCanaryProvider,
  parseProviderCircuitKey,
  providerCircuitKey,
  releaseCanary,
  selectionKeyOrInstance,
  tripCircuit,
  type ProviderCircuitMap,
  type ProviderCircuitState,
  type ProviderCircuitTransition,
} from "./ProviderCircuitBreaker.ts";
import {
  activeStandingRuleTextsFor,
  hardStopQuestion,
  itemHardStop,
  itemStopCheck,
  secondReadEligible,
  stopTextHash,
} from "./DirectorPolicy.ts";
import {
  isUrgentWork,
  LANE_QUESTION_HOLD_THRESHOLD,
  QUESTION_HOLD_THRESHOLD,
} from "./DirectorUrgency.ts";

/** A run with no provider activity for this long is treated as stalled. */
export const LEASE_MS = 15 * 60_000;
/** Idle runs stop at 2x expectedMinutes; actively progressing/busy runs extend up to 4x. */
export const BASE_OVERTIME_MULTIPLIER = 2;
const ACTIVE_OVERTIME_MULTIPLIER = 4;
/** A run that never starts executing (for example held in admission) is stopped after this long. */
export const ADMISSION_WAIT_TIMEOUT_MS = 2 * 60 * 60_000;
/** The kernel wakes at least this often even when nothing happens. */
export const HEARTBEAT_MS = 5 * 60_000;
/** A parked item's usage hold is read again at most this often (on the board's wakes). */
export const PROVIDER_HOLD_RECHECK_MS = 60_000;
/** An item still unverified this long after its run ended asks Owner. */
const VERIFY_TIMEOUT_MS = 60 * 60_000;
/**
 * An item accepted by a merged pull request waits this long for review and checks. Failed
 * checks or a pull request closed without merging ask sooner, through the evidence verdict.
 */
const PR_VERIFY_TIMEOUT_MS = 24 * 60 * 60_000;

/** A `pr_merged` target: the owner/name and the number. */
export const PULL_REQUEST_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/;

const waitsForPullRequest = (item: Pick<DirectorItem, "acceptance">) =>
  item.acceptance.some((spec) => spec.kind === "pr_merged");
/**
 * A worker whose turn ended while its own work was still pending (a background command or
 * watcher, or no `evidence_submit` yet) is sent at most this many notes per attempt to keep
 * waiting in the foreground, instead of having the attempt counted failed at once.
 */
export const MAX_WAIT_NOTES = 2;
const BACKOFF_BASE_MS = 2 * 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;
/** The failure count at which the planner is asked to rethink an item. */
const PLANNER_AFTER_FAILURES = 2;
/** An outcome still without work this long after the planner was asked is asked again. */
const PLANNER_REASK_MS = 24 * 60 * 60_000;
/**
 * A queued item parked for Director handling (`handlingReason`) still unresolved this long after
 * the planner was last asked is handed to the planner again (for example after a missed wake or
 * server restart).
 */
export const ITEM_HANDOFF_REASK_MS = 2 * 60 * 60_000;

/**
 * The kernel's hold reasons: the board's, plus `questions_waiting` for an item whose department
 * has more open questions than its cap. Apps get that one as `questionsHold` (see the store).
 */
export type KernelHoldReason = DirectorHoldReason | "questions_waiting";

export interface KernelItem extends Omit<DirectorItem, "holdReason"> {
  readonly holdReason: KernelHoldReason | null;
  /**
   * True when the current `provider_limit` hold came from an actual provider `usage_limit` (or an
   * open/half-open usage-limit circuit). Persisted so circuit seeding on restart never infers
   * quota exhaustion from error prose.
   */
  readonly usageLimitHold?: boolean;
  readonly plannerRequestedAt: string | null;
  /** the owner's "run it anyway" after a failure, failed dependency or spent cap. */
  readonly ownerApprovedAt: string | null;
  /** the owner's "go ahead" on a hard stop; nothing else lets one start. */
  readonly hardStopApprovedAt: string | null;
  /** the owner's last answer with the question it answered; the next run is told it. */
  readonly ownerAnswer?: string | null;
  /** How many times Owner ran it again; part of every later run id, so none is reused. */
  readonly runAgains?: number;
  /** The scout's key for the problem behind it, when the scout filed it. */
  readonly sourceKey?: string | null;
  /**
   * The last question asked of Owner, kept across a bare "run it again" so the same question
   * coming back counts as a repeat; cleared when he answers with a note.
   */
  readonly askedQuestion?: string | null;
  /** How many Director-first triage/review passes have run for the current ask (capped at 1). */
  readonly triageCount?: number;
}

/** What a pending evidence check last read. */
export interface PendingEvidence {
  readonly detail: string;
  /** A pull request was read and is still open. */
  readonly pullRequestOpen: boolean;
  readonly siteHold?: {
    readonly target: string;
    readonly checkedAt: number;
    readonly dueAt: number;
  };
}

/**
 * Authoritative execution timing for an item's current attempt, read from orchestration-v2.
 * Separates admission/queue wait before a provider turn starts from active execution time.
 */
export interface RunExecutionTiming {
  /**
   * Authoritative ISO timestamp when this attempt's provider turn actually started executing
   * (`OrchestrationV2Run.startedAt`, or the earliest non-null `startedAt` across a restart
   * continuation / keep-waiting attempt chain), or `null` while the run has not started yet.
   */
  readonly activeStartedAt: string | null;
  /** Verified restart intervals since activeStartedAt, including an unfinished gap. */
  readonly restartGapMs?: number;
  readonly restartStopped?: boolean;
  readonly continuation?: { readonly runId: string; readonly completed: boolean };
  /**
   * True while orchestration-v2 is holding the attempt's current run in admission
   * (`status === "starting"` with `admissionHoldReason`, or `status === "queued"`).
   */
  readonly admissionWaiting: boolean;
  /**
   * Optional ISO timestamp when the current admission wait started (e.g. a secondary run's
   * `requestedAt` when a `keep_waiting` or restart-continuation run is held in admission).
   * Falls back to `item.startedAt` when omitted.
   */
  readonly admissionWaitStartedAt?: string | null;
  /**
   * Optional ISO timestamp when a previously admission-held run was released to start its
   * provider turn while `startedAt` is still `null`, granting one `LEASE_MS` startup grace.
   */
  readonly admittedAt?: string | null;
}

export interface KernelInitiative {
  readonly id: DirectorInitiativeId;
  readonly status: DirectorInitiativeStatus;
  readonly budgetCapUsd: number | null;
  readonly spentUsd: number;
  readonly plannerRequestedAt: string | null;
  /** Items ever created for it, open or finished. */
  readonly itemCount: number;
  /** The agent whose goal it is; read only when the work mix is balanced. */
  readonly ownerAgentId?: string | null;
}

export interface KernelLane {
  readonly agentId: string;
  readonly maxConcurrent: number;
  readonly paused: boolean;
  readonly dailyCapUsd: number | null;
  readonly spentTodayUsd: number;
}

export interface KernelState {
  readonly recentDispatches?: DispatchCounts;
  readonly paused: boolean;
  /** The board hold last written to the timeline. */
  readonly hold: DirectorBoardHoldReason | null;
  readonly limits: DirectorLimits;
  readonly spentTodayUsd: number;
  /** Host memory in use, 0-100, or null when unknown (unknown admits work). */
  readonly hostMemoryUsedPercent: number | null;
  /** Available host memory in bytes (optional; when >= 12 GiB and used < 95%, admits work). */
  readonly hostMemoryAvailableBytes?: number | null;
  /**
   * Running items whose worker has a command, tool call or background task still in progress,
   * or whose run is held for a free slot by the cap on runs at once.
   * A long build prints nothing for a while, and a held run has not begun; neither is a stall.
   */
  readonly busyItems?: ReadonlySet<DirectorItemId>;
  /**
   * Authoritative run execution timing from orchestration-v2, by item.
   * Absent entries fall back to `item.startedAt` so callers without orchestration-v2 run records
   * preserve existing timeout behavior.
   */
  readonly runTiming?: ReadonlyMap<DirectorItemId, RunExecutionTiming>;
  readonly ambiguousEvidence?: ReadonlySet<DirectorItemId>;
  /** The last pending evidence read of verifying items, by item; absent until one was read. */
  readonly pendingEvidence?: ReadonlyMap<DirectorItemId, PendingEvidence>;
  readonly initiatives: ReadonlyArray<KernelInitiative>;
  /** Every open item. */
  readonly items: ReadonlyArray<KernelItem>;
  /** States of finished items that open items depend on. */
  readonly finished: ReadonlyMap<DirectorItemId, DirectorItemState>;
  readonly lanes: ReadonlyArray<KernelLane>;
  /**
   * Items waiting on a provider usage hold (`providerWait`) whose hold no longer stops the account
   * and model they would run on now: the hold was lifted, narrowed to other models, or the item's
   * model moved to an account without one. Read by the kernel before each decision; absent means
   * every such hold still applies.
   */
  readonly providerHoldLifted?: ReadonlySet<DirectorItemId>;
  /**
   * Per-provider circuit breaker states keyed by provider instance (`ModelSelection.instanceId`).
   * Absent disables circuit gating for callers/tests that do not track provider circuits.
   */
  readonly providerCircuits?: ProviderCircuitMap;
  /**
   * Resolved target provider key (`ModelSelection.instanceId`) for open items, read by the kernel
   * before each decision (honoring fallback providers and private-lane isolation).
   */
  readonly itemProviders?: ReadonlyMap<DirectorItemId, string>;
  /**
   * True when the caller (e.g. DirectorKernel) has already advanced `providerCircuits` for the
   * current wake via `advanceCircuits()`, preventing `decide()` from double-advancing them.
   */
  readonly circuitsAdvanced?: boolean;
  /**
   * `DIRECTOR_STOP_SECOND_READ=on` in live mode: a job the send or purchase wording flags waits
   * for the review model's read (`stopSecondRead`) instead of asking Owner at once. Absent means
   * off. While paused no read starts, so flagged jobs ask Owner.
   */
  readonly secondRead?: boolean;
  /** Active and inactive standing rules loaded from the board store. */
  readonly standingRules?: ReadonlyArray<DirectorStandingRule>;
  /** Configured Director agent id on the board; null/undefined disables Director-first triage. */
  readonly directorAgentId?: string | null;
  /**
   * Per-item reconciliation of running items read from orchestration-v2 on startup. Absent entries
   * fall back to checking evidence, preserving backwards compatibility when thread records are
   * unavailable.
   */
  readonly startupRuns?: ReadonlyMap<DirectorItemId, StartupRunReconciliation>;
}

export type RunOutcome = "completed" | "failed" | "interrupted";

/** What orchestration-v2 says about a running item when the Director reconciles on startup. */
export type StartupRunReconciliation =
  | { readonly status: "active"; readonly runId?: string | null }
  | { readonly status: "continuation_pending"; readonly runId: string }
  | { readonly status: "unstarted_restart"; readonly runId: string }
  | { readonly status: "completed"; readonly runId: string }
  | {
      readonly status: "failed";
      readonly runId: string;
      readonly outcome: Exclude<RunOutcome, "completed">;
      readonly detail?: string | null;
      readonly failureClass?: string | null;
      readonly resetAt?: string | null;
      readonly costUsd?: number;
      readonly providerKey?: string | null;
    };
/** `blocked`: the work cannot finish without Owner (a pull request closed or its checks failed). */
export type EvidenceVerdict = "pass" | "fail" | "blocked" | "ambiguous" | "needs_owner";

/** What woke the kernel. */
export type DirectorWake =
  | { readonly type: "heartbeat" }
  /** The server just started: reconcile in-flight runs against orchestration-v2 state. */
  | { readonly type: "startup"; readonly itemId?: DirectorItemId }
  /** Something on the board changed: a command, a check-in, a message, a computer going idle. */
  | { readonly type: "changed" }
  | { readonly type: "run_progress"; readonly itemId: DirectorItemId; readonly runId: string }
  | {
      readonly type: "run_finished";
      readonly itemId: DirectorItemId;
      readonly runId: string;
      readonly outcome: RunOutcome;
      readonly detail?: string | null;
      /** The failure class of the worker conversation, e.g. `usage_limit`; absent when unknown. */
      readonly failureClass?: string | null;
      /** When a usage limit resets, from the refusal; absent when unknown. */
      readonly resetAt?: string | null;
      readonly costUsd?: number;
      /** Canonical `(instanceId:model)` provider circuit key the run executed on, when known. */
      readonly providerKey?: string | null;
    }
  /** The worker reported its work done (`evidence_submit`). */
  | { readonly type: "worker_done"; readonly itemId: DirectorItemId; readonly runId: string | null }
  | {
      readonly type: "dispatch_failed";
      readonly itemId: DirectorItemId;
      readonly detail: string;
      /**
       * Nothing started because every account the item may use is on a usage limit (a
       * Claude-only lane with both Claude accounts full): it waits for the reset, attempt kept.
       */
      readonly providerLimit?: boolean;
      /**
       * True ONLY when a genuine provider usage/quota limit refused dispatch and should trip the
       * per-`(instanceId, model)` circuit breaker. False for local-busy deferrals, account floors,
       * retired/unoffered models, and circuit-open cooldown deferrals.
       */
      readonly usageLimit?: boolean;
      readonly resetAt?: string | null;
      /** Canonical `(instanceId:model)` provider circuit key that refused dispatch, when known. */
      readonly providerKey?: string | null;
    }
  | {
      readonly type: "evidence_result";
      readonly itemId: DirectorItemId;
      readonly verdict: EvidenceVerdict;
      readonly detail: string;
      /** What the worker of a draft message reported, with where the draft is. */
      readonly report?: string | null;
      /**
       * The run that just ended left work pending (a background task or watcher, or no
       * `evidence_submit`), so a failing check may only mean the worker stopped too early.
       */
      readonly workerWaiting?: boolean;
      /** Keep-waiting notes already sent in this attempt. */
      readonly notesSent?: number;
    };

export type PlannerReason =
  | "initiative_breakdown"
  | "item_failed_final"
  | "dependency_failed"
  | "evidence_blocked"
  | "director_triage"
  | "director_review"
  | "item_failed_twice"
  | "evidence_ambiguous"
  | "needs_lane";

/** Only the scalar inputs used at the interrupt tick, before a retry clears the lease. */
interface WatchdogSnapshot {
  readonly evaluatedAtMs: number;
  readonly lastProgressAtMs: number | null;
  readonly leaseExpiresAtMs: number | null;
  readonly activeStartedAtMs: number | null;
  readonly restartGapMs?: number;
  readonly hasRunTiming: boolean;
  readonly admissionWaitStartedAtMs: number | null;
  readonly admittedAtMs: number | null;
  readonly busy: boolean;
  readonly admissionWaiting: boolean;
  readonly expectedMinutes: number;
  readonly threshold: "lease" | "admission" | "hard_cap" | "idle";
  readonly thresholdMs: number;
}

interface PlannerHandoff {
  readonly reason: NonNullable<DirectorItem["handlingReason"]>;
  readonly error: string | null;
}

export type DirectorAction =
  | { readonly type: "park"; readonly itemId: DirectorItemId; readonly handoff: PlannerHandoff }
  | {
      readonly type: "dispatch";
      readonly itemId: DirectorItemId;
      readonly laneAgentId: string;
      readonly attempt: number;
      readonly leaseExpiresAt: string;
    }
  | {
      readonly type: "renew";
      readonly itemId: DirectorItemId;
      readonly leaseExpiresAt: string;
      /** Updated run id when startup reconciliation attaches an orchestration-v2 continuation. */
      readonly runId?: string;
    }
  | {
      readonly type: "interrupt";
      readonly itemId: DirectorItemId;
      readonly runId: string | null;
      readonly reason: "stalled" | "overtime" | "admission_timeout";
      readonly watchdog: WatchdogSnapshot;
    }
  | { readonly type: "verify"; readonly itemId: DirectorItemId; readonly runId?: string }
  /**
   * The worker's turn ended before its evidence passed while its own work was still pending:
   * the item runs again in the same conversation with a note to keep waiting, in the same
   * attempt (so the attempt's time limit still applies).
   */
  | {
      readonly type: "keep_waiting";
      readonly itemId: DirectorItemId;
      readonly leaseExpiresAt: string;
      /** Which note of this attempt, from 1. */
      readonly note: number;
      readonly detail: string;
    }
  | { readonly type: "complete"; readonly itemId: DirectorItemId; readonly detail: string }
  | {
      readonly type: "requeue";
      /** Stable cause for audit events. An error can contain arbitrary worker output. */
      readonly reason:
        | "provider_limit"
        | "private_capacity"
        | "provider_recovered"
        | "restart_unstarted"
        | RetryFailureReason;
      readonly itemId: DirectorItemId;
      readonly nextAttemptAt: string;
      readonly error: string;
      /**
       * The run was refused by a provider usage limit before any spend: the attempt it used is
       * given back and the board shows `provider_limit` instead of `backoff`.
       */
      readonly providerLimit?: true;
      /**
       * True when this `providerLimit` hold was caused by an actual provider `usage_limit`, false
       * for non-quota holds (local busy, retired/unoffered model, account floor, or non-quota
       * admission refusal).
       */
      readonly usageLimit?: boolean;
      /**
       * Gives back the attempt consumed by a run that never started before a server restart, so
       * resuming it once does not burn an evidence retry.
       */
      readonly refundAttempt?: true;
      /** Keep the interrupted chain identifiable until the retry actually owns the item. */
      readonly retainRestart?: true;
    }
  | {
      readonly type: "escalate";
      readonly itemId: DirectorItemId;
      readonly question: string;
      readonly kind: DirectorQuestionKind;
      readonly error: string | null;
    }
  | {
      readonly type: "hold";
      readonly itemId: DirectorItemId;
      readonly reason: KernelHoldReason | null;
      /** True when holding an item specifically for an active usage-limit circuit. */
      readonly usageLimit?: boolean;
    }
  | { readonly type: "board_hold"; readonly reason: DirectorBoardHoldReason | null }
  | {
      readonly type: "planner";
      readonly reason: PlannerReason;
      readonly handoff?: PlannerHandoff;
      readonly initiativeId: DirectorInitiativeId | null;
      readonly itemId: DirectorItemId | null;
    }
  | { readonly type: "charge"; readonly itemId: DirectorItemId; readonly usd: number };

const PRIORITY_RANK: Record<DirectorPriority, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

export const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const ms = (value: string | null) => (value === null ? null : Date.parse(value));

const TRANSIENT_BACKOFF_MS = 2 * 60_000;

const TRANSIENT_FAILURE_RE =
  /\b(server restart|stopped by restart|econnreset|econnrefused|etimedout|socket hang up|502|503|504|bad gateway|service unavailable|gateway timeout|overloaded|temporarily unavailable)\b/i;

const isTransientFailure = (error: string): boolean => TRANSIENT_FAILURE_RE.test(error);

const backoffMs = (attempts: number, error?: string) => {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));
  return error !== undefined && isTransientFailure(error)
    ? Math.min(TRANSIENT_BACKOFF_MS, base)
    : base;
};

/**
 * A queued item waiting on a provider usage hold rather than an ordinary backoff. It is marked
 * `provider_limit` when parked, but an edit clears an item's hold reason; a wait longer than the
 * longest backoff can only have come from a usage hold, so it is still known for one.
 */
export const providerWait = (item: KernelItem, now: number) => {
  if (item.state !== "queued" || item.nextAttemptAt === null) return false;
  const next = Date.parse(item.nextAttemptAt);
  return next > now && (item.holdReason === "provider_limit" || next - now > BACKOFF_MAX_MS);
};

export const exhaustedRetries = (item: KernelItem, now: number) =>
  item.state === "queued" &&
  item.attempts >= item.maxAttempts &&
  item.runId === null &&
  item.holdReason !== "provider_limit" &&
  !providerWait(item, now);

const defaultLane = (agentId: string): KernelLane => ({
  agentId,
  maxConcurrent: 1,
  paused: false,
  dailyCapUsd: null,
  spentTodayUsd: 0,
});

/** Minimum available host memory (12 GiB) that still admits work up to the 95% hard ceiling. */
const HOST_MEMORY_HEADROOM_BYTES = 12 * 1024 * 1024 * 1024;
/** Hard host memory percentage ceiling above which work is always held regardless of free bytes. */
const HOST_MEMORY_HARD_CAP_PERCENT = 95;

/** Board-wide reason no new work starts, in priority order. */
export const boardHold = (state: KernelState): DirectorBoardHoldReason | null => {
  if (state.paused) return "paused";
  if (state.limits.dailyBudgetUsd !== null && state.spentTodayUsd >= state.limits.dailyBudgetUsd)
    return "daily_budget";
  if (
    state.hostMemoryUsedPercent !== null &&
    state.hostMemoryUsedPercent > state.limits.hostMemoryAdmissionPercent &&
    !(
      state.hostMemoryAvailableBytes != null &&
      state.hostMemoryAvailableBytes >= HOST_MEMORY_HEADROOM_BYTES &&
      state.hostMemoryUsedPercent < HOST_MEMORY_HARD_CAP_PERCENT
    )
  )
    return "host_memory";
  const questions = state.items.filter((item) => item.state === "needs_owner").length;
  if (questions > QUESTION_HOLD_THRESHOLD) return "questions_waiting";
  return null;
};

/**
 * An open question that counts toward its department's hold: a run_again ask, which is what an
 * escalation and a worker's needsOwner raise. A stop-check ask (`allow`) is the kernel's own
 * caution and a confirm_done is the Director checking finished work, so those count only toward
 * the board's ceiling (Fable Check). A repeated question is one open item, so it counts once.
 */
const countsForDepartment = (item: KernelItem) =>
  item.state === "needs_owner" && item.questionKind === "run_again";

/** Departments with more open questions than their cap: only urgent work in them starts. */
const questionHeldLanes = (state: KernelState): ReadonlySet<string> => {
  const counts = new Map<string, number>();
  for (const item of state.items)
    if (item.laneAgentId !== null && countsForDepartment(item))
      counts.set(item.laneAgentId, (counts.get(item.laneAgentId) ?? 0) + 1);
  return new Set(
    [...counts].filter(([, count]) => count > LANE_QUESTION_HOLD_THRESHOLD).map(([lane]) => lane),
  );
};

const normalizeQuestion = (question: string) =>
  question
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * The ask bookkeeping when an item asks `question`: the same question as the last one asked
 * (after a bare "run it again") is a repeat, counted on the one ask, not a new ask.
 */
export const askRecord = (
  item: Pick<KernelItem, "askedQuestion" | "questionTimesAsked" | "questionFirstAskedAt">,
  question: string,
  at: string,
): Pick<KernelItem, "askedQuestion" | "questionTimesAsked" | "questionFirstAskedAt"> => {
  const repeat =
    item.askedQuestion != null &&
    normalizeQuestion(item.askedQuestion) === normalizeQuestion(question);
  return repeat
    ? {
        askedQuestion: question,
        questionTimesAsked: (item.questionTimesAsked ?? 1) + 1,
        questionFirstAskedAt: item.questionFirstAskedAt ?? at,
      }
    : { askedQuestion: question, questionTimesAsked: 1, questionFirstAskedAt: at };
};

/**
 * The second read that decides an item: valid only when its `textHash` matches the item's current
 * title, spec, and active standing rules (for both `"clear"` and `"stop"` verdicts, so editing an
 * item or adding a standing rule triggers a fresh read).
 */
export const currentSecondRead = (
  item: Pick<KernelItem, "title" | "spec" | "laneAgentId" | "stopSecondRead">,
  standingRules?: ReadonlyArray<DirectorStandingRule>,
): DirectorStopSecondRead | null =>
  item.stopSecondRead != null &&
  // The hash does not include the lane. A prior clearance cannot follow work into a private lane.
  (item.stopSecondRead.verdict !== "clear" || !isClaudeOnlyLane(item.laneAgentId)) &&
  item.stopSecondRead.textHash ===
    stopTextHash(item, activeStandingRuleTextsFor(standingRules, item.laneAgentId))
    ? item.stopSecondRead
    : null;

/**
 * Items the stop check flags that a second read may clear and that have no read for their current
 * text + active standing rules yet: queued work, and stop-check asks still unanswered.
 * Urgent first, then in dispatch order. None while the Director is paused.
 */
export const secondReadsDue = (state: KernelState): ReadonlyArray<KernelItem> =>
  state.secondRead === true && !state.paused
    ? state.items
        .filter((item) => {
          if (
            item.hardStopApprovedAt !== null ||
            currentSecondRead(item, state.standingRules) !== null
          )
            return false;
          const waiting = item.state === "queued" && !item.handlingReason;
          const asked =
            item.state === "needs_owner" &&
            item.questionKind === "allow" &&
            item.ownerAnswer == null &&
            (item.lastError?.startsWith("Hard stop: ") ?? false);
          return (
            (waiting || asked) &&
            itemStopCheck(item) !== null &&
            secondReadEligible(item, state.secondRead === true)
          );
        })
        .toSorted(byDispatchOrder)
    : [];

const byDispatchOrder = (a: KernelItem, b: KernelItem) =>
  PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
  a.createdAt.localeCompare(b.createdAt) ||
  a.id.localeCompare(b.id);

/**
 * A run refused by a provider usage limit before any spend is not a failure of the work: it
 * waits for the account's reset (an hour when the reset time is unknown) and gives its attempt
 * back, so it never reaches the planner or Owner. A run that spent before the limit hit did
 * work and counts as an attempt like any other failure.
 */
const usageHoldActions = (
  item: KernelItem,
  wake: Pick<
    Extract<DirectorWake, { type: "run_finished" }>,
    "failureClass" | "costUsd" | "resetAt" | "detail"
  >,
  now: number,
): DirectorAction[] | null => {
  if (wake.failureClass !== "usage_limit" || (wake.costUsd ?? 0) > 0) return null;
  return [usageHold(item, wake.resetAt ?? null, wake.detail ?? null, now, true)];
};

/**
 * Waits for the account's reset (an hour when it is unknown) with the attempt given back. An
 * item in a Claude-only lane says in plain words that it waits for a Claude account and does
 * not run anywhere else.
 */
const usageHold = (
  item: KernelItem,
  resetAt: string | null,
  detail: string | null,
  now: number,
  usageLimit = false,
): DirectorAction => {
  const privateLane = item.laneAgentId !== null && isClaudeOnlyLane(item.laneAgentId);
  const reset = ms(resetAt);
  const nextAttemptAt = iso(reset !== null && reset > now ? reset : now + BACKOFF_MAX_MS);
  return {
    type: "requeue",
    reason: privateLane ? "private_capacity" : "provider_limit",
    itemId: item.id,
    nextAttemptAt,
    error: privateLane
      ? claudeOnlyHold(item.laneAgentId, nextAttemptAt)
      : `${detail ?? "The run was refused: its account is on a usage limit."} It runs again at ${nextAttemptAt}.`,
    providerLimit: true,
    usageLimit,
  };
};

const isUnapprovedHardStop = (state: KernelState, item: KernelItem): boolean =>
  item.hardStopApprovedAt === null &&
  itemStopCheck(item) !== null &&
  currentSecondRead(item, state.standingRules)?.verdict !== "clear";

const canDirectorTriage = (state: KernelState, item: KernelItem): boolean =>
  state.directorAgentId != null &&
  !isClaudeOnlyLane(item.laneAgentId) &&
  item.laneAgentId !== state.directorAgentId &&
  (item.triageCount ?? 0) < 1;

/** Private work stays on the board, including handoffs parked before the lane changed. */
const requestReview = (
  item: KernelItem,
  reason: PlannerHandoff["reason"] | "evidence_ambiguous",
  error: string | null,
): DirectorAction => {
  if (isClaudeOnlyLane(item.laneAgentId)) {
    const questions = {
      director_triage: item.question ?? "What guidance should the worker use on the next run?",
      director_review: `Is "${item.title}" done? Approve it, or run it again?`,
      final_failure: "Automatic retries stopped. Run this item again?",
      dependency_failed: "A dependency did not finish. Run this item anyway?",
      evidence_blocked: "The evidence check is blocked. Run this item again?",
      evidence_ambiguous: "The evidence could not be verified. Run this item again?",
    };
    return {
      type: "escalate",
      itemId: item.id,
      question: questions[reason],
      kind: reason === "director_review" ? "confirm_done" : "run_again",
      error: reason === "director_triage" ? null : error,
    };
  }
  return {
    type: "planner",
    reason: reason === "final_failure" ? "item_failed_final" : reason,
    itemId: item.id,
    initiativeId: item.initiativeId,
    ...(reason === "evidence_ambiguous" ? {} : { handoff: { reason, error } }),
  };
};

type RetryFailureReason =
  | "stalled"
  | "overtime"
  | "admission_timeout"
  | "run_failed"
  | "dispatch_failed"
  | "evidence_failed";

/**
 * Authoritative active execution start epoch (ms) for an item.
 * Uses orchestration-v2's `activeStartedAt` when available (null while queued/held before start),
 * falling back to `item.startedAt` when no orchestration-v2 run timing was loaded.
 */
const activeExecutionStartedMs = (state: KernelState, item: KernelItem): number | null => {
  const timing = state.runTiming?.get(item.id);
  if (timing !== undefined) return ms(timing.activeStartedAt);
  return ms(item.startedAt);
};

const failureActions = (
  item: KernelItem,
  error: string,
  now: number,
  reason: RetryFailureReason,
): DirectorAction[] => {
  if (item.attempts >= item.maxAttempts) return [requestReview(item, "final_failure", error)];
  const actions: DirectorAction[] = [
    {
      type: "requeue",
      reason,
      itemId: item.id,
      nextAttemptAt: iso(now + backoffMs(item.attempts, error)),
      error,
    },
  ];
  if (
    item.attempts >= PLANNER_AFTER_FAILURES &&
    item.plannerRequestedAt === null &&
    !isClaudeOnlyLane(item.laneAgentId)
  )
    actions.push({
      type: "planner",
      reason: "item_failed_twice",
      initiativeId: item.initiativeId,
      itemId: item.id,
    });
  return actions;
};

/** A run can report before the kernel has recorded its id; any other id is an older run. */
const sameRun = (item: KernelItem, runId: string) => item.runId === null || item.runId === runId;

/** Actions for the wake itself, before the board-wide sweep. */
const wakeActions = (state: KernelState, wake: DirectorWake, now: number): DirectorAction[] => {
  const find = (id: DirectorItemId) => state.items.find((item) => item.id === id);
  switch (wake.type) {
    case "heartbeat":
    case "changed":
      return [];
    case "startup": {
      const actions: DirectorAction[] = [];
      for (const item of state.items) {
        if (wake.itemId !== undefined && item.id !== wake.itemId) continue;
        if (item.question !== null) continue;
        if (item.state === "verifying") {
          actions.push({ type: "verify", itemId: item.id });
          continue;
        }
        if (item.state !== "running") continue;
        const reconciled = state.startupRuns?.get(item.id);
        if (reconciled === undefined) {
          // Unknown outcome (no thread record available): fall back to checking evidence.
          actions.push({ type: "verify", itemId: item.id });
          continue;
        }
        switch (reconciled.status) {
          case "active":
          case "continuation_pending":
            actions.push({
              type: "renew",
              itemId: item.id,
              leaseExpiresAt: iso(now + LEASE_MS),
              ...(reconciled.runId != null && reconciled.runId !== item.runId
                ? { runId: reconciled.runId }
                : {}),
            });
            break;
          case "completed":
            actions.push({
              type: "verify",
              itemId: item.id,
              ...(reconciled.runId !== item.runId ? { runId: reconciled.runId } : {}),
            });
            break;
          case "unstarted_restart":
            actions.push({
              type: "requeue",
              reason: "restart_unstarted",
              itemId: item.id,
              nextAttemptAt: iso(now),
              error: "The server restarted before this run started.",
              refundAttempt: true,
            });
            break;
          case "failed": {
            const charge: DirectorAction[] =
              reconciled.costUsd !== undefined && reconciled.costUsd > 0
                ? [{ type: "charge", itemId: item.id, usd: reconciled.costUsd }]
                : [];
            actions.push(
              ...charge,
              ...(usageHoldActions(item, reconciled, now) ??
                failureActions(
                  item,
                  reconciled.detail ?? `The run ${reconciled.outcome}.`,
                  now,
                  "run_failed",
                )),
            );
            break;
          }
        }
      }
      return actions;
    }
    case "run_progress": {
      const item = find(wake.itemId);
      if (item?.state !== "running" || !sameRun(item, wake.runId)) return [];
      return [{ type: "renew", itemId: item.id, leaseExpiresAt: iso(now + LEASE_MS) }];
    }
    case "run_finished": {
      const item = find(wake.itemId);
      if (item === undefined) return [];
      const charge: DirectorAction[] =
        wake.costUsd !== undefined && wake.costUsd > 0
          ? [{ type: "charge", itemId: item.id, usd: wake.costUsd }]
          : [];
      // A late report from a run the watchdog already replaced changes nothing but spend.
      if (item.state !== "running" || !sameRun(item, wake.runId)) return charge;
      if (item.question !== null && item.questionKind === "run_again") {
        // Director-first escalation gate: route non-hard-stop worker questions to the Director
        // for a single triage pass (inspect, answer directly, or escalate with a recommendation).
        // Ironclad hard stops (on item or question) or already-triaged asks go straight to Owner.
        const questionHardStop = itemHardStop(item.question) !== null;
        // Why a draft message was not written is for the person who asked for it.
        if (
          canDirectorTriage(state, item) &&
          !isDraftItem(item) &&
          !questionHardStop &&
          !isUnapprovedHardStop(state, item)
        )
          return [...charge, requestReview(item, "director_triage", item.question)];
        return [
          ...charge,
          {
            type: "escalate",
            itemId: item.id,
            question: item.question,
            kind: "run_again",
            error: null,
          },
        ];
      }
      if (wake.outcome === "completed") return [...charge, { type: "verify", itemId: item.id }];
      return [
        ...charge,
        ...(usageHoldActions(item, wake, now) ??
          failureActions(item, wake.detail ?? `The run ${wake.outcome}.`, now, "run_failed")),
      ];
    }
    case "worker_done": {
      const item = find(wake.itemId);
      if (item?.state !== "running") return [];
      if (wake.runId !== null && item.runId !== null && item.runId !== wake.runId) return [];
      return [{ type: "verify", itemId: item.id }];
    }
    case "dispatch_failed": {
      const item = find(wake.itemId);
      if (item?.state !== "running") return [];
      if (wake.providerLimit === true)
        return [usageHold(item, wake.resetAt ?? null, wake.detail, now, wake.usageLimit === true)];
      return failureActions(item, wake.detail, now, "dispatch_failed");
    }
    case "evidence_result": {
      const item = find(wake.itemId);
      if (item?.state !== "verifying") return [];
      switch (wake.verdict) {
        case "pass":
          return [{ type: "complete", itemId: item.id, detail: wake.detail }];
        case "fail": {
          // Stopped too early, not failed: one more turn in the same attempt, within its bounds.
          const notes = wake.notesSent ?? 0;
          const started = activeExecutionStartedMs(state, item);
          const dispatched = ms(item.startedAt);
          const inTime =
            started !== null
              ? now - started - (state.runTiming?.get(item.id)?.restartGapMs ?? 0) <
                ACTIVE_OVERTIME_MULTIPLIER * item.expectedMinutes * 60_000
              : dispatched === null || now - dispatched < ADMISSION_WAIT_TIMEOUT_MS;
          if (wake.workerWaiting === true && notes < MAX_WAIT_NOTES && inTime)
            return [
              {
                type: "keep_waiting",
                itemId: item.id,
                leaseExpiresAt: iso(now + LEASE_MS),
                note: notes + 1,
                detail: wake.detail,
              },
            ];
          return failureActions(item, wake.detail, now, "evidence_failed");
        }
        case "blocked":
          return [requestReview(item, "evidence_blocked", wake.detail)];
        case "needs_owner":
          // Reduce confirm_done spam: internal non-hard-stop items with empty acceptance go to
          // the Director for completion review first; explicit owner_approval/screenshot items
          // and hard-stop items still go straight to Owner.
          if (
            item.acceptance.length === 0 &&
            canDirectorTriage(state, item) &&
            !isUnapprovedHardStop(state, item)
          )
            return [requestReview(item, "director_review", wake.detail)];
          if (isDraftItem(item))
            return [
              {
                type: "escalate",
                itemId: item.id,
                ...draftFinished(wake.report ?? null),
                error: null,
              },
            ];
          return [
            {
              type: "escalate",
              itemId: item.id,
              question: `Is "${item.title}" done? Approve it, or run it again?`,
              kind: "confirm_done",
              error: null,
            },
          ];
        case "ambiguous":
          return item.plannerRequestedAt === null || isClaudeOnlyLane(item.laneAgentId)
            ? [requestReview(item, "evidence_ambiguous", wake.detail)]
            : [];
      }
    }
  }
};

/** The item-specific reason a queued item cannot start, before slots are counted. */
const itemHold = (
  state: KernelState,
  item: KernelItem,
  lane: KernelLane | null,
  initiatives: ReadonlyMap<DirectorInitiativeId, KernelInitiative>,
  now: number,
): DirectorHoldReason | null => {
  const initiative = item.initiativeId === null ? undefined : initiatives.get(item.initiativeId);
  if (initiative !== undefined && initiative.status !== "active") return "initiative_paused";
  if (
    initiative !== undefined &&
    initiative.budgetCapUsd !== null &&
    initiative.spentUsd >= initiative.budgetCapUsd
  )
    return "initiative_budget";
  if (item.dependsOn.some((id) => state.items.some((other) => other.id === id)))
    return "dependencies";
  if (item.nextAttemptAt !== null && Date.parse(item.nextAttemptAt) > now) return "backoff";
  if (lane === null) return "no_lane";
  if (lane.paused) return "lane_paused";
  if (lane.dailyCapUsd !== null && lane.spentTodayUsd >= lane.dailyCapUsd) return "lane_budget";
  return null;
};

/** The kernel's whole decision for one wake. Pure: same inputs, same actions. */
export interface CircuitAdvanceResult {
  readonly circuits: ProviderCircuitMap;
  readonly transitions: ReadonlyArray<ProviderCircuitTransition>;
  /** Provider keys whose circuit just transitioned to `closed`. */
  readonly closedProviders: ReadonlySet<string>;
  /** Provider keys whose circuit just transitioned from `open` to `half_open`. */
  readonly halfOpenedProviders: ReadonlySet<string>;
  /** Provider keys whose circuit just transitioned to `open`. */
  readonly openedProviders: ReadonlySet<string>;
  /** Provider keys whose `half_open` canary slot was just released (e.g. cancelled/interrupted). */
  readonly releasedCanaryProviders: ReadonlySet<string>;
}

const qualifyProviderKey = (key: string, item: KernelItem | undefined): string => {
  if (item === undefined) return key;
  if (parseProviderCircuitKey(key) !== null) return key;
  for (const selection of [item.ranOn?.selection, item.model?.selection, item.model?.fallback]) {
    if (selection && selection.instanceId === key && selection.model.trim().length > 0) {
      return providerCircuitKey(selection.instanceId, selection.model);
    }
  }
  return key;
};

const itemProviderKey = (state: KernelState, item: KernelItem): string | null => {
  const mapped = state.itemProviders?.get(item.id);
  if (mapped !== undefined) {
    return state.providerCircuits?.has(mapped) ? mapped : qualifyProviderKey(mapped, item);
  }
  return (
    selectionKeyOrInstance(item.ranOn?.selection) ??
    selectionKeyOrInstance(item.model?.selection) ??
    null
  );
};

/**
 * Pure per-provider circuit breaker step for one wake.
 * Shared by `decide()` and `DirectorKernel` so live state transitions and pure decision logic
 * stay strictly in lockstep.
 */
export const advanceCircuits = (
  state: KernelState,
  wake: DirectorWake,
  now: number,
  options?: {
    readonly liftedProviders?: ReadonlySet<string>;
  },
): CircuitAdvanceResult => {
  const next = new Map<string, ProviderCircuitState>(state.providerCircuits ?? []);
  const transitions: ProviderCircuitTransition[] = [];
  const closedProviders = new Set<string>();
  const halfOpenedProviders = new Set<string>();
  const openedProviders = new Set<string>();
  const releasedCanaryProviders = new Set<string>();
  const trippedThisWake = new Set<string>();

  const providerFor = (itemId: DirectorItemId, explicit?: string | null): string | null => {
    const found = state.items.find((entry) => entry.id === itemId);
    if (explicit) return next.has(explicit) ? explicit : qualifyProviderKey(explicit, found);
    const mapped = state.itemProviders?.get(itemId);
    if (mapped) return next.has(mapped) ? mapped : qualifyProviderKey(mapped, found);
    return found ? itemProviderKey(state, found) : null;
  };

  const record = (
    providerKey: string,
    result: {
      readonly state: ProviderCircuitState;
      readonly transition: ProviderCircuitTransition | null;
    },
  ) => {
    next.set(providerKey, result.state);
    if (result.state.status === "open" && result.transition?.to === "open") {
      trippedThisWake.add(providerKey);
    }
    if (result.transition !== null) {
      transitions.push(result.transition);
      if (result.transition.to === "closed") closedProviders.add(providerKey);
      if (result.transition.to === "half_open") halfOpenedProviders.add(providerKey);
      if (result.transition.to === "open") openedProviders.add(providerKey);
    }
  };

  switch (wake.type) {
    case "dispatch_failed": {
      const canaryProvider = findCanaryProvider(next, wake.itemId);
      const providerKey = providerFor(wake.itemId, wake.providerKey ?? canaryProvider);
      const shouldTrip = wake.providerLimit === true && wake.usageLimit === true;
      if (shouldTrip) {
        if (providerKey !== null) {
          trippedThisWake.add(providerKey);
          record(
            providerKey,
            tripCircuit(providerKey, next.get(providerKey), now, {
              resetAtMs: ms(wake.resetAt ?? null),
              reason: wake.detail,
              canaryItemId: canaryProvider === providerKey ? wake.itemId : null,
            }),
          );
        }
      } else if (canaryProvider !== null) {
        releasedCanaryProviders.add(canaryProvider);
        next.set(
          canaryProvider,
          releaseCanary(
            next.get(canaryProvider)!,
            now,
            "Canary dispatch failed without usage_limit; releasing probe slot.",
          ),
        );
      }
      break;
    }
    case "run_finished": {
      const item = state.items.find((entry) => entry.id === wake.itemId);
      if (item !== undefined && item.state === "running" && sameRun(item, wake.runId)) {
        const canaryProvider = findCanaryProvider(next, wake.itemId);
        const providerKey = providerFor(wake.itemId, wake.providerKey ?? canaryProvider);
        if (wake.failureClass === "usage_limit") {
          if (providerKey !== null) {
            trippedThisWake.add(providerKey);
            record(
              providerKey,
              tripCircuit(providerKey, next.get(providerKey), now, {
                resetAtMs: ms(wake.resetAt ?? null),
                reason: wake.detail ?? "Worker run hit usage_limit.",
                canaryItemId: canaryProvider === providerKey ? wake.itemId : null,
              }),
            );
          }
        } else if (canaryProvider !== null) {
          if (wake.outcome === "completed") {
            record(
              canaryProvider,
              closeCircuit(
                canaryProvider,
                next.get(canaryProvider),
                now,
                "Canary run completed without provider_limit.",
                wake.itemId,
              ),
            );
          } else if (wake.outcome === "failed") {
            record(
              canaryProvider,
              closeCircuit(
                canaryProvider,
                next.get(canaryProvider),
                now,
                "Canary run executed without provider_limit.",
                wake.itemId,
              ),
            );
          } else {
            releasedCanaryProviders.add(canaryProvider);
            next.set(
              canaryProvider,
              releaseCanary(
                next.get(canaryProvider)!,
                now,
                "Canary run was interrupted; releasing probe slot.",
              ),
            );
          }
        }
      }
      break;
    }
    case "worker_done": {
      const item = state.items.find((entry) => entry.id === wake.itemId);
      if (
        item !== undefined &&
        item.state === "running" &&
        (wake.runId === null || sameRun(item, wake.runId))
      ) {
        const canaryProvider = findCanaryProvider(next, wake.itemId);
        if (canaryProvider !== null) {
          record(
            canaryProvider,
            closeCircuit(
              canaryProvider,
              next.get(canaryProvider),
              now,
              "Canary worker reported done.",
              wake.itemId,
            ),
          );
        }
      }
      break;
    }
    case "evidence_result": {
      if (wake.verdict === "pass") {
        const canaryProvider = findCanaryProvider(next, wake.itemId);
        if (canaryProvider !== null) {
          record(
            canaryProvider,
            closeCircuit(
              canaryProvider,
              next.get(canaryProvider),
              now,
              "Canary passed evidence check.",
              wake.itemId,
            ),
          );
        }
      }
      break;
    }
    case "run_progress": {
      const item = state.items.find((entry) => entry.id === wake.itemId);
      if (item !== undefined && item.state === "running" && sameRun(item, wake.runId)) {
        const canaryProvider = findCanaryProvider(next, wake.itemId);
        if (canaryProvider !== null) {
          const circuit = next.get(canaryProvider)!;
          const timing = state.runTiming?.get(item.id);
          if (timing?.admissionWaiting !== true) {
            const activeStart =
              timing !== undefined
                ? ms(timing.activeStartedAt)
                : (circuit.canaryDispatchedAtMs ?? ms(item.startedAt));
            if (activeStart !== null && now - activeStart >= CANARY_SUSTAINED_PROGRESS_MS) {
              record(
                canaryProvider,
                closeCircuit(
                  canaryProvider,
                  circuit,
                  now,
                  "Canary made sustained active progress without provider_limit.",
                  wake.itemId,
                ),
              );
            }
          }
        }
      }
      break;
    }
    case "startup": {
      for (const [itemId, rec] of state.startupRuns ?? []) {
        if (wake.itemId !== undefined && itemId !== wake.itemId) continue;
        const canaryProvider = findCanaryProvider(next, itemId);
        if (rec.status === "failed" && rec.failureClass === "usage_limit") {
          const providerKey = providerFor(itemId, rec.providerKey ?? canaryProvider);
          if (providerKey !== null) {
            trippedThisWake.add(providerKey);
            record(
              providerKey,
              tripCircuit(providerKey, next.get(providerKey), now, {
                resetAtMs: ms(rec.resetAt ?? null),
                reason: rec.detail ?? "Startup run failed with usage_limit.",
                canaryItemId: canaryProvider === providerKey ? itemId : null,
              }),
            );
          }
        } else if (canaryProvider !== null && rec.status === "completed") {
          record(
            canaryProvider,
            closeCircuit(
              canaryProvider,
              next.get(canaryProvider),
              now,
              "Canary run completed prior to restart.",
              itemId,
            ),
          );
        }
      }
      break;
    }
    case "heartbeat":
    case "changed":
      break;
  }

  // Reconcile any half_open canary that is no longer running (e.g. cancelled, finished, or
  // manually moved) so a circuit can never wedge in half_open.
  for (const [providerKey, circuit] of [...next]) {
    if (circuit.status !== "half_open" || circuit.canaryItemId === null) continue;
    const canaryItem = state.items.find((entry) => entry.id === circuit.canaryItemId);
    if (canaryItem === undefined) {
      if (state.finished.get(circuit.canaryItemId) === "done") {
        record(
          providerKey,
          closeCircuit(providerKey, circuit, now, "Canary item completed.", circuit.canaryItemId),
        );
      } else {
        releasedCanaryProviders.add(providerKey);
        next.set(
          providerKey,
          releaseCanary(circuit, now, "Canary item left the board; releasing probe slot."),
        );
      }
    } else if (canaryItem.state === "verifying") {
      record(
        providerKey,
        closeCircuit(
          providerKey,
          circuit,
          now,
          "Canary item entered verification.",
          circuit.canaryItemId,
        ),
      );
    } else if (canaryItem.state !== "running") {
      releasedCanaryProviders.add(providerKey);
      next.set(
        providerKey,
        releaseCanary(circuit, now, "Canary item is no longer running; releasing probe slot."),
      );
    }
  }

  // Transition open circuits to half_open when cooldown expires or quota hold lifts.
  // When explicit per-provider `options.liftedProviders` are provided, use them directly so a
  // fallback-capable item's `providerHoldLifted` cannot falsely lift an open primary circuit.
  const liftedProviders = new Set<string>(options?.liftedProviders ?? []);
  if (options?.liftedProviders === undefined) {
    for (const itemId of state.providerHoldLifted ?? []) {
      const providerKey = providerFor(itemId);
      if (providerKey !== null) liftedProviders.add(providerKey);
    }
  }
  for (const [providerKey, circuit] of [...next]) {
    if (circuit.status !== "open" || trippedThisWake.has(providerKey)) continue;
    record(
      providerKey,
      evaluateOpenCircuit(providerKey, circuit, now, liftedProviders.has(providerKey)),
    );
  }

  return {
    circuits: next,
    transitions,
    closedProviders,
    halfOpenedProviders,
    openedProviders,
    releasedCanaryProviders,
  };
};

export const decide = (
  state: KernelState,
  wake: DirectorWake,
  now: number,
): ReadonlyArray<DirectorAction> => {
  const actions = wakeActions(state, wake, now);
  const afterActions = actions.reduce(
    (current, action) => applyAction(current, action, now),
    state,
  );
  const after =
    afterActions.providerCircuits !== undefined && state.circuitsAdvanced !== true
      ? {
          ...afterActions,
          providerCircuits: advanceCircuits(state, wake, now).circuits,
        }
      : afterActions;
  const all = [...actions, ...sweep(after, now)];
  if (!all.some((action) => action.type === "planner")) return all;
  const hold = boardHold(after);
  if (hold === null || hold === "questions_waiting") return all;
  // A finished worker must still leave running, even when no planner can be called.
  // Existing handoffs retain their previous request time and triage count.
  return all.flatMap<DirectorAction>((action) => {
    if (action.type !== "planner") return [action];
    if (
      !action.handoff ||
      !action.itemId ||
      state.items.some((item) => item.id === action.itemId && item.handlingReason)
    )
      return [];
    return [{ type: "park", itemId: action.itemId, handoff: action.handoff }];
  });
};

/** Watchdog, verification timeouts, planner triggers, holds and dispatch, over the whole board. */
const sweep = (state: KernelState, now: number): DirectorAction[] => {
  const actions: DirectorAction[] = [];
  let current = state;
  const push = (action: DirectorAction) => {
    actions.push(action);
    current = applyAction(current, action, now);
  };

  // A recovery may land between startup and the next heartbeat, even after a
  // stalled root entered backoff. Reattach before timing out or assigning a retry.
  for (const item of current.items) {
    if (
      (item.state !== "running" && item.state !== "queued") ||
      item.runId === null ||
      item.question !== null
    )
      continue;
    const tip = current.runTiming?.get(item.id)?.continuation;
    if (tip === undefined) continue;
    if (tip.completed) {
      push({ type: "verify", itemId: item.id, runId: tip.runId });
    } else if (tip.runId !== item.runId) {
      push({
        type: "renew",
        itemId: item.id,
        runId: tip.runId,
        leaseExpiresAt: iso(now + LEASE_MS),
      });
    }
  }

  // Watchdog: a stalled, overtime, or admission-timed-out run is stopped and counted as a failure
  // of that item only. Queue/admission wait before the run's authoritative `startedAt` is excluded
  // from active execution overtime and bounded separately by `ADMISSION_WAIT_TIMEOUT_MS`.
  for (const item of current.items) {
    if (item.state !== "running") continue;
    const timing = current.runTiming?.get(item.id);
    const lease = ms(item.leaseExpiresAt);
    const dispatched = ms(item.startedAt);
    const activeStarted = activeExecutionStartedMs(current, item);
    const neverStarted = timing !== undefined && activeStarted === null;
    const admissionWaiting = timing?.admissionWaiting === true;
    const admissionWaitStart = ms(timing?.admissionWaitStartedAt ?? null) ?? dispatched;
    const admittedAt = ms(timing?.admittedAt ?? null);
    const stalled = lease !== null && lease <= now;
    const busy = current.busyItems?.has(item.id) === true || admissionWaiting;
    const lastProgress = ms(item.lastProgressAt);
    const recentProgress =
      lastProgress !== null &&
      activeStarted !== null &&
      lastProgress > activeStarted &&
      now - lastProgress < LEASE_MS;
    const activelyWorking = busy || recentProgress;
    const activeElapsed =
      activeStarted !== null ? now - activeStarted - (timing?.restartGapMs ?? 0) : null;
    const baseOvertimeMs = BASE_OVERTIME_MULTIPLIER * item.expectedMinutes * 60_000;
    const hardOvertimeMs = ACTIVE_OVERTIME_MULTIPLIER * item.expectedMinutes * 60_000;
    const hardOvertime =
      !admissionWaiting && activeElapsed !== null && activeElapsed >= hardOvertimeMs;
    const idleOvertime =
      !admissionWaiting &&
      activeElapsed !== null &&
      activeElapsed >= baseOvertimeMs &&
      !activelyWorking;
    const overtime = hardOvertime || idleOvertime;
    const admissionTimedOut =
      (neverStarted || admissionWaiting) &&
      admissionWaitStart !== null &&
      now - admissionWaitStart >= ADMISSION_WAIT_TIMEOUT_MS;
    if (!stalled && !overtime && !admissionTimedOut) continue;
    // A run that waited in admission and just transitioned to admitted startup or active execution
    // gets a full lease from that transition even if the last renewal happened while waiting.
    const transitionStart = activeStarted ?? admittedAt;
    const startedSinceLastLease =
      timing !== undefined &&
      !admissionWaiting &&
      transitionStart !== null &&
      now - transitionStart < LEASE_MS &&
      (lastProgress ?? dispatched ?? 0) < transitionStart;
    if (stalled && !overtime && !admissionTimedOut && startedSinceLastLease) {
      push({ type: "renew", itemId: item.id, leaseExpiresAt: iso(transitionStart + LEASE_MS) });
      continue;
    }
    // Quiet but mid-command or waiting in admission: keep waiting until either active overtime
    // (`4 * expectedMinutes` hard cap, or `2 * expectedMinutes` once idle) or admission wait limit.
    if (busy && !overtime && !admissionTimedOut) {
      push({ type: "renew", itemId: item.id, leaseExpiresAt: iso(now + LEASE_MS) });
      continue;
    }
    const reason: "stalled" | "overtime" | "admission_timeout" =
      stalled && !busy ? "stalled" : admissionTimedOut ? "admission_timeout" : "overtime";
    // Multiple limits can expire together. Follow the same precedence as the reported reason.
    const limit: Pick<WatchdogSnapshot, "threshold" | "thresholdMs"> =
      reason === "stalled"
        ? { threshold: "lease", thresholdMs: LEASE_MS }
        : reason === "admission_timeout"
          ? { threshold: "admission", thresholdMs: ADMISSION_WAIT_TIMEOUT_MS }
          : hardOvertime
            ? { threshold: "hard_cap", thresholdMs: hardOvertimeMs }
            : { threshold: "idle", thresholdMs: baseOvertimeMs };
    push({
      type: "interrupt",
      itemId: item.id,
      runId: item.runId,
      reason,
      watchdog: {
        evaluatedAtMs: now,
        lastProgressAtMs: lastProgress,
        leaseExpiresAtMs: lease,
        activeStartedAtMs: activeStarted,
        ...(timing?.restartGapMs ? { restartGapMs: timing.restartGapMs } : {}),
        hasRunTiming: timing !== undefined,
        admissionWaitStartedAtMs: admissionWaitStart,
        admittedAtMs: admittedAt,
        busy,
        admissionWaiting,
        expectedMinutes: item.expectedMinutes,
        ...limit,
      },
    });
    // A worker asked for an owner decision. Keep its run tracked until interruption is
    // confirmed and charged; retrying here would discard the question on the next dispatch.
    if (item.question !== null && item.questionKind === "run_again") {
      push({ type: "renew", itemId: item.id, leaseExpiresAt: iso(now + LEASE_MS) });
      continue;
    }
    const error =
      reason === "stalled"
        ? "No activity for 15 minutes; stopped by the watchdog."
        : reason === "admission_timeout"
          ? "Waited over 2 hours for a run slot without starting; stopped by the watchdog."
          : hardOvertime
            ? `Ran past four times its expected ${item.expectedMinutes} minutes; stopped by the watchdog.`
            : `Ran past twice its expected ${item.expectedMinutes} minutes; stopped by the watchdog.`;
    for (const action of failureActions(item, error, now, reason))
      push(
        action.type === "requeue" && timing?.restartStopped
          ? { ...action, retainRestart: true }
          : action,
      );
  }

  // Verification that never resolves asks Owner instead of sitting silently.
  for (const item of current.items) {
    if (item.state !== "verifying") continue;
    const since = ms(item.lastProgressAt) ?? ms(item.updatedAt) ?? now;
    const pullRequest = waitsForPullRequest(item);
    if (now - since < (pullRequest ? PR_VERIFY_TIMEOUT_MS : VERIFY_TIMEOUT_MS)) continue;
    const read = current.pendingEvidence?.get(item.id);
    // A pull request item is only asked about once its evidence was read this run: a merged one
    // passes on that read, so a question asked before it could be false.
    if (pullRequest && read === undefined) continue;
    // Defer only this timer. Verification continues on each heartbeat, including
    // when the PR merges. Never rely on a missed refresh or a different acceptance.
    const hold = read?.siteHold;
    if (
      hold &&
      read.pullRequestOpen &&
      pullRequest &&
      item.acceptance.length === 1 &&
      item.acceptance[0]?.target === hold.target &&
      item.question === null &&
      item.holdReason === null &&
      hold.checkedAt <= now &&
      now - hold.checkedAt < 2 * HEARTBEAT_MS &&
      now < hold.dueAt
    )
      continue;
    if (isClaudeOnlyLane(item.laneAgentId)) {
      push(requestReview(item, "evidence_ambiguous", read?.detail ?? "Verification timed out."));
      continue;
    }
    push({
      type: "escalate",
      itemId: item.id,
      question:
        read === undefined
          ? `"${item.title}" could not be confirmed done within an hour. Approve it, or run it again?`
          : read.pullRequestOpen
            ? `"${item.title}" has a pull request still open after 24 hours. Approve it, or run it again?`
            : `"${item.title}" could not be confirmed done in ${pullRequest ? "24 hours" : "an hour"}. Approve it, or run it again?`,
      kind: "confirm_done",
      error: read?.detail ?? "Verification timed out.",
    });
  }

  // A held ambiguous verdict is still actionable when the board resumes.
  for (const item of current.items) {
    if (
      item.state === "verifying" &&
      (item.plannerRequestedAt === null || isClaudeOnlyLane(item.laneAgentId)) &&
      current.ambiguousEvidence?.has(item.id)
    )
      push(requestReview(item, "evidence_ambiguous", item.lastError));
  }

  // An outcome with no work yet needs the planner to break it down. One still empty a day after
  // the ask is asked again: the ask can fail after it was recorded (a busy Director, a restart).
  for (const initiative of current.initiatives) {
    if (
      initiative.status === "active" &&
      initiative.itemCount === 0 &&
      (initiative.plannerRequestedAt === null ||
        now - Date.parse(initiative.plannerRequestedAt) >= PLANNER_REASK_MS)
    )
      push({
        type: "planner",
        reason: "initiative_breakdown",
        initiativeId: initiative.id,
        itemId: null,
      });
  }

  const hold = boardHold(current);
  if (hold !== current.hold) push({ type: "board_hold", reason: hold });
  const questionLanes = questionHeldLanes(current);

  const lanes = new Map(current.lanes.map((lane) => [lane.agentId, lane]));
  const initiatives = new Map(current.initiatives.map((initiative) => [initiative.id, initiative]));
  const running = (laneAgentId: string | null) =>
    current.items.filter(
      (item) =>
        item.state === "running" && (laneAgentId === null || item.laneAgentId === laneAgentId),
    ).length;

  // Within one priority, give each eligible lane a turn before filling its
  // second slot. Never change ownership or take a slot from urgent work.
  const load = new Map<string, number>();
  for (const item of current.items) {
    if (item.state === "running" && item.laneAgentId)
      load.set(item.laneAgentId, (load.get(item.laneAgentId) ?? 0) + 1);
  }
  const rank = new Map<DirectorItemId, number>();
  const queued = current.items.filter((item) => item.state === "queued").toSorted(byDispatchOrder);
  for (const item of queued) {
    const id = item.laneAgentId;
    if (
      !id ||
      item.handlingReason ||
      itemHold(current, item, lanes.get(id) ?? defaultLane(id), initiatives, now)
    )
      continue;
    const count = load.get(id) ?? 0;
    rank.set(item.id, count);
    load.set(id, count + 1);
  }
  queued.sort(
    (a, b) =>
      PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
      (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0) ||
      byDispatchOrder(a, b),
  );
  if (current.recentDispatches)
    balanceBackground(queued, rank, current.recentDispatches, now, initiatives);
  // The store rejects new cycles. Older or imported boards can still contain
  // one. Hand off a single edge per cycle, never the downstream waiters.
  const waiting = new Map(queued.map((item) => [item.id, item]));
  const visited = new Set<DirectorItemId>();
  const path = new Set<DirectorItemId>();
  const loops = new Map<DirectorItemId, DirectorItemId>();
  const visit = (item: KernelItem) => {
    if (visited.has(item.id) || item.handlingReason) return;
    visited.add(item.id);
    path.add(item.id);
    for (const id of item.dependsOn) {
      if (path.has(id)) {
        loops.set(item.id, id);
        break;
      }
      const next = waiting.get(id);
      if (next) visit(next);
    }
    path.delete(item.id);
  };
  for (const item of queued) visit(item);
  // Tracks providers that have already admitted their single canary during this sweep.
  const claimedCanary = new Map<string, DirectorItemId>();
  const isCanaryActive = (
    providerKey: string,
    circuit: ProviderCircuitState | undefined,
  ): boolean => {
    if (claimedCanary.has(providerKey)) return true;
    if (circuit === undefined || circuit.status !== "half_open" || circuit.canaryItemId === null)
      return false;
    const canary = current.items.find((entry) => entry.id === circuit.canaryItemId);
    return canary !== undefined && canary.state === "running";
  };
  for (const queuedItem of queued) {
    let item = queuedItem;
    if (item.handlingReason) {
      // Hand off a parked item on its first planner turn, or re-ask after the bounded cooldown
      // if an earlier planner wake was missed, interrupted by a restart, or left it unresolved.
      const requestedAt =
        item.plannerRequestedAt === null ? Number.NaN : Date.parse(item.plannerRequestedAt);
      if (
        isClaudeOnlyLane(item.laneAgentId) ||
        item.plannerRequestedAt === null ||
        Number.isNaN(requestedAt) ||
        now - requestedAt >= ITEM_HANDOFF_REASK_MS
      )
        push(requestReview(item, item.handlingReason, item.lastError));
      continue;
    }
    // Older boards can have consumed the retry budget before their backoff
    // was replaced by a lane or slot hold. A retained run can still recover.
    if (exhaustedRetries(item, now)) {
      push(requestReview(item, "final_failure", item.lastError));
      continue;
    }
    const providerKey =
      current.providerCircuits !== undefined ? itemProviderKey(current, item) : null;
    const circuit = providerKey !== null ? current.providerCircuits?.get(providerKey) : undefined;
    const circuitStatus =
      providerKey !== null
        ? effectiveCircuitStatus(
            circuit,
            now,
            current.circuitsAdvanced === true ||
              (circuit?.updatedAtMs === now && circuit.status === "open")
              ? false
              : current.providerHoldLifted?.has(item.id) === true,
          )
        : "closed";
    const circuitBusy =
      providerKey !== null &&
      (circuitStatus === "open" ||
        (circuitStatus === "half_open" && isCanaryActive(providerKey, circuit)));
    if (providerWait(item, now)) {
      if (current.providerHoldLifted?.has(item.id) !== true) continue;
      // Do not prematurely release parked siblings while the provider circuit is open or
      // already probing with another canary.
      if (circuitBusy) continue;
      // The hold that parked it no longer stops where it would run: it goes now, with no
      // attempt spent, instead of waiting for a reset that is not its own.
      push({
        type: "requeue",
        reason: "provider_recovered",
        itemId: item.id,
        nextAttemptAt: iso(now),
        error:
          "The usage hold it was waiting on no longer stops the account and model it runs on now, so it runs now.",
      });
      item = current.items.find((entry) => entry.id === item.id) ?? item;
    }
    // Work only Owner decides (client sends, purchases, secrets, deletes, pricing, approved
    // wording) asks him first; his "go ahead" is the only way past it. Send or purchase wording
    // alone waits for the review model's second read, which may clear it.
    const stop = item.hardStopApprovedAt === null ? itemStopCheck(item) : null;
    const secondRead =
      stop !== null &&
      current.secondRead === true &&
      !current.paused &&
      secondReadEligible(item, current.secondRead === true)
        ? currentSecondRead(item, current.standingRules)
        : undefined;
    // The read is still running; the kernel wakes when it lands.
    if (secondRead === null) continue;
    if (stop !== null && secondRead?.verdict !== "clear") {
      push({
        type: "escalate",
        itemId: item.id,
        question: hardStopQuestion(item.title, stop),
        kind: "allow",
        error: `Hard stop: ${stop.category.replaceAll("_", " ")}.`,
      });
      continue;
    }
    const cycle = loops.get(item.id);
    if (
      cycle &&
      !current.paused &&
      (item.initiativeId === null || initiatives.get(item.initiativeId)?.status === "active")
    ) {
      push(
        requestReview(
          item,
          "dependency_failed",
          `Dependency cycle through ${cycle}. Review and remove the incorrect dependency before retrying.`,
        ),
      );
      continue;
    }
    // the owner's "run it anyway" (`ownerApprovedAt`) overrides failed dependencies and the item cap.
    const overridden = item.ownerApprovedAt !== null;
    const blockedBy = item.dependsOn.find(
      (id) =>
        !current.items.some((other) => other.id === id) && current.finished.get(id) !== "done",
    );
    if (blockedBy !== undefined && !overridden) {
      push(
        requestReview(
          item,
          "dependency_failed",
          `Dependency ${blockedBy} is ${current.finished.get(blockedBy) ?? "missing"}.`,
        ),
      );
      continue;
    }
    if (item.budgetCapUsd !== null && item.costUsd >= item.budgetCapUsd && !overridden) {
      push({
        type: "escalate",
        itemId: item.id,
        question: `This job reached its $${item.budgetCapUsd.toFixed(2)} limit. Allow more?`,
        kind: "run_again",
        error: "Item budget reached.",
      });
      continue;
    }
    const lane =
      item.laneAgentId === null
        ? null
        : (lanes.get(item.laneAgentId) ?? defaultLane(item.laneAgentId));
    const reason = itemHold(current, item, lane, initiatives, now);
    if (reason === "no_lane" && item.plannerRequestedAt === null)
      push({
        type: "planner",
        reason: "needs_lane",
        initiativeId: item.initiativeId,
        itemId: item.id,
      });
    if (reason !== null && reason !== item.holdReason)
      push({ type: "hold", itemId: item.id, reason });
    // Open questions hold only new work that can wait, and only in the department that asked
    // (or everywhere past the board's ceiling); urgent work still starts. That hold is the
    // item's reason; under the other board-wide holds the board event says why.
    const questionHeld =
      reason === null &&
      lane !== null &&
      !isUrgentWork(item) &&
      (hold === "questions_waiting" || questionLanes.has(lane.agentId));
    if (questionHeld) {
      if (item.holdReason !== "questions_waiting")
        push({ type: "hold", itemId: item.id, reason: "questions_waiting" });
      continue;
    }
    const held = hold !== null && hold !== "questions_waiting";
    // The department hold lifted while another board hold stops it: that hold, not a stale
    // "questions waiting", is why it waits.
    if (reason === null && held && item.holdReason === "questions_waiting")
      push({ type: "hold", itemId: item.id, reason: null });
    if (reason !== null || lane === null || held) continue;
    // Per-provider circuit gate: hold items targeting an open provider or a half-open provider
    // that already has a canary probe in flight, without consuming attempts or hammering dispatch.
    if (circuitBusy) {
      if (item.holdReason !== "provider_limit" || item.usageLimitHold !== true)
        push({ type: "hold", itemId: item.id, reason: "provider_limit", usageLimit: true });
      continue;
    }
    // Lane before global: a later item can fill the last global slot, but never this lane, so
    // the reason recorded here stays true until something actually changes.
    if (running(lane.agentId) >= lane.maxConcurrent) {
      if (item.holdReason !== "waiting_for_lane")
        push({ type: "hold", itemId: item.id, reason: "waiting_for_lane" });
      continue;
    }
    if (running(null) >= current.limits.globalConcurrency) {
      if (item.holdReason !== "waiting_for_slot")
        push({ type: "hold", itemId: item.id, reason: "waiting_for_slot" });
      continue;
    }
    if (providerKey !== null && circuitStatus === "half_open") {
      claimedCanary.set(providerKey, item.id);
    }
    push({
      type: "dispatch",
      itemId: item.id,
      laneAgentId: lane.agentId,
      attempt: item.attempts + 1,
      leaseExpiresAt: iso(now + LEASE_MS),
    });
  }
  return actions;
};

const TERMINAL: ReadonlySet<DirectorItemState> = new Set(["done", "failed", "cancelled"]);

/**
 * The only way an action changes board state. The kernel persists what this returns; the shadow
 * kernel only logs the action.
 */
export const applyAction = (state: KernelState, action: DirectorAction, now: number): KernelState =>
  applyWith(state, action, now, undefined);

/**
 * Applies `actions` in order and returns the final state with every item they changed, finished
 * ones included, as the rows to persist.
 */
export const reduceActions = (
  state: KernelState,
  actions: ReadonlyArray<DirectorAction>,
  now: number,
): { readonly state: KernelState; readonly touched: ReadonlyMap<DirectorItemId, KernelItem> } => {
  const touched = new Map<DirectorItemId, KernelItem>();
  const next = actions.reduce(
    (current, action) => applyWith(current, action, now, (item) => touched.set(item.id, item)),
    state,
  );
  return { state: next, touched };
};

/** Timeline kind for an action; the shadow kernel prefixes `shadow.` instead. */
export const actionKind = (action: DirectorAction): string =>
  action.type === "board_hold"
    ? "board.hold"
    : action.type === "planner"
      ? "planner.requested"
      : `item.${action.type}`;

const applyWith = (
  state: KernelState,
  action: DirectorAction,
  now: number,
  onItem: ((item: KernelItem) => void) | undefined,
): KernelState => {
  const at = iso(now);
  const touch = (itemId: DirectorItemId, change: (item: KernelItem) => Partial<KernelItem>) => {
    const items: KernelItem[] = [];
    let finished = state.finished;
    for (const item of state.items) {
      if (item.id !== itemId) {
        items.push(item);
        continue;
      }
      const next = { ...item, ...change(item), updatedAt: at, revision: item.revision + 1 };
      onItem?.(next);
      if (TERMINAL.has(next.state)) {
        finished = new Map(finished).set(next.id, next.state);
      } else items.push(next);
    }
    return { ...state, items, finished };
  };
  switch (action.type) {
    case "dispatch":
      return touch(action.itemId, (item) => ({
        state: "running",
        laneAgentId: action.laneAgentId,
        attempts: item.attempts + 1,
        runId: null,
        startedAt: at,
        lastProgressAt: at,
        leaseExpiresAt: action.leaseExpiresAt,
        nextAttemptAt: null,
        holdReason: null,
        usageLimitHold: false,
        question: null,
        questionKind: null,
      }));
    case "renew":
      return touch(action.itemId, (item) => ({
        ...(item.state === "queued" && action.runId !== undefined
          ? {
              state: "running" as const,
              nextAttemptAt: null,
              holdReason: null,
              usageLimitHold: false,
              lastError: null,
            }
          : {}),
        ...(action.runId !== undefined ? { runId: action.runId } : {}),
        lastProgressAt: at,
        leaseExpiresAt: action.leaseExpiresAt,
      }));
    case "interrupt":
      return state;
    case "keep_waiting":
      // Same attempt: attempts and dispatch startedAt stay, so active overtime still ends it.
      return touch(action.itemId, () => ({
        state: "running",
        runId: null,
        lastProgressAt: at,
        leaseExpiresAt: action.leaseExpiresAt,
        holdReason: null,
        usageLimitHold: false,
      }));
    case "verify":
      return touch(action.itemId, () => ({
        ...(action.runId !== undefined ? { runId: action.runId } : {}),
        state: "verifying",
        nextAttemptAt: null,
        leaseExpiresAt: null,
        lastProgressAt: at,
        holdReason: null,
        usageLimitHold: false,
      }));
    case "complete":
      return touch(action.itemId, () => ({
        state: "done",
        lastError: null,
        leaseExpiresAt: null,
        holdReason: null,
        usageLimitHold: false,
        question: null,
        questionKind: null,
      }));
    case "requeue":
      return touch(action.itemId, (item) => ({
        state: "queued",
        runId: action.retainRestart ? item.runId : null,
        leaseExpiresAt: null,
        startedAt: action.retainRestart ? item.startedAt : null,
        nextAttemptAt: action.nextAttemptAt,
        lastError: action.error,
        ...(action.providerLimit === true || action.refundAttempt === true
          ? { attempts: Math.max(0, item.attempts - 1) }
          : {}),
        holdReason:
          action.providerLimit === true
            ? "provider_limit"
            : action.reason === "restart_unstarted"
              ? null
              : "backoff",
        usageLimitHold: action.providerLimit === true && action.usageLimit === true,
      }));
    case "escalate":
      return touch(action.itemId, (item) => ({
        ...askRecord(item, action.question, at),
        state: "needs_owner",
        handlingReason: undefined,
        leaseExpiresAt: null,
        holdReason: null,
        usageLimitHold: false,
        question: action.question,
        questionKind: action.kind,
        // A worker's choices belong to its own question, not to one the kernel asks instead.
        questionChoices: action.question === item.question ? item.questionChoices : undefined,
        sourceClearedAt: null,
        lastError: action.error ?? item.lastError,
      }));
    case "hold":
      return touch(action.itemId, () => ({
        holdReason: action.reason,
        usageLimitHold: action.reason === "provider_limit" && action.usageLimit === true,
      }));
    case "board_hold":
      return { ...state, hold: action.reason };
    case "park":
    case "planner":
      if (action.itemId !== null)
        return touch(action.itemId, (item) => ({
          plannerRequestedAt: action.type === "park" ? null : at,
          ...(action.handoff
            ? {
                state: "queued" as const,
                handlingReason: action.handoff.reason,
                lastError: action.handoff.error,
                ...(action.handoff.reason === "director_triage"
                  ? {}
                  : {
                      question: null,
                      questionKind: null,
                      questionChoices: undefined,
                    }),
                ...(action.type === "planner" &&
                (action.handoff.reason === "director_triage" ||
                  action.handoff.reason === "director_review")
                  ? {
                      triageCount:
                        item.handlingReason === action.handoff.reason &&
                        item.plannerRequestedAt !== null
                          ? Math.max(1, item.triageCount ?? 0)
                          : (item.triageCount ?? 0) + 1,
                    }
                  : {}),
                sourceClearedAt: null,
                leaseExpiresAt: null,
                nextAttemptAt: null,
                holdReason: null,
                usageLimitHold: false,
              }
            : {}),
        }));
      return {
        ...state,
        initiatives: state.initiatives.map((initiative) =>
          action.type === "planner" && initiative.id === action.initiativeId
            ? { ...initiative, plannerRequestedAt: at }
            : initiative,
        ),
      };
    case "charge": {
      const item = state.items.find((candidate) => candidate.id === action.itemId);
      const next = touch(action.itemId, (current) => ({ costUsd: current.costUsd + action.usd }));
      return {
        ...next,
        spentTodayUsd: state.spentTodayUsd + action.usd,
        lanes: state.lanes.map((lane) =>
          lane.agentId === item?.laneAgentId
            ? { ...lane, spentTodayUsd: lane.spentTodayUsd + action.usd }
            : lane,
        ),
        initiatives: state.initiatives.map((initiative) =>
          initiative.id === item?.initiativeId
            ? { ...initiative, spentUsd: initiative.spentUsd + action.usd }
            : initiative,
        ),
      };
    }
  }
};

/** One plain sentence per action, for the timeline. */
export const describeAction = (action: DirectorAction, title: string | null): string => {
  const name = title === null ? "the board" : `"${title}"`;
  switch (action.type) {
    case "dispatch":
      return `Started ${name} on ${action.laneAgentId} (attempt ${action.attempt}).`;
    case "renew":
      return `${name} is still working.`;
    case "interrupt":
      if (action.reason === "stalled") return `Stopped ${name}: no activity for 15 minutes.`;
      if (action.reason === "admission_timeout") {
        return `Stopped ${name}: waited over 2 hours for a run slot without starting.`;
      }
      if (action.watchdog?.threshold === "hard_cap") {
        return `Stopped ${name}: it reached the ${action.watchdog.thresholdMs / 60_000}-minute hard cap (four times its expected time).`;
      }
      if (action.watchdog?.threshold === "idle") {
        return `Stopped ${name}: it ran past twice its expected time.`;
      }
      return `Stopped ${name}: it exceeded its time limit.`;
    case "verify":
      return `Checking the evidence for ${name}.`;
    case "keep_waiting":
      return `${name} ended its turn while its own work was still pending, and its evidence does not pass yet: asked it to keep waiting in the foreground (note ${action.note} of ${MAX_WAIT_NOTES}). ${action.detail}`;
    case "complete":
      return `${name} is done: ${action.detail}`;
    case "requeue":
      return action.reason === "restart_unstarted"
        ? `${name} did not start before the server restarted: queued to run again without using a retry.`
        : `${name} will run again at ${action.nextAttemptAt}: ${action.error}`;
    case "escalate":
      return `${name} needs you: ${action.question}`;
    case "hold":
      return action.reason === null
        ? `${name} is no longer held.`
        : `${name} is waiting: ${HOLD_WORDS[action.reason]}.`;
    case "board_hold":
      return action.reason === null
        ? "New work can start again."
        : `No new work starts: ${BOARD_HOLD_WORDS[action.reason]}.`;
    case "park":
      return `Parked ${name} for Director review when the board resumes.`;
    case "planner":
      return `Asked the Director to ${PLANNER_WORDS[action.reason]}${title === null ? "" : ` for ${name}`}.`;
    case "charge":
      return `${name} spent $${action.usd.toFixed(2)}.`;
  }
};

export const HOLD_WORDS: Record<KernelHoldReason, string> = {
  waiting_for_slot: "every slot is busy",
  waiting_for_lane: "its agent is busy",
  dependencies: "earlier work is not done yet",
  no_lane: "no agent is assigned",
  lane_paused: "its agent is paused",
  lane_budget: "its agent reached today's budget",
  initiative_budget: "its outcome reached its budget",
  initiative_paused: "its outcome is paused",
  backoff: "waiting before the next try",
  provider_limit: "its account is on a usage limit until the reset",
  hard_stop: "it needs your decision first",
  questions_waiting: `its department has more than ${LANE_QUESTION_HOLD_THRESHOLD} questions waiting for you, so only its urgent work starts`,
};
export const BOARD_HOLD_WORDS: Record<DirectorBoardHoldReason, string> = {
  paused: "the Director is paused",
  daily_budget: "today's budget is used up",
  host_memory: "the server is low on memory",
  questions_waiting: `more than ${QUESTION_HOLD_THRESHOLD} questions wait for you across the board, so only urgent work starts`,
};
const PLANNER_WORDS: Record<PlannerReason, string> = {
  initiative_breakdown: "break the outcome into work",
  director_triage: "review the worker's question before escalating to you",
  director_review: "review completed work before asking you",
  item_failed_final: "find another way to finish the work",
  dependency_failed: "resolve unfinished earlier work",
  evidence_blocked: "resolve the blocked verification",
  item_failed_twice: "rethink work that failed twice",
  evidence_ambiguous: "judge unclear evidence",
  needs_lane: "pick an agent",
};
