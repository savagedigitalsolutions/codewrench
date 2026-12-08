import {
  THREAD_FILTER_CHOICES,
  matchesThreadAttentionFilter,
  normalizeThreadAttentionFilter,
  type AttentionThread,
  type ThreadAttentionFilter,
} from "@t3tools/client-runtime/state/thread-attention";
export const SESSION_FILTER_CHOICES = THREAD_FILTER_CHOICES;
export type SessionFilter =
  | ThreadAttentionFilter
  | "needs-attention"
  | "awaiting-review"
  | "awaiting-answer";
export function isSessionFilter(value: unknown): value is SessionFilter {
  return (
    SESSION_FILTER_CHOICES.some((choice) => choice.value === value) ||
    ["needs-attention", "awaiting-review", "awaiting-answer"].includes(String(value))
  );
}
export function matchesSessionFilter(thread: AttentionThread, filter: SessionFilter): boolean {
  if (filter === "all") return true;
  // Keep legacy internal actionable checks independent from read state.
  if (filter === "needs-attention")
    return !!(
      thread.hasPendingApprovals ||
      thread.hasPendingUserInput ||
      thread.hasActionableProposedPlan
    );
  return matchesThreadAttentionFilter(thread, normalizeThreadAttentionFilter(filter), Date.now());
}
export function sessionFilterEmptyTitle(filter: SessionFilter): string {
  return filter === "all" ? "No threads yet" : "No threads match these filters";
}

/** A filter's menu title with how many sessions it holds, e.g. "Needs Input (3)". */
export function sessionFilterChoiceTitle(
  choice: { readonly value: SessionFilter; readonly title: string },
  counts: Readonly<Partial<Record<SessionFilter, number>>> | undefined,
): string {
  const count = counts?.[choice.value];
  return count === undefined ? choice.title : `${choice.title} (${count})`;
}
