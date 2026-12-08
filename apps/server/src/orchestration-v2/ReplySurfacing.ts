import type {
  MessageId,
  OrchestrationV2MessagePresentation,
  OrchestrationV2Run,
  RunId,
} from "@t3tools/contracts";

import { waitsOnPerson } from "./UnfinishedTurnNudge.ts";

/**
 * A reply to an internal wake-up inherits the wake-up's "activity" label while it streams, which
 * keeps it out of the conversation. Once the turn ends, its last reply is what the owner needs.
 *
 * Wake-ups arrive in bursts (about 185 replies a day, 2026-10-25 to 11-01), so a wake reply folds
 * into Activity when another one replaces it within this window. A wider fold hid real updates:
 * Lead Nurture's two #2902 replies are 39 minutes apart.
 */
export const REPLY_FOLD_WINDOW_MS = 15 * 60 * 1_000;

/** How many runs past a page are read to find the reply that folds its last one. */
export const REPLY_FOLD_LOOKAHEAD_RUNS = 16;

/** `waiting` counts: a run parked on helpers has finished its turn. */
const TURN_ENDED: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "waiting",
  "failed",
  "interrupted",
  "cancelled",
]);

// A failed or stopped turn can end mid-sentence, so it never replaces a whole reply.
const REPLACES_EARLIER_REPLY: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "waiting",
]);

export interface ReplyRun {
  readonly id: RunId;
  readonly status: OrchestrationV2Run["status"];
  /** The run's trigger is itself activity: a wake-up, not something the owner said. */
  readonly isWake: boolean;
  /** The run's last non-empty assistant message the agent wrote. */
  readonly reply: {
    readonly id: MessageId;
    readonly createdAtMs: number;
    readonly text: string;
  } | null;
}

const isFolded = (runs: ReadonlyArray<ReplyRun>, index: number): boolean => {
  const run = runs[index];
  if (run === undefined || run.reply === null || !run.isWake || waitsOnPerson(run.reply.text))
    return false;
  for (const later of runs.slice(index + 1)) {
    if (later.isWake && later.reply === null) continue;
    return (
      later.isWake &&
      later.reply !== null &&
      REPLACES_EARLIER_REPLY.has(later.status) &&
      later.reply.createdAtMs - run.reply.createdAtMs <= REPLY_FOLD_WINDOW_MS
    );
  }
  return false;
};

/** The label each ended run's last reply should carry. `runs` is in ordinal order. */
export function resolveReplyLabels(
  runs: ReadonlyArray<ReplyRun>,
): ReadonlyMap<string, OrchestrationV2MessagePresentation> {
  const labels = new Map<string, OrchestrationV2MessagePresentation>();
  runs.forEach((run, index) => {
    if (run.reply === null || !TURN_ENDED.has(run.status)) return;
    labels.set(run.reply.id, isFolded(runs, index) ? "activity" : "conversation");
  });
  return labels;
}

/**
 * What a run ending changes in stored labels. Only this run's reply is promoted, so old runs are
 * left to the read-time rule; earlier replies only move back when this reply replaced them.
 */
export function replyLabelChanges(input: {
  readonly runId: RunId;
  readonly labels: ReadonlyMap<string, OrchestrationV2MessagePresentation>;
  readonly messages: ReadonlyArray<{
    readonly id: MessageId;
    readonly runId: RunId | null;
    readonly presentation?: OrchestrationV2MessagePresentation | undefined;
  }>;
}): ReadonlyMap<string, OrchestrationV2MessagePresentation> {
  const changes = new Map<string, OrchestrationV2MessagePresentation>();
  for (const message of input.messages) {
    const label = input.labels.get(message.id);
    if (label === undefined || label === message.presentation) continue;
    if (message.runId === input.runId || label === "activity") changes.set(message.id, label);
  }
  return changes;
}
