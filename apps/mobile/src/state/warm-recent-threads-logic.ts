import type { EnvironmentId } from "@t3tools/contracts";

/** How many recently opened conversations stay caught up while the app is open. */
export const WARM_THREAD_LIMIT = 20;
/** How many catch up at once, so warming never competes with the conversation on screen. */
export const WARM_THREAD_CONCURRENCY = 1;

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
  const visited = (thread: T) => {
    const ms = thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) : Number.NaN;
    return Number.isNaN(ms) ? null : ms;
  };
  return input.threads
    .filter(
      (thread) =>
        thread.archivedAt === null &&
        visited(thread) !== null &&
        input.connectedEnvironmentIds.has(thread.environmentId),
    )
    .sort((a, b) => (visited(b) ?? 0) - (visited(a) ?? 0))
    .slice(0, input.limit ?? WARM_THREAD_LIMIT)
    .filter((thread) => input.warmedAt.get(warmThreadKey(thread)) !== thread.updatedAt);
}
