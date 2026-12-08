import type { EnvironmentId } from "@t3tools/contracts";

import { useWorkbenchPreferences } from "../workbench/workbenchPreferences";
import { useWorkbenchStore } from "../workbench/workbenchStore";

/**
 * Agents > Computers on the machine that runs this computer, with its screen open. The caller may
 * be a thread on another environment than the one the Agents tab last showed.
 */
export function openComputerLiveView(environmentId: EnvironmentId, computerAgentId: string): void {
  useWorkbenchPreferences.getState().selectAgentEnvironment(environmentId);
  useWorkbenchStore.getState().openComputer(computerAgentId);
}
