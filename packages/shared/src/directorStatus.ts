import type { DirectorBoard, DirectorItem } from "@t3tools/contracts";

import { accountLabel } from "./accountMeters.ts";
import { calmText, decisionAge, isAccessQuestion } from "./calmInbox.ts";
import { holdLabel, plainAsk } from "./director2Board.ts";

/**
 * The Director's status view: what each agent is working on, what finished today and what is
 * stuck, with the reason in plain words. Pure functions over `DirectorBoard`, shared by the web
 * Agents tab and the phone app.
 *
 * The phone runs this on Hermes, which has no `Array#toSorted`: sort only fresh arrays.
 */

export interface WorkingEntry {
  readonly item: DirectorItem;
  readonly agentId: string | null;
  /** When the current run started. */
  readonly since: string;
  /** "12m", "3h", "4d", the same short age the Decide cards show. */
  readonly age: string;
  /** The live step, or "Checking the Result" while the proof is checked. Never tool output. */
  readonly step: string;
  /** The model it runs on and the account, "Fable 5.2 on Claude 1", when the board knows it. */
  readonly model: string | null;
  /** Running past twice its expected time, where the watchdog stops it. */
  readonly overdue: boolean;
}

export interface FinishedEntry {
  readonly item: DirectorItem;
  readonly agentId: string | null;
  readonly at: string;
  /** What proved it done, for example "Pull Request Merged". */
  readonly outcome: string;
  /** The pull request it was proved by, when one was. */
  readonly pullRequestUrl: string | null;
}

export type StuckKind =
  | "waiting_on_you"
  | "sign_in"
  | "usage_limit"
  | "failed"
  | "retrying"
  | "held";

export interface StuckEntry {
  readonly item: DirectorItem;
  /** The agent whose lane it is in; null before one is picked. */
  readonly agentId: string | null;
  /** Who asked for it, when no agent owns it yet. */
  readonly requestedBy: string | null;
  readonly kind: StuckKind;
  /** Short heading for the reason, Title Case. */
  readonly label: string;
  /** The reason in a sentence a non-engineer can read. */
  readonly reason: string;
  /** Since when it has been stuck this way. */
  readonly since: string;
  readonly age: string;
}

export interface DirectorStatus {
  readonly working: ReadonlyArray<WorkingEntry>;
  readonly finished: ReadonlyArray<FinishedEntry>;
  readonly stuck: ReadonlyArray<StuckEntry>;
}

const PULL_REQUEST = /^https?:\/\/[^\s]+\/pull\/\d+/;

const OUTCOME_LABEL: Readonly<Record<DirectorItem["acceptance"][number]["kind"], string>> = {
  pr_merged: "Pull Request Merged",
  command: "Check Passed",
  url: "Page Is Live",
  screenshot: "Screenshot Reviewed",
  file: "File Saved",
  owner_approval: "You Approved It",
  source_cleared: "Problem Gone",
};

/** Holds that leave work standing still until someone acts; the rest are an ordinary queue. */
const STUCK_HOLDS = new Set<NonNullable<DirectorItem["holdReason"]>>([
  "no_lane",
  "lane_paused",
  "lane_budget",
  "initiative_budget",
  "initiative_paused",
]);

const byTime = (a: string, b: string) => (Date.parse(a) || 0) - (Date.parse(b) || 0);

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

function modelOf(item: DirectorItem): string | null {
  if (item.ranOn)
    return `${item.ranOn.modelName} on ${accountLabel(item.ranOn.selection.instanceId, item.ranOn.accountName)}`;
  return item.model?.modelName ?? null;
}

function ageOf(at: string, nowMs: number): string {
  return decisionAge(at, nowMs) ?? "";
}

/** The first sentence of a long note, cut to fit one line of a card. */
export function firstLine(text: string | null | undefined, max = 160): string {
  const line = (text ?? "").trim().split(/\n/)[0]!.trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

function pullRequestOf(item: DirectorItem): string | null {
  const spec = item.acceptance.find(
    (entry) => entry.kind === "pr_merged" && PULL_REQUEST.test(entry.target.trim()),
  );
  return spec ? spec.target.trim() : null;
}

function outcomeOf(item: DirectorItem): string {
  const labels = [...new Set(item.acceptance.map((spec) => OUTCOME_LABEL[spec.kind]))];
  return labels.length > 0 ? labels.join(", ") : "Done";
}

/**
 * Why an open item is stuck, or null when it is working, finished or simply waiting its turn.
 * Raw error text stays on the item's card: these reasons are written for a non-engineer.
 *
 * Failed items are left out: the server only fails an item when the owner cancels a question,
 * and Decide's Stopped card already shows that.
 */
export function stuckReason(
  item: DirectorItem,
): Pick<StuckEntry, "kind" | "label" | "reason"> | null {
  if (item.state !== "queued" && item.state !== "needs_owner") return null;
  if (item.handlingReason === "final_failure")
    return {
      kind: "failed",
      label:
        item.attempts > 0
          ? `Failed ${item.attempts} ${plural(item.attempts, "Time", "Times")}`
          : "Failed",
      reason: "The Director is deciding what to do next.",
    };
  if (item.handlingReason === "dependency_failed")
    return {
      kind: "failed",
      label: "Earlier Work Failed",
      reason: "Work this depends on did not finish, so the Director is deciding what to do next.",
    };
  if (item.handlingReason === "evidence_blocked")
    return {
      kind: "held",
      label: "Proof Could Not Be Checked",
      reason: "The work finished, but the Director could not confirm it worked.",
    };
  if (item.handlingReason === "director_triage")
    return {
      kind: "held",
      label: "Director Reviewing Question",
      reason: "A worker asked a question; the Director is reviewing it first.",
    };
  if (item.handlingReason === "director_review")
    return {
      kind: "held",
      label: "Director Reviewing Work",
      reason: "The work finished; the Director is checking it before asking you.",
    };
  if (item.state === "needs_owner") {
    const reason = calmText(firstLine(plainAsk(item)), "It has a question for you.");
    const times = item.questionTimesAsked ?? 1;
    const asked = times > 1 ? ` (Asked ${times} Times)` : "";
    // The same test Decide uses for its Access and Sign-Ins group, so both lists agree.
    return isAccessQuestion(item)
      ? { kind: "sign_in", label: `Sign-In Needed${asked}`, reason }
      : { kind: "waiting_on_you", label: `Waiting on You${asked}`, reason };
  }
  if (item.holdReason === "provider_limit")
    return {
      kind: "usage_limit",
      label: "Usage Limit Reached",
      reason: "Its account used up its allowance. It starts again when the limit resets.",
    };
  if (item.holdReason === "hard_stop")
    return {
      kind: "waiting_on_you",
      label: "Waiting on You",
      reason: `${holdLabel("hard_stop")}.`,
    };
  if (item.holdReason !== null && STUCK_HOLDS.has(item.holdReason))
    return { kind: "held", label: "On Hold", reason: `${holdLabel(item.holdReason)}.` };
  if (item.questionsHold)
    return {
      kind: "held",
      label: "On Hold",
      reason: "Its department has too many questions waiting for you, so only urgent work starts.",
    };
  if (item.attempts > 0 && (item.holdReason === "backoff" || item.nextAttemptAt !== null)) {
    const tries = Math.min(item.attempts, item.maxAttempts);
    return {
      kind: "retrying",
      label: `Failed ${tries} of ${item.maxAttempts} ${plural(item.maxAttempts, "Try", "Tries")}`,
      reason: "It will try again shortly.",
    };
  }
  return null;
}

/**
 * The board as three lists: running or checking work, longest first; work finished since
 * `dayStartMs` (the viewer's local midnight), newest first; and open work that cannot move,
 * oldest first.
 */
export function directorStatus(
  board: Pick<DirectorBoard, "items">,
  nowMs: number,
  dayStartMs: number,
): DirectorStatus {
  const working = board.items
    .filter((item) => item.state === "running" || item.state === "verifying")
    .map((item): WorkingEntry => {
      const since = item.startedAt ?? item.updatedAt;
      const minutes = (nowMs - Date.parse(since)) / 60_000;
      return {
        item,
        agentId: item.laneAgentId,
        since,
        age: ageOf(since, nowMs),
        step:
          item.state === "verifying"
            ? "Checking the Result"
            : calmText(firstLine(item.liveRun?.step, 120), "Working"),
        model: calmText(modelOf(item), "") || null,
        overdue: Number.isFinite(minutes) && minutes > item.expectedMinutes * 2,
      };
    })
    .sort((a, b) => byTime(a.since, b.since));
  const finished = board.items
    .filter((item) => item.state === "done" && Date.parse(item.updatedAt) >= dayStartMs)
    .map((item): FinishedEntry => ({
      item,
      agentId: item.laneAgentId,
      at: item.updatedAt,
      outcome: outcomeOf(item),
      pullRequestUrl: pullRequestOf(item),
    }))
    .sort((a, b) => byTime(b.at, a.at));
  const stuck = board.items
    .flatMap((item): StuckEntry[] => {
      const why = stuckReason(item);
      if (!why) return [];
      const since =
        item.state === "needs_owner"
          ? (item.questionFirstAskedAt ?? item.updatedAt)
          : item.updatedAt;
      return [
        {
          item,
          agentId: item.laneAgentId,
          requestedBy: item.laneAgentId ? null : (item.requestedByAgentId ?? null),
          ...why,
          since,
          age: ageOf(since, nowMs),
        },
      ];
    })
    .sort((a, b) => byTime(a.since, b.since));
  return { working, finished, stuck };
}
