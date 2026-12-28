import type { EnvironmentId } from "@t3tools/contracts";

/** How many recently opened conversations stay caught up while the app is open. */
export const WARM_THREAD_LIMIT = 20;

export interface WarmCandidate {
  readonly environmentId: EnvironmentId;
  readonly id: string;
  readonly updatedAt: string;
  readonly lastVisitedAt?: string | null | undefined;
  readonly archivedAt: string | null;
}

export const warmThreadKey = (thread: Pick<WarmCandidate, "environmentId" | "id">) =>
  `${thread.environmentId}\u0000${thread.id}`;

/**
 * The conversations worth catching up now: the most recently opened ones on connected
 * environments, skipping any whose last change was already caught up. Opening one of them then
 * shows current messages from the saved copy instead of syncing first.
 */
export function pickThreadsToWarm<T extends WarmCandidate>(input: {
  readonly threads: ReadonlyArray<T>;
  readonly connectedEnvironmentIds: ReadonlySet<string>;
  /** The `updatedAt` each conversation had when it was last caught up, by `warmThreadKey`. */
  readonly warmedAt: ReadonlyMap<string, string>;
  readonly limit?: number;
}): T[] {
  const limit = input.limit ?? WARM_THREAD_LIMIT;
  if (limit <= 0) return [];
  // Parse each timestamp once. Only rank the small set we can actually warm.
  const recent: { thread: T; visited: number }[] = [];
  for (const thread of input.threads) {
    if (
      thread.archivedAt !== null ||
      !thread.lastVisitedAt ||
      !input.connectedEnvironmentIds.has(thread.environmentId)
    )
      continue;
    const visited = Date.parse(thread.lastVisitedAt);
    if (!Number.isFinite(visited)) continue;
    let i = recent.length;
    while (i > 0 && recent[i - 1]!.visited < visited) i--;
    if (i >= limit) continue;
    recent.splice(i, 0, { thread, visited });
    if (recent.length > limit) recent.pop();
  }
  return recent
    .map(({ thread }) => thread)
    .filter((thread) => input.warmedAt.get(warmThreadKey(thread)) !== thread.updatedAt);
}
