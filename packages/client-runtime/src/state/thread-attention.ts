import { isAutomationThread } from "@t3tools/shared/threadOrigin";

import { threadIsUnread } from "./thread-read.ts";

export const THREAD_FILTER_CHOICES = [
  { value: "all", title: "All" },
  { value: "needs-input", title: "Needs Input" },
  { value: "ready-review", title: "Ready To Review" },
  { value: "running", title: "Working" },
  { value: "failed", title: "Failed" },
  { value: "earlier", title: "Earlier" },
  { value: "unread", title: "Unread" },
  { value: "pinned", title: "Pinned" },
  { value: "snoozed", title: "Snoozed" },
  { value: "automation", title: "Automation" },
  { value: "done", title: "Settled" },
] as const;
export type ThreadAttentionFilter = (typeof THREAD_FILTER_CHOICES)[number]["value"];
export type ThreadAttentionBucket = "needs-input" | "ready-review" | "running" | "earlier";
export interface AttentionThread {
  readonly lineage?: { readonly relationshipToParent?: string | null } | undefined;
  readonly createdBy?: string | null | undefined;
  readonly creationSource?: string | null | undefined;
  /** The server shell, where the thread's stored origin and creation metadata live. */
  readonly source?:
    | {
        readonly origin?: string | undefined;
        readonly createdBy?: string | null | undefined;
        readonly creationSource?: string | null | undefined;
      }
    | undefined;
  readonly pendingBackgroundTasks?: readonly unknown[] | undefined;
  readonly hasQueuedMessages?: boolean | undefined;
  readonly id?: string | undefined;
  readonly environmentId?: string | undefined;
  readonly createdAt?: string | undefined;
  readonly latestUserMessageAt?: string | null | undefined;
  readonly unsettledAt?: string | null | undefined;
  readonly pinnedAt?: string | null | undefined;
  readonly archivedAt?: string | null | undefined;
  readonly deletedAt?: string | null | undefined;
  readonly settledOverride?: string | null | undefined;
  readonly settledAt?: string | null | undefined;
  readonly snoozedUntil?: string | null | undefined;
  readonly snoozedAt?: string | null | undefined;
  readonly lastVisitedAt?: string | null | undefined;
  readonly manualUnreadAt?: string | null | undefined;
  readonly hasPendingApprovals?: boolean | undefined;
  readonly hasPendingUserInput?: boolean | undefined;
  readonly hasActionableProposedPlan?: boolean | undefined;
  readonly interactionMode?: string | undefined;
  readonly latestRun?: {
    readonly status?: string | undefined;
    readonly requestedAt?: string | null | undefined;
    readonly completedAt?: string | null | undefined;
  } | null;
  readonly runtime?: {
    readonly status?: string | undefined;
    readonly updatedAt?: string | null;
  } | null;
}
const RUNNING_RUNTIME_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

const timestamp = (value?: string | null) => {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
};
/** Runtime/thread updatedAt also advance on refresh and bookkeeping, not just failures.
 * Shells expose run completion but no separate error-event timestamp. Older shells
 * fall back to durable run/message history without inventing a fresh failure time.
 */
export function threadReviewTimestamp(thread: AttentionThread): string | undefined {
  const completedAt = thread.latestRun?.completedAt;
  if (completedAt && Number.isFinite(Date.parse(completedAt))) return completedAt;
  const requestedAt = thread.latestRun?.requestedAt;
  if (requestedAt && Number.isFinite(Date.parse(requestedAt))) return requestedAt;
  const latestUserMessageAt = thread.latestUserMessageAt;
  if (latestUserMessageAt && Number.isFinite(Date.parse(latestUserMessageAt))) {
    return latestUserMessageAt;
  }
  const createdAt = thread.createdAt;
  if (createdAt && Number.isFinite(Date.parse(createdAt))) return createdAt;
  return undefined;
}
export function hasUnreviewedThreadError(thread: AttentionThread): boolean {
  if (thread.runtime?.status !== "failed") return false;
  return (
    !!thread.manualUnreadAt ||
    !thread.lastVisitedAt ||
    timestamp(threadReviewTimestamp(thread)) > timestamp(thread.lastVisitedAt)
  );
}
export function threadAttentionUnread(thread: AttentionThread): boolean {
  return (
    threadIsUnread(thread) ||
    hasUnreviewedThreadError(thread) ||
    (!thread.lastVisitedAt &&
      (!!thread.latestRun?.completedAt || !!thread.hasActionableProposedPlan))
  );
}
function threadHasRunningWork(thread: AttentionThread): boolean {
  return (
    Boolean(thread.hasQueuedMessages) ||
    (thread.pendingBackgroundTasks?.length ?? 0) > 0 ||
    (thread.runtime?.status !== undefined && RUNNING_RUNTIME_STATUSES.has(thread.runtime.status))
  );
}

export function threadAttentionBucket(thread: AttentionThread): ThreadAttentionBucket {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput || hasUnreviewedThreadError(thread))
    return "needs-input";
  if (threadHasRunningWork(thread)) return "running";
  if (threadAttentionUnread(thread)) return "ready-review";
  return "earlier";
}
/**
 * Settled-group membership, shared by web and mobile. A settled thread folds into the collapsed
 * Settled group unless it still needs the user (the needs-input bucket: an approval, a question
 * or an unreviewed failure, or a proposed plan waiting for an answer) or has a message queued.
 * Those stay in the active list so they cannot be hidden.
 *
 * A plan only waits for an answer while the thread is in plan mode. The server keeps every plan
 * that was never implemented "active", and plans proposed in an ordinary conversation never are,
 * so without the mode check a settled thread with one old plan stayed in the list for good.
 */
/**
 * Whether the server marks this thread settled: explicit `settledOverride === "settled"`, or an
 * auto-settled / v1-migrated `settledAt` timestamp that has not been overridden to `"active"`.
 * Matches server `includeShellInUnsettledSnapshot` / SQL unsettled filtering so web (`unsettledOnly: false`)
 * and mobile (`unsettledOnly: true`) classify identical sets of threads as settled.
 */
export function isThreadMarkedSettled(
  thread: Pick<AttentionThread, "settledOverride" | "settledAt">,
): boolean {
  return (
    thread.settledOverride === "settled" ||
    (thread.settledAt != null && thread.settledOverride !== "active")
  );
}

export function isThreadShelvedAsSettled(thread: AttentionThread): boolean {
  return (
    isThreadMarkedSettled(thread) &&
    threadAttentionBucket(thread) !== "needs-input" &&
    !(thread.interactionMode === "plan" && thread.hasActionableProposedPlan === true) &&
    thread.hasQueuedMessages !== true
  );
}

/**
 * Runtime-aware Settled-shelf membership shared by web and mobile thread lists (and matching
 * server `includeShellInUnsettledSnapshot`): threads settled while an active run is still executing
 * stay visible in the active list until the run finishes.
 */
export function isThreadActivelyShelvedAsSettled(thread: AttentionThread): boolean {
  if (!isThreadShelvedAsSettled(thread)) return false;
  const runtimeStatus = thread.runtime?.status;
  if (runtimeStatus !== undefined && RUNNING_RUNTIME_STATUSES.has(runtimeStatus)) {
    return false;
  }
  const latestRunStatus = thread.latestRun?.status;
  if (latestRunStatus !== undefined && RUNNING_RUNTIME_STATUSES.has(latestRunStatus)) {
    return false;
  }
  return true;
}
export function normalizeThreadAttentionFilter(value: unknown): ThreadAttentionFilter {
  if (value === "needs-me" || value === "needs-attention" || value === "awaiting-answer")
    return "needs-input";
  if (value === "awaiting-review") return "ready-review";
  return THREAD_FILTER_CHOICES.some((choice) => choice.value === value)
    ? (value as ThreadAttentionFilter)
    : "all";
}
function threadAttentionUrgent(thread: AttentionThread): boolean {
  return (
    thread.hasPendingApprovals === true ||
    thread.hasPendingUserInput === true ||
    hasUnreviewedThreadError(thread)
  );
}

function attentionThreadIsAutomation(thread: AttentionThread): boolean {
  return (
    thread.id !== undefined &&
    isAutomationThread({
      id: thread.id,
      origin: thread.source?.origin,
      createdBy: thread.source?.createdBy ?? thread.createdBy,
      creationSource: thread.source?.creationSource ?? thread.creationSource,
      lineage: thread.lineage,
    })
  );
}

/**
 * Whether "Hide automation" keeps this thread out of a list: scheduled, Director, and top-level
 * agent-spawned threads stay out until one asks for an answer or an approval, or fails.
 */
export function hiddenAsAutomation(thread: AttentionThread): boolean {
  return attentionThreadIsAutomation(thread) && !threadAttentionUrgent(thread);
}

function isThreadSnoozedForAttention(thread: AttentionThread, now: number): boolean {
  if (thread.pinnedAt != null) return false;
  if (timestamp(thread.snoozedUntil) <= now) return false;
  if (thread.hasPendingApprovals === true || thread.hasPendingUserInput === true) return false;
  const snoozedAtMs = timestamp(thread.snoozedAt);
  if (snoozedAtMs > 0) {
    if (
      thread.runtime?.status === "failed" &&
      timestamp(threadReviewTimestamp(thread)) > snoozedAtMs
    ) {
      return false;
    }
    if (
      thread.latestRun?.status === "completed" &&
      timestamp(thread.latestRun.completedAt) > snoozedAtMs
    ) {
      return false;
    }
    return true;
  }
  return !hasUnreviewedThreadError(thread);
}

export function matchesThreadAttentionFilter(
  thread: AttentionThread,
  filter: ThreadAttentionFilter,
  now: number,
): boolean {
  if (thread.archivedAt || thread.deletedAt) return false;
  const snoozed = isThreadSnoozedForAttention(thread, now);
  if (filter === "snoozed") return snoozed;
  if (snoozed) return false;
  if (filter === "all") return true;
  if (filter === "automation") return attentionThreadIsAutomation(thread);
  if (filter === "unread") return threadAttentionUnread(thread);
  if (filter === "pinned") return thread.pinnedAt != null;
  const settled = isThreadMarkedSettled(thread);
  if (filter === "done") return settled;
  // The latest run stopped with an error and nobody has put the thread away.
  if (filter === "failed") return thread.runtime?.status === "failed" && !settled;
  // Settled sessions can retain their last runtime state after being closed.
  if (filter === "running" && settled) return false;
  return threadAttentionBucket(thread) === filter;
}
/**
 * How many threads each filter choice would show; drawn beside the filter names.
 * When `hideAutomation` is on, hidden automation threads still count under `automation`
 * so the chip reflects tucked-away runs, but are omitted from every other chip count.
 */
export function countThreadsByAttentionFilter(
  threads: readonly AttentionThread[],
  now: number,
  hideAutomation = false,
): Record<ThreadAttentionFilter, number> {
  const counts: Record<ThreadAttentionFilter, number> = {
    all: 0,
    "needs-input": 0,
    "ready-review": 0,
    running: 0,
    failed: 0,
    earlier: 0,
    unread: 0,
    pinned: 0,
    snoozed: 0,
    automation: 0,
    done: 0,
  };
  for (const thread of threads) {
    if (thread.archivedAt || thread.deletedAt) continue;
    const unreviewedError = hasUnreviewedThreadError(thread);
    const urgent =
      thread.hasPendingApprovals === true || thread.hasPendingUserInput === true || unreviewedError;
    const isAutomation = attentionThreadIsAutomation(thread);
    const hideFromNonAutomation = hideAutomation && isAutomation && !urgent;
    if (isThreadSnoozedForAttention(thread, now)) {
      if (!hideFromNonAutomation) counts.snoozed += 1;
      continue;
    }
    if (isAutomation) counts.automation += 1;
    if (hideFromNonAutomation) continue;
    counts.all += 1;
    if (thread.pinnedAt != null) counts.pinned += 1;
    const settled = isThreadMarkedSettled(thread);
    if (settled) counts.done += 1;
    if (thread.runtime?.status === "failed" && !settled) counts.failed += 1;
    const unread =
      unreviewedError ||
      threadIsUnread(thread) ||
      (!thread.lastVisitedAt &&
        (Boolean(thread.latestRun?.completedAt) || Boolean(thread.hasActionableProposedPlan)));
    if (unread) counts.unread += 1;
    if (urgent) {
      counts["needs-input"] += 1;
    } else if (threadHasRunningWork(thread)) {
      if (!settled) counts.running += 1;
    } else if (unread) {
      counts["ready-review"] += 1;
    } else {
      counts.earlier += 1;
    }
  }
  return counts;
}
/**
 * How many of the user's own threads have a question or approval open. Threads an agent or the
 * system started are left out; those reach the user through the agent's own lists.
 */
export function countOwnThreadsWaiting(
  threads: readonly (AttentionThread & { readonly createdBy?: string | undefined })[],
): number {
  let count = 0;
  for (const thread of threads) {
    if (
      thread.createdBy === "user" &&
      !thread.archivedAt &&
      !thread.deletedAt &&
      (thread.hasPendingApprovals === true || thread.hasPendingUserInput === true)
    ) {
      count += 1;
    }
  }
  return count;
}
const priorities: Record<ThreadAttentionBucket, number> = {
  "needs-input": 0,
  "ready-review": 1,
  running: 2,
  earlier: 3,
};
/**
 * When the thread last moved: the latest of its last message, run start, run finish and creation.
 * General updatedAt is left out for the same reason as in `sortThreadsByAttention`.
 */
export function threadLastUpdateTime(thread: AttentionThread): number {
  return Math.max(
    timestamp(thread.latestUserMessageAt),
    timestamp(thread.latestRun?.requestedAt),
    timestamp(thread.latestRun?.completedAt),
    timestamp(thread.createdAt),
  );
}

/** "Last Updated": newest activity first, whatever the thread's status. */
export function sortThreadsByLastUpdate<T extends AttentionThread>(threads: readonly T[]): T[] {
  const times = new Map(threads.map((thread) => [thread, threadLastUpdateTime(thread)]));
  return [...threads].sort(
    (a, b) =>
      times.get(b)! - times.get(a)! ||
      (a.environmentId ?? "").localeCompare(b.environmentId ?? "") ||
      (a.id ?? "").localeCompare(b.id ?? ""),
  );
}

export function sortThreadsByAttention<T extends AttentionThread>(threads: readonly T[]): T[] {
  // Deliberately exclude general updatedAt: streaming tokens must not reshuffle the list.
  const key = (thread: T) => {
    const bucket = threadAttentionBucket(thread);
    const returned = timestamp(thread.latestRun?.completedAt);
    const started = timestamp(thread.latestRun?.requestedAt);
    const failed = thread.runtime?.status === "failed";
    return {
      priority: priorities[bucket],
      time: failed
        ? timestamp(threadReviewTimestamp(thread))
        : Math.max(
            started,
            returned,
            timestamp(thread.manualUnreadAt),
            timestamp(thread.unsettledAt),
            timestamp(thread.createdAt),
          ),
    };
  };
  const keys = new Map(threads.map((thread) => [thread, key(thread)]));
  return [...threads].sort(
    (a, b) =>
      keys.get(a)!.priority - keys.get(b)!.priority ||
      keys.get(b)!.time - keys.get(a)!.time ||
      (a.environmentId ?? "").localeCompare(b.environmentId ?? "") ||
      (a.id ?? "").localeCompare(b.id ?? ""),
  );
}
