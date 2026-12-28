/** Give navigation and the visible thread a turn without starving offline cache fills. */
export function scheduleThreadBackgroundWork(work: () => void): () => void {
  if (
    typeof globalThis.requestIdleCallback === "function" &&
    typeof globalThis.cancelIdleCallback === "function"
  ) {
    const handle = globalThis.requestIdleCallback(work, { timeout: 2_000 });
    return () => globalThis.cancelIdleCallback(handle);
  }
  const timer = setTimeout(work, 16);
  return () => clearTimeout(timer);
}
