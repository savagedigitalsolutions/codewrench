import type { EnvironmentId } from "@t3tools/contracts";

import { useEnvironments } from "~/state/environments";

/**
 * Whether a server builds the Agents tab's Tasks list and serves approvals, accounts and keys, and
 * run history. "unknown" until its config has loaded, so no request goes to a server that may not
 * know it, and no screen tells someone to update a server that is only still connecting.
 */
export type AgentTasksSupport = "supported" | "unsupported" | "unknown";

export function useAgentTasksSupport(environmentId: EnvironmentId | null): AgentTasksSupport {
  const { environments } = useEnvironments();
  const serverConfig = environments.find(
    (environment) => environment.environmentId === environmentId,
  )?.serverConfig;
  if (serverConfig == null) return "unknown";
  return serverConfig.environment.capabilities.agentTasks === true ? "supported" : "unsupported";
}
