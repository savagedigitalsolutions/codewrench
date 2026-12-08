import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { shouldRetryThreadOutboxDelivery } from "./thread-outbox-model";

/**
 * Thread actions taken while the phone is offline (approvals, question
 * answers, Settle, Snooze). Kept apart from the message outbox, whose on-disk
 * format older bundles must keep reading. Every action keeps the command id
 * it was given when first queued, so a retry after a dropped reply cannot
 * apply twice.
 */
const THREAD_ACTION_OUTBOX_VERSION = 1;

/** An action this old is stale (the agent moved on); it is dropped unsent. */
export const THREAD_ACTION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const ActionBase = {
  environmentId: EnvironmentId,
  threadId: ThreadId,
  commandId: CommandId,
  createdAt: IsoDateTime,
  label: Schema.String,
};

const QueuedThreadActionSchema = Schema.Union([
  Schema.Struct({
    ...ActionBase,
    kind: Schema.Literal("approval"),
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  }),
  Schema.Struct({
    ...ActionBase,
    kind: Schema.Literal("answer"),
    requestId: RuntimeRequestId,
    answers: ProviderUserInputAnswers,
  }),
  Schema.Struct({ ...ActionBase, kind: Schema.Literal("settle") }),
  Schema.Struct({ ...ActionBase, kind: Schema.Literal("snooze"), snoozedUntil: IsoDateTime }),
]);

export type QueuedThreadAction = typeof QueuedThreadActionSchema.Type;
export type QueuedThreadActionKind = QueuedThreadAction["kind"];

const decodeQueuedThreadAction = Schema.decodeUnknownSync(QueuedThreadActionSchema);
const encodeQueuedThreadAction = Schema.encodeUnknownSync(QueuedThreadActionSchema);

export function encodeThreadActionOutbox(actions: ReadonlyArray<QueuedThreadAction>): string {
  return JSON.stringify({
    version: THREAD_ACTION_OUTBOX_VERSION,
    actions: actions.map((action) => encodeQueuedThreadAction(action)),
  });
}

/** Reads what it can; an unreadable entry is skipped rather than losing the rest. */
export function decodeThreadActionOutbox(text: string): QueuedThreadAction[] {
  const parsed: unknown = JSON.parse(text);
  const entries =
    typeof parsed === "object" && parsed !== null && "actions" in parsed
      ? (parsed as { readonly actions: unknown }).actions
      : null;
  if (!Array.isArray(entries)) return [];
  const actions: QueuedThreadAction[] = [];
  for (const entry of entries) {
    try {
      actions.push(decodeQueuedThreadAction(entry));
    } catch {
      // Skip an entry this bundle cannot read.
    }
  }
  return actions;
}

/**
 * Two actions with the same slot replace each other: a second answer to the
 * same request, or a second snooze of the same thread, is a change of mind.
 */
function actionSlot(action: QueuedThreadAction): string {
  const thread = `${action.environmentId}:${action.threadId}`;
  switch (action.kind) {
    case "approval":
    case "answer":
      return `request:${thread}:${action.requestId}`;
    case "settle":
    case "snooze":
      return `${action.kind}:${thread}`;
  }
}

/** Adds an action at the end, replacing any queued action for the same slot. */
export function addQueuedThreadAction(
  queue: ReadonlyArray<QueuedThreadAction>,
  action: QueuedThreadAction,
): QueuedThreadAction[] {
  return [...withoutQueuedThreadActionSlot(queue, action), action];
}

/** Drops a queued action an online send of the same slot has made moot. */
export function withoutQueuedThreadActionSlot(
  queue: ReadonlyArray<QueuedThreadAction>,
  action: QueuedThreadAction,
): QueuedThreadAction[] {
  const slot = actionSlot(action);
  return queue.filter((queued) => actionSlot(queued) !== slot);
}

export function removeQueuedThreadAction(
  queue: ReadonlyArray<QueuedThreadAction>,
  commandId: CommandId,
): QueuedThreadAction[] {
  return queue.filter((queued) => queued.commandId !== commandId);
}

/** Merges actions loaded from disk with ones queued before the load finished. */
export function mergeQueuedThreadActions(
  loaded: ReadonlyArray<QueuedThreadAction>,
  current: ReadonlyArray<QueuedThreadAction>,
): QueuedThreadAction[] {
  let merged = orderQueuedThreadActions(loaded);
  for (const action of current) {
    if (!merged.some((queued) => queued.commandId === action.commandId)) {
      merged = addQueuedThreadAction(merged, action);
    }
  }
  return merged;
}

export function isQueuedThreadActionExpired(action: QueuedThreadAction, now: number): boolean {
  const createdAt = Date.parse(action.createdAt);
  return !Number.isFinite(createdAt) || now - createdAt >= THREAD_ACTION_MAX_AGE_MS;
}

/** Oldest first; ties keep their queue order. */
export function orderQueuedThreadActions(
  actions: ReadonlyArray<QueuedThreadAction>,
): QueuedThreadAction[] {
  return actions
    .map((action, index) => ({ action, index, at: Date.parse(action.createdAt) }))
    .sort((left, right) => left.at - right.at || left.index - right.index)
    .map(({ action }) => action);
}

/**
 * A failure that means "the server could not be reached" keeps the action
 * queued; anything the server decided goes back to the caller unchanged.
 */
export function shouldQueueThreadActionFailure(error: unknown, interrupted: boolean): boolean {
  return interrupted || shouldRetryThreadOutboxDelivery(error);
}

export type ThreadActionSendOutcome =
  | { readonly status: "sent" }
  | { readonly status: "unreachable" }
  | { readonly status: "rejected"; readonly reason: string };

export interface ThreadActionDrainResult {
  /** Sent, rejected or expired: no longer queued. */
  readonly removed: ReadonlyArray<QueuedThreadAction>;
  readonly rejected: ReadonlyArray<{
    readonly action: QueuedThreadAction;
    readonly reason: string;
  }>;
  readonly expired: ReadonlyArray<QueuedThreadAction>;
  /** True when the server dropped away mid-drain; the rest waits for the next try. */
  readonly unreachable: boolean;
}

/**
 * Sends one environment's queued actions, oldest first, one at a time. Stops
 * at the first unreachable result so later actions never overtake an earlier
 * one. A snooze whose wake time has passed is dropped instead of sent.
 */
export async function drainQueuedThreadActions(input: {
  readonly actions: ReadonlyArray<QueuedThreadAction>;
  readonly environmentId: EnvironmentId;
  readonly now: () => number;
  readonly send: (action: QueuedThreadAction) => Promise<ThreadActionSendOutcome>;
}): Promise<ThreadActionDrainResult> {
  const removed: QueuedThreadAction[] = [];
  const rejected: { action: QueuedThreadAction; reason: string }[] = [];
  const expired: QueuedThreadAction[] = [];
  const pending = orderQueuedThreadActions(
    input.actions.filter((action) => action.environmentId === input.environmentId),
  );
  for (const action of pending) {
    const now = input.now();
    if (isQueuedThreadActionExpired(action, now)) {
      expired.push(action);
      removed.push(action);
      continue;
    }
    if (action.kind === "snooze" && !(Date.parse(action.snoozedUntil) > now)) {
      rejected.push({ action, reason: "The snooze time had already passed." });
      removed.push(action);
      continue;
    }
    const outcome = await input.send(action);
    if (outcome.status === "unreachable") {
      return { removed, rejected, expired, unreachable: true };
    }
    removed.push(action);
    if (outcome.status === "rejected") rejected.push({ action, reason: outcome.reason });
  }
  return { removed, rejected, expired, unreachable: false };
}

/** One short line for the notice shown after queued actions were dropped. */
export function describeDroppedThreadActions(input: {
  readonly rejected: ReadonlyArray<{
    readonly action: QueuedThreadAction;
    readonly reason: string;
  }>;
  readonly expired: ReadonlyArray<QueuedThreadAction>;
}): string | null {
  const count = input.rejected.length + input.expired.length;
  if (count === 0) return null;
  if (count > 1) {
    return `${count} actions you took offline were not sent. They were out of date or already handled.`;
  }
  const only = input.rejected[0];
  if (only) return `${only.action.label} was not sent. ${only.reason}`;
  return `${input.expired[0]!.label} was not sent. It waited more than a day to go out.`;
}

export function threadActionFailureReason(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null && "message" in error
        ? String((error as { readonly message: unknown }).message)
        : "";
  const trimmed = message.trim();
  return trimmed.length > 0 ? trimmed : "It may have been handled already.";
}
