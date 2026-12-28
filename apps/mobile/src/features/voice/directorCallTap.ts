import type { DirectorCallTap } from "../agent-awareness/notificationPayload";

/** Later than this after the tap, nobody expects it to start a call any more. */
export const TAP_KEPT_MS = 30_000;

/** One tap at a time: the notification handler lives outside the call provider, which picks it up. */
let waiting: DirectorCallTap | null = null;
let tappedAtMs = 0;
const listeners = new Set<() => void>();

export function setDirectorCallTap(tap: DirectorCallTap | null): void {
  waiting = tap;
  tappedAtMs = Date.now();
  for (const listener of listeners) listener();
}

export const directorCallTap = () => waiting;

/** Uses the tap up. Null when it is too old: timers may stand still while the app is away. */
export function takeDirectorCallTap(): DirectorCallTap | null {
  const tap = Date.now() - tappedAtMs > TAP_KEPT_MS ? null : waiting;
  setDirectorCallTap(null);
  return tap;
}

export function subscribeDirectorCallTap(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
