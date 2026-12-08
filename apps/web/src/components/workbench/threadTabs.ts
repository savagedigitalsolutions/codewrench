import { readRememberedThread, type RememberedThread } from "./tabMemory";

export type SessionTab = RememberedThread & { draftId?: string };

export const threadTabKey = (thread: RememberedThread) =>
  JSON.stringify([thread.environmentId, thread.threadId]);

export function readThreadTabs(value: unknown): SessionTab[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((entry) => {
    const thread = readRememberedThread(entry);
    if (!thread?.environmentId || seen.has(threadTabKey(thread))) return [];
    seen.add(threadTabKey(thread));
    const draftId = (entry as { draftId?: unknown }).draftId;
    return [{ ...thread, ...(typeof draftId === "string" && draftId ? { draftId } : {}) }];
  });
}

/** Navigation and split panes share one list of open session views. */
export function visitThreadTab(tabs: SessionTab[], thread: SessionTab): SessionTab[] {
  const key = threadTabKey(thread);
  if (tabs.some((tab) => threadTabKey(tab) === key))
    return tabs.map((tab) => (threadTabKey(tab) === key ? thread : tab));
  return [...tabs, thread];
}
