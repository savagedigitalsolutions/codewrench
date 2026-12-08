/**
 * The phone's own count of threads that need the person, set while the app is open. The server's
 * alerts carry the length of Needs you instead (`AgentTasks.needsYouCount`); the phone moves to
 * that list's length so both show one number.
 */
export interface ThreadBadgeInput {
  readonly archived: boolean;
  /** A provider-run subagent; its parent thread speaks for it. */
  readonly subagent: boolean;
  /** Settled or snoozed: the person put it away. */
  readonly putAway: boolean;
  /** An approval or a question is waiting. */
  readonly waitingOnYou: boolean;
  readonly failed: boolean;
  readonly completedAtMs: number | null;
  readonly lastVisitedAtMs: number | null;
}

/**
 * Whether a thread counts. A finished run counts until the thread is opened after it, matching
 * the phone's "Done" label: a thread never opened has no visit to compare with and is not counted.
 */
export function threadNeedsYou(thread: ThreadBadgeInput): boolean {
  if (thread.archived || thread.subagent) return false;
  if (thread.waitingOnYou) return true;
  if (thread.putAway) return false;
  if (thread.failed) return true;
  return (
    thread.completedAtMs !== null &&
    thread.lastVisitedAtMs !== null &&
    thread.completedAtMs > thread.lastVisitedAtMs
  );
}

export function countThreadsNeedingYou(threads: ReadonlyArray<ThreadBadgeInput>): number {
  let count = 0;
  for (const thread of threads) if (threadNeedsYou(thread)) count += 1;
  return count;
}
