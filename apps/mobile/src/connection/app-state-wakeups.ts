import type { Wakeups } from "@t3tools/client-runtime/connection";

export type MobileApplicationActiveWakeup = Extract<
  Wakeups.ConnectionWakeup,
  "application-active-probe"
>;

export function mobileApplicationActiveWakeup(
  backgroundedAtMs: number | null,
  _activeAtMs: number,
): MobileApplicationActiveWakeup | null {
  // Alerts and native file viewers can make iOS inactive without suspending the
  // app. Don't restart subscriptions for those activations. Time spent away
  // alone also cannot prove a socket died: probe it, and let the supervisor
  // reconnect immediately only when that check fails or times out.
  return backgroundedAtMs === null ? null : "application-active-probe";
}
