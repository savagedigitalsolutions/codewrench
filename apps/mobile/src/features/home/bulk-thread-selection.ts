import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  isThreadMarkedSettled,
  threadAttentionUnread,
} from "@t3tools/client-runtime/state/thread-attention";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import type { BulkThreadAction, BulkThreadResult } from "@t3tools/shared/bulkThreadActions";

import { resolveThreadListV2Status } from "../threads/threadListV2";
import { threadCanArchive } from "./threadArchive";

/** What the thread's server can do, read from its capabilities. */
export interface BulkThreadCapabilities {
  readonly settlement: boolean;
  readonly snooze: boolean;
  readonly readTracking: boolean;
}

/** The actions Home's selection bar offers, in bar order. */
export const HOME_BULK_ACTIONS = ["read", "settle", "snooze", "archive", "stop"] as const;
export type HomeBulkAction = (typeof HOME_BULK_ACTIONS)[number] & BulkThreadAction;

/** True while the thread has a run that Stop would interrupt. */
export function threadHasStoppableRun(thread: EnvironmentThreadShell): boolean {
  const status = resolveThreadListV2Status(thread);
  return status === "working" || status === "waiting";
}

/**
 * Decides, before anything is sent, whether one selected thread is already in the action's
 * state ("skipped"), cannot take it here (`{ error }`), or should run (null). Settling and
 * snoozing never answer the agent's question for the user, and archiving never detaches a
 * running provider, the same rules as the single-row actions.
 */
export function bulkThreadPrecheck(
  action: HomeBulkAction,
  thread: EnvironmentThreadShell,
  capabilities: BulkThreadCapabilities,
  now: string,
): BulkThreadResult | null {
  const waitingOnYou = thread.hasPendingApprovals || thread.hasPendingUserInput;
  switch (action) {
    case "read":
      if (!capabilities.readTracking) return { error: "Its server can't track read state." };
      return threadAttentionUnread(thread) ? null : "skipped";
    case "settle":
      if (isThreadMarkedSettled(thread)) return "skipped";
      if (!capabilities.settlement) return { error: "Its server can't settle threads." };
      if (waitingOnYou) return { error: "The agent is waiting for an answer there." };
      return null;
    case "snooze":
      if (!capabilities.snooze) return { error: "Its server can't snooze threads." };
      if (waitingOnYou) return { error: "The agent is waiting for an answer there." };
      if (!canSnooze(thread, { now })) return { error: "It is still starting a run." };
      return null;
    case "archive":
      if (thread.archivedAt !== null) return "skipped";
      if (!threadCanArchive(thread.runtime)) return { error: "It is working. Stop it first." };
      return null;
    case "stop":
      return threadHasStoppableRun(thread) ? null : "skipped";
  }
}

/** How many of the selected threads an action would change; the bar shows it on each button. */
export function countBulkThreadTargets(
  action: HomeBulkAction,
  threads: ReadonlyArray<EnvironmentThreadShell>,
  capabilitiesOf: (thread: EnvironmentThreadShell) => BulkThreadCapabilities,
  now: string,
): number {
  return threads.filter(
    (thread) => bulkThreadPrecheck(action, thread, capabilitiesOf(thread), now) === null,
  ).length;
}
