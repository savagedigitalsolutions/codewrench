import { useSyncExternalStore, type ReactNode } from "react";

/**
 * Rows another surface places into a thread's chat timeline, ordered with its messages by time.
 * The Agents tab uses it to show updates from other agents, and the cards that need the owner,
 * inside Main's conversation. Rows are data; the surface that adds them also draws them.
 */
export interface TimelineInsertedRow {
  readonly id: string;
  /** ISO time the row sits at among the messages. */
  readonly createdAt: string;
  /** Changes whenever what the row draws changes, so the list knows to redraw it. */
  readonly version: string;
  /** Adjacent rows with the same key read as one group (a task chip over several updates). */
  readonly groupKey?: string;
}

export interface TimelineInsertions {
  readonly rows: ReadonlyArray<TimelineInsertedRow>;
  readonly render: (row: TimelineInsertedRow, continuesGroup: boolean) => ReactNode;
}

const byThread = new Map<string, TimelineInsertions>();
const listeners = new Set<() => void>();

/** Sets (or with null clears) what is placed into one thread's timeline. */
export function setTimelineInsertions(threadKey: string, insertions: TimelineInsertions | null) {
  if (insertions === null ? !byThread.has(threadKey) : byThread.get(threadKey) === insertions)
    return;
  if (insertions === null) byThread.delete(threadKey);
  else byThread.set(threadKey, insertions);
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useTimelineInsertions(threadKey: string | null): TimelineInsertions | null {
  return useSyncExternalStore(
    subscribe,
    () => (threadKey === null ? null : (byThread.get(threadKey) ?? null)),
    () => null,
  );
}
