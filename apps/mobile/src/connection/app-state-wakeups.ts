import type { Wakeups } from "@t3tools/client-runtime/connection";

export type MobileApplicationActiveWakeup = Extract<
  Wakeups.ConnectionWakeup,
  "application-active-probe" | "application-active-reconnect"
>;

/**
 * iOS and Android suspend backgrounded TCP sockets after ~30 seconds without
 * delivering a close event. Short switches probe the existing socket first so
 * healthy connections are kept; longer resumes replace the suspended socket
 * immediately instead of waiting for a probe timeout.
 */
export const MOBILE_RECONNECT_AFTER_BACKGROUND_MS = 45_000;

export function mobileApplicationActiveWakeup(
  backgroundedAtMs: number | null,
  nowMs: number,
): MobileApplicationActiveWakeup | null {
  if (backgroundedAtMs === null) {
    return null;
  }
  return Math.max(0, nowMs - backgroundedAtMs) >= MOBILE_RECONNECT_AFTER_BACKGROUND_MS
    ? "application-active-reconnect"
    : "application-active-probe";
}
