import { resolveMessagePresentation, type MessagePresentationContext } from "../userMessage.ts";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

const WORKSPACE_PREPARATION_INPUT = "Preparing workspace";

/** Workspace setup is client bookkeeping; preparation failures have their own error item. */
export function turnItemIsWorkspacePreparation(item: OrchestrationV2TurnItem): boolean {
  return item.type === "command_execution" && item.input === WORKSPACE_PREPARATION_INPUT;
}

/** Background completion and internal lifecycle records are inspectable in Activity. */
export function turnItemIsRoutineCoordination(
  item: OrchestrationV2TurnItem,
  context: MessagePresentationContext = {},
): boolean {
  if (
    item.type === "approval_request" ||
    item.type === "user_input_request" ||
    item.type === "error" ||
    item.status === "failed"
  )
    return false;
  if (item.type === "notification") {
    if (item.outcome === "failed") return false;
    return [
      "delegated_task",
      "subagent",
      "command",
      "background_command",
      "background_task",
      "monitor",
    ].includes(item.source.kind);
  }
  if (item.type === "subagent" || item.type === "run_interrupt_request") return true;
  return (
    resolveMessagePresentation({ role: "assistant", runId: item.runId }, context) === "activity"
  );
}
