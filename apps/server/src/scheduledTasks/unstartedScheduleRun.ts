/** A release interrupt is resumable. A person's stop, provider output, or tool work needs review. */
export function isUnstartedScheduleStop(
  status: string,
  items: ReadonlyArray<{ type: string; id: string; forServerRestart: boolean }>,
): boolean {
  if (status !== "cancelled" && status !== "interrupted") return false;
  let releaseInterrupt = false;
  for (const item of items) {
    switch (item.type) {
      case "user_message":
      case "notification":
      case "handoff":
      case "run_interrupt_result":
        break;
      case "run_interrupt_request":
        if (!item.forServerRestart) return false;
        releaseInterrupt = true;
        break;
      case "command_execution":
        // Same server-generated item IDs excluded from ScheduledTaskRuns.hasToolActivity.
        if (!/^turn-item:provider:.*:native-item:workspace-preparation/i.test(item.id))
          return false;
        break;
      default:
        return false;
    }
  }
  return status === "cancelled" || releaseInterrupt;
}
