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

import { claudeOnlyHold, isClaudeOnlyLane } from "./ClaudeOnlyLanes.ts";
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
 * The kernel's hold reasons: the board's, plus `questions_waiting` for an item whose department
 * has more open questions than its cap. Apps get that one as `questionsHold` (see the store).
 */
export type KernelHoldReason = DirectorHoldReason | "questions_waiting";

export interface KernelItem extends Omit<DirectorItem, "holdReason"> {
  readonly holdReason: KernelHoldReason | null;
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
}

export interface KernelInitiative {
  readonly id: DirectorInitiativeId;
  readonly status: DirectorInitiativeStatus;
  readonly budgetCapUsd: number | null;
  readonly spentUsd: number;
  readonly plannerRequestedAt: string | null;
  /** Items ever created for it, open or finished. */
  readonly itemCount: number;
}

export interface KernelLane {
  readonly agentId: string;
  readonly maxConcurrent: number;
  readonly paused: boolean;
  readonly dailyCapUsd: number | null;
  readonly spentTodayUsd: number;
}

export interface KernelState {
  readonly paused: boolean;
  /** The board hold last written to the timeline. */
  readonly hold: DirectorBoardHoldReason | null;
  readonly limits: DirectorLimits;
  readonly spentTodayUsd: number;
  /** Host memory in use, 0-100, or null when unknown (unknown admits work). */
  readonly hostMemoryUsedPercent: number | null;
  /**
   * Running items whose worker has a command, tool call or background task still in progress,
   * or whose run is held for a free slot by the cap on runs at once.
   * A long build prints nothing for a while, and a held run has not begun; neither is a stall.
   */
  readonly busyItems?: ReadonlySet<DirectorItemId>;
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
   * `DIRECTOR_STOP_SECOND_READ=on` in live mode: a job the send or purchase wording flags waits
   * for the review model's read (`stopSecondRead`) instead of asking Owner at once. Absent means
   * off. While paused no read starts, so flagged jobs ask Owner.
   */
  readonly secondRead?: boolean;
  /** Active and inactive standing rules loaded from the board store. */
  readonly standingRules?: ReadonlyArray<DirectorStandingRule>;
  /** Configured Director agent id on the board; null/undefined disables Director-first triage. */
  readonly directorAgentId?: string | null;
}

export type RunOutcome = "completed" | "failed" | "interrupted";
/** `blocked`: the work cannot finish without Owner (a pull request closed or its checks failed). */
export type EvidenceVerdict = "pass" | "fail" | "blocked" | "ambiguous" | "needs_owner";

/** What woke the kernel. */
export type DirectorWake =
  | { readonly type: "heartbeat" }
  /** The server just started: runs in flight before it stopped have unknown outcomes. */
  | { readonly type: "startup" }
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
      readonly resetAt?: string | null;
    }
  | {
      readonly type: "evidence_result";
      readonly itemId: DirectorItemId;
      readonly verdict: EvidenceVerdict;
      readonly detail: string;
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

export type DirectorAction =
  | {
      readonly type: "dispatch";
      readonly itemId: DirectorItemId;
      readonly laneAgentId: string;
      readonly attempt: number;
      readonly leaseExpiresAt: string;
    }
  | { readonly type: "renew"; readonly itemId: DirectorItemId; readonly leaseExpiresAt: string }
  | {
      readonly type: "interrupt";
      readonly itemId: DirectorItemId;
      readonly runId: string | null;
      readonly reason: "stalled" | "overtime";
    }
  | { readonly type: "verify"; readonly itemId: DirectorItemId }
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
      readonly itemId: DirectorItemId;
      readonly nextAttemptAt: string;
      readonly error: string;
      /**
       * The run was refused by a provider usage limit before any spend: the attempt it used is
       * given back and the board shows `provider_limit` instead of `backoff`.
       */
      readonly providerLimit?: true;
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
    }
  | { readonly type: "board_hold"; readonly reason: DirectorBoardHoldReason | null }
  | {
      readonly type: "planner";
      readonly reason: PlannerReason;
      readonly handoff?: {
        readonly reason: NonNullable<DirectorItem["handlingReason"]>;
        readonly error: string | null;
      };
      readonly initiativeId: DirectorInitiativeId | null;
      readonly itemId: DirectorItemId | null;
    }
  | { readonly type: "charge"; readonly itemId: DirectorItemId; readonly usd: number };

const PRIORITY_RANK: Record<DirectorPriority, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

export const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const ms = (value: string | null) => (value === null ? null : Date.parse(value));

const backoffMs = (attempts: number) =>
  Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));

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

const defaultLane = (agentId: string): KernelLane => ({
  agentId,
  maxConcurrent: 1,
  paused: false,
  dailyCapUsd: null,
  spentTodayUsd: 0,
});

/** Board-wide reason no new work starts, in priority order. */
export const boardHold = (state: KernelState): DirectorBoardHoldReason | null => {
  if (state.paused) return "paused";
  if (state.limits.dailyBudgetUsd !== null && state.spentTodayUsd >= state.limits.dailyBudgetUsd)
    return "daily_budget";
  if (
    state.hostMemoryUsedPercent !== null &&
    state.hostMemoryUsedPercent > state.limits.hostMemoryAdmissionPercent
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
  wake: Extract<DirectorWake, { type: "run_finished" }>,
  now: number,
): DirectorAction[] | null => {
  if (wake.failureClass !== "usage_limit" || (wake.costUsd ?? 0) > 0) return null;
  return [usageHold(item, wake.resetAt ?? null, wake.detail ?? null, now)];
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
): DirectorAction => {
  const reset = ms(resetAt);
  const nextAttemptAt = iso(reset !== null && reset > now ? reset : now + BACKOFF_MAX_MS);
  return {
    type: "requeue",
    itemId: item.id,
    nextAttemptAt,
    error:
      item.laneAgentId !== null && isClaudeOnlyLane(item.laneAgentId)
        ? claudeOnlyHold(item.laneAgentId, nextAttemptAt)
        : `${detail ?? "The run was refused: its account is on a usage limit."} It runs again at ${nextAttemptAt}.`,
    providerLimit: true,
  };
};

const isUnapprovedHardStop = (state: KernelState, item: KernelItem): boolean =>
  item.hardStopApprovedAt === null &&
  itemStopCheck(item) !== null &&
  currentSecondRead(item, state.standingRules)?.verdict !== "clear";

const canDirectorTriage = (state: KernelState, item: KernelItem): boolean =>
  state.directorAgentId != null &&
  item.laneAgentId !== state.directorAgentId &&
  (item.triageCount ?? 0) < 1;

const handToDirector = (
  item: KernelItem,
  reason: NonNullable<DirectorItem["handlingReason"]>,
  error: string | null,
): DirectorAction => ({
  type: "planner",
  reason: reason === "final_failure" ? "item_failed_final" : reason,
  itemId: item.id,
  initiativeId: item.initiativeId,
  handoff: { reason, error },
});

const failureActions = (item: KernelItem, error: string, now: number): DirectorAction[] => {
  if (item.attempts >= item.maxAttempts) return [handToDirector(item, "final_failure", error)];
  const actions: DirectorAction[] = [
    { type: "requeue", itemId: item.id, nextAttemptAt: iso(now + backoffMs(item.attempts)), error },
  ];
  if (item.attempts >= PLANNER_AFTER_FAILURES && item.plannerRequestedAt === null)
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
    case "startup":
      // A run in flight when the server stopped has an unknown outcome: check its evidence.
      return state.items
        .filter(
          (item) =>
            (item.state === "running" || item.state === "verifying") && item.question === null,
        )
        .map((item) => ({ type: "verify", itemId: item.id }));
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
        if (
          canDirectorTriage(state, item) &&
          !questionHardStop &&
          !isUnapprovedHardStop(state, item)
        )
          return [...charge, handToDirector(item, "director_triage", item.question)];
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
          failureActions(item, wake.detail ?? `The run ${wake.outcome}.`, now)),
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
        return [usageHold(item, wake.resetAt ?? null, wake.detail, now)];
      return failureActions(item, wake.detail, now);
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
          const started = ms(item.startedAt);
          const inTime = started === null || now - started < 2 * item.expectedMinutes * 60_000;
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
          return failureActions(item, wake.detail, now);
        }
        case "blocked":
          return [handToDirector(item, "evidence_blocked", wake.detail)];
        case "needs_owner":
          // Reduce confirm_done spam: internal non-hard-stop items with empty acceptance go to
          // the Director for completion review first; explicit owner_approval/screenshot items
          // and hard-stop items still go straight to Owner.
          if (
            item.acceptance.length === 0 &&
            canDirectorTriage(state, item) &&
            !isUnapprovedHardStop(state, item)
          )
            return [handToDirector(item, "director_review", wake.detail)];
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
          return item.plannerRequestedAt === null
            ? [
                {
                  type: "planner",
                  reason: "evidence_ambiguous",
                  initiativeId: item.initiativeId,
                  itemId: item.id,
                },
              ]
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
export const decide = (
  state: KernelState,
  wake: DirectorWake,
  now: number,
): ReadonlyArray<DirectorAction> => {
  const actions = wakeActions(state, wake, now);
  const after = actions.reduce((current, action) => applyAction(current, action, now), state);
  return [...actions, ...sweep(after, now)];
};

/** Watchdog, verification timeouts, planner triggers, holds and dispatch, over the whole board. */
const sweep = (state: KernelState, now: number): DirectorAction[] => {
  const actions: DirectorAction[] = [];
  let current = state;
  const push = (action: DirectorAction) => {
    actions.push(action);
    current = applyAction(current, action, now);
  };

  // Watchdog: a stalled or overtime run is stopped and counted as a failure of that item only.
  for (const item of current.items) {
    if (item.state !== "running") continue;
    const lease = ms(item.leaseExpiresAt);
    const started = ms(item.startedAt);
    const stalled = lease !== null && lease <= now;
    const overtime = started !== null && now - started >= 2 * item.expectedMinutes * 60_000;
    if (!stalled && !overtime) continue;
    // Quiet but mid-command: keep waiting. Twice the expected time still stops it.
    const busy = current.busyItems?.has(item.id) === true;
    if (busy && !overtime) {
      push({ type: "renew", itemId: item.id, leaseExpiresAt: iso(now + LEASE_MS) });
      continue;
    }
    const reason = stalled && !busy ? "stalled" : "overtime";
    push({ type: "interrupt", itemId: item.id, runId: item.runId, reason });
    // A worker asked for an owner decision. Keep its run tracked until interruption is
    // confirmed and charged; retrying here would discard the question on the next dispatch.
    if (item.question !== null && item.questionKind === "run_again") {
      push({ type: "renew", itemId: item.id, leaseExpiresAt: iso(now + LEASE_MS) });
      continue;
    }
    const error =
      reason === "stalled"
        ? "No activity for 15 minutes; stopped by the watchdog."
        : `Ran past twice its expected ${item.expectedMinutes} minutes; stopped by the watchdog.`;
    for (const action of failureActions(item, error, now)) push(action);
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

  const queued = current.items.filter((item) => item.state === "queued").toSorted(byDispatchOrder);
  for (const queuedItem of queued) {
    let item = queuedItem;
    if (item.handlingReason) {
      // A migrated question has not yet had its first planner turn.
      if (item.plannerRequestedAt === null)
        push(handToDirector(item, item.handlingReason, item.lastError));
      continue;
    }
    if (providerWait(item, now)) {
      if (current.providerHoldLifted?.has(item.id) !== true) continue;
      // The hold that parked it no longer stops where it would run: it goes now, with no
      // attempt spent, instead of waiting for a reset that is not its own.
      push({
        type: "requeue",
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
    // the owner's "run it anyway" (`ownerApprovedAt`) overrides failed dependencies and the item cap.
    const overridden = item.ownerApprovedAt !== null;
    const blockedBy = item.dependsOn.find(
      (id) =>
        !current.items.some((other) => other.id === id) && current.finished.get(id) !== "done",
    );
    if (blockedBy !== undefined && !overridden) {
      push(
        handToDirector(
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
        question: null,
        questionKind: null,
      }));
    case "renew":
      return touch(action.itemId, () => ({
        lastProgressAt: at,
        leaseExpiresAt: action.leaseExpiresAt,
      }));
    case "interrupt":
      return state;
    case "keep_waiting":
      // Same attempt: attempts and startedAt stay, so twice the expected time still ends it.
      return touch(action.itemId, () => ({
        state: "running",
        runId: null,
        lastProgressAt: at,
        leaseExpiresAt: action.leaseExpiresAt,
        holdReason: null,
      }));
    case "verify":
      return touch(action.itemId, () => ({
        state: "verifying",
        leaseExpiresAt: null,
        lastProgressAt: at,
        holdReason: null,
      }));
    case "complete":
      return touch(action.itemId, () => ({
        state: "done",
        lastError: null,
        leaseExpiresAt: null,
        question: null,
        questionKind: null,
      }));
    case "requeue":
      return touch(action.itemId, (item) => ({
        state: "queued",
        runId: null,
        leaseExpiresAt: null,
        startedAt: null,
        nextAttemptAt: action.nextAttemptAt,
        lastError: action.error,
        ...(action.providerLimit === true ? { attempts: Math.max(0, item.attempts - 1) } : {}),
        holdReason: action.providerLimit === true ? "provider_limit" : "backoff",
      }));
    case "escalate":
      return touch(action.itemId, (item) => ({
        ...askRecord(item, action.question, at),
        state: "needs_owner",
        leaseExpiresAt: null,
        holdReason: null,
        question: action.question,
        questionKind: action.kind,
        // A worker's choices belong to its own question, not to one the kernel asks instead.
        questionChoices: action.question === item.question ? item.questionChoices : undefined,
        sourceClearedAt: null,
        lastError: action.error ?? item.lastError,
      }));
    case "hold":
      return touch(action.itemId, () => ({ holdReason: action.reason }));
    case "board_hold":
      return { ...state, hold: action.reason };
    case "planner":
      if (action.itemId !== null)
        return touch(action.itemId, (item) => ({
          plannerRequestedAt: at,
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
                ...(action.handoff.reason === "director_triage" ||
                action.handoff.reason === "director_review"
                  ? { triageCount: (item.triageCount ?? 0) + 1 }
                  : {}),
                sourceClearedAt: null,
                leaseExpiresAt: null,
                nextAttemptAt: null,
                holdReason: null,
              }
            : {}),
        }));
      return {
        ...state,
        initiatives: state.initiatives.map((initiative) =>
          initiative.id === action.initiativeId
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
      return action.reason === "stalled"
        ? `Stopped ${name}: no activity for 15 minutes.`
        : `Stopped ${name}: it ran past twice its expected time.`;
    case "verify":
      return `Checking the evidence for ${name}.`;
    case "keep_waiting":
      return `${name} ended its turn while its own work was still pending, and its evidence does not pass yet: asked it to keep waiting in the foreground (note ${action.note} of ${MAX_WAIT_NOTES}). ${action.detail}`;
    case "complete":
      return `${name} is done: ${action.detail}`;
    case "requeue":
      return `${name} will run again at ${action.nextAttemptAt}: ${action.error}`;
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
