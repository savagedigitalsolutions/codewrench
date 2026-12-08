import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import type { RelayAgentAwarenessPhase } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";

/** Settled, or snoozed until later: the person put this thread away. */
export function threadIsPutAway(
  shell: Pick<OrchestrationV2ThreadShell, "settledOverride" | "snoozedUntil">,
  nowMs: number,
): boolean {
  return (
    shell.settledOverride === "settled" ||
    (shell.snoozedUntil != null && DateTime.toEpochMillis(shell.snoozedUntil) > nowMs)
  );
}

/**
 * Whether a put-away thread stays quiet on phones for this phase. Only a question or an
 * approval reaches the person through a snooze or a settle, the same rule the badge uses.
 */
export function quietWhilePutAway(
  shell: Pick<OrchestrationV2ThreadShell, "settledOverride" | "snoozedUntil">,
  phase: RelayAgentAwarenessPhase,
  nowMs: number,
): boolean {
  return (
    threadIsPutAway(shell, nowMs) &&
    phase !== "waiting_for_approval" &&
    phase !== "waiting_for_input"
  );
}
