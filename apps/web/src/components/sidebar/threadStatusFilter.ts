import {
  countThreadsByAttentionFilter,
  hasUnreviewedThreadError,
  hiddenAsAutomation,
  threadAttentionUnread,
  matchesThreadAttentionFilter,
  normalizeThreadAttentionFilter,
  sortThreadsByAttention,
  sortThreadsByLastUpdate,
  type AttentionThread,
} from "@t3tools/client-runtime/state/thread-attention";
import type { SidebarThreadStatusFilter } from "./threadStatusFilterTypes";
export * from "./threadStatusFilterTypes";
export { hasUnreviewedThreadError };
function sidebarThreadNeedsAttention(thread: AttentionThread): boolean {
  return (
    thread.hasPendingApprovals === true ||
    thread.hasPendingUserInput === true ||
    threadAttentionUnread(thread)
  );
}
export function partitionSidebarReviewThreads<T extends AttentionThread>(threads: readonly T[]) {
  const attention: T[] = [];
  const read: T[] = [];
  for (const thread of threads) {
    if (sidebarThreadNeedsAttention(thread)) attention.push(thread);
    else read.push(thread);
  }
  return {
    pinned: [] as T[],
    attention,
    read,
  };
}
export type SidebarThreadFilterCounts = Record<SidebarThreadStatusFilter, number>;
export function countSidebarThreadsByFilter(
  threads: readonly AttentionThread[],
  hideAutomation = false,
): SidebarThreadFilterCounts {
  let needsMe = 0;
  for (const thread of threads) {
    if ((!hideAutomation || !hiddenAsAutomation(thread)) && sidebarThreadNeedsAttention(thread)) {
      needsMe += 1;
    }
  }
  return {
    ...countThreadsByAttentionFilter(threads, Date.now(), hideAutomation),
    "needs-me": needsMe,
  };
}
/**
 * Pinned matches lead every view in the order they arrive (the sidebar passes its arranged
 * pin order), as they did before the list went flat; everything else sorts by attention, or in
 * "My order" (`order: "manual"`) keeps the order it arrives in, which is the user's own, or in
 * "Last Updated" (`order: "recent"`) puts the most recent activity first.
 * `hideAutomation` leaves out scheduled and Director threads that need nothing, except under the
 * Automation chip.
 */
export function filterSidebarThreadsByStatus<T extends AttentionThread>(
  threads: readonly T[],
  filter: SidebarThreadStatusFilter,
  order: "attention" | "manual" | "recent" = "attention",
  hideAutomation = false,
): T[] {
  const now = Date.now();
  const normalizedFilter = normalizeThreadAttentionFilter(filter);
  const shouldHideAutomation = hideAutomation && filter !== "automation";
  const pinned: T[] = [];
  const rest: T[] = [];
  for (const thread of threads) {
    if (shouldHideAutomation && hiddenAsAutomation(thread)) continue;
    if (!matchesThreadAttentionFilter(thread, normalizedFilter, now)) {
      continue;
    }
    (thread.pinnedAt != null ? pinned : rest).push(thread);
  }
  const sorted =
    order === "manual"
      ? rest
      : order === "recent"
        ? sortThreadsByLastUpdate(rest)
        : sortThreadsByAttention(rest);
  return [...pinned, ...sorted];
}
/**
 * The All view keeps the attention list for live work and folds settled history into a
 * collapsed group at the bottom. `settledKeys` is the sidebar's settled-shelf membership
 * (pinned beats snoozed beats settled, and a thread settled mid-run stays in view until the
 * run ends), so the group holds exactly what the Settled shelf held before the list went flat.
 * Search and every other chip, Settled included, keep their matches inline.
 */
export function splitSidebarSettledGroup<T>(input: {
  readonly threads: readonly T[];
  readonly filter: SidebarThreadStatusFilter;
  readonly isSearching: boolean;
  readonly settledKeys: ReadonlySet<string>;
  readonly keyOf: (thread: T) => string;
}): { readonly list: readonly T[]; readonly groupsSettled: boolean } {
  if (input.filter !== "all" || input.isSearching) {
    return { list: input.threads, groupsSettled: false };
  }
  if (input.settledKeys.size === 0) return { list: input.threads, groupsSettled: true };
  return {
    list: input.threads.filter((thread) => !input.settledKeys.has(input.keyOf(thread))),
    groupsSettled: true,
  };
}
