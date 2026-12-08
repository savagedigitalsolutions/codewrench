/** A manual reminder is independent of run completion and survives background sync. */
export function threadIsUnread(thread: {
  readonly manualUnreadAt?: string | null | undefined;
  readonly lastVisitedAt?: string | null | undefined;
  readonly latestRun?: { readonly completedAt?: string | null | undefined } | null | undefined;
}): boolean {
  if (thread.manualUnreadAt) return true;
  if (!thread.latestRun?.completedAt || !thread.lastVisitedAt) return false;
  const completed = Date.parse(thread.latestRun.completedAt);
  const visited = Date.parse(thread.lastVisitedAt);
  return Number.isFinite(completed) && (!Number.isFinite(visited) || completed > visited);
}
