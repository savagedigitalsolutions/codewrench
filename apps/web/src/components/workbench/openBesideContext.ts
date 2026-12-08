import { createContext, useContext } from "react";
import type { RememberedThread } from "./tabMemory";
import { threadPaneKey } from "./workbenchStore";

export type OpenBesideChoice = RememberedThread & { title: string };

/** Lets a chat header offer "Open beside" without knowing how the workspace lays out panes. */
export type OpenBesideValue = {
  choices: OpenBesideChoice[];
  open: (thread: RememberedThread) => void;
};

export const OpenBesideContext = createContext<OpenBesideValue | null>(null);

export const useOpenBeside = () => useContext(OpenBesideContext);

/** A menu, not a search: the most recently active sessions; the sidebar drags in the rest. */
export const OPEN_BESIDE_CHOICE_LIMIT = 15;

/** Recent sessions that are neither the primary session nor already in a pane. */
export function openBesideChoices(
  sessions: ReadonlyArray<{ environmentId: string; id: string; title: string; updatedAt?: string }>,
  current: RememberedThread | null,
  panes: readonly RememberedThread[],
): OpenBesideChoice[] {
  if (!current) return [];
  const taken = new Set([threadPaneKey(current), ...panes.map(threadPaneKey)]);
  const updated = (value: string | undefined) => (value ? Date.parse(value) || 0 : 0);
  return sessions
    .filter((s) => !taken.has(threadPaneKey({ environmentId: s.environmentId, threadId: s.id })))
    .toSorted((left, right) => updated(right.updatedAt) - updated(left.updatedAt))
    .slice(0, OPEN_BESIDE_CHOICE_LIMIT)
    .map((s) => ({ environmentId: s.environmentId, threadId: s.id, title: s.title }));
}
