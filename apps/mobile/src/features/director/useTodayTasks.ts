import { useAtomValue } from "@effect/atom-react";
import type {
  AgentApproval,
  AgentTaskItem,
  EnvironmentId,
  WorkspaceAgent,
} from "@t3tools/contracts";
import { approvalKey, liveApprovalKey } from "./otherDecision.logic";
import { useMemo } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

const NO_APPROVALS: readonly AgentApproval[] = [];
const NO_TASKS: readonly AgentTaskItem[] = [];

/** The approvals stream supplies the original currency, key-use scope and sign-in context. */
export function useTodayTasks(
  environmentId: EnvironmentId,
  needsYou: readonly AgentTaskItem[] = NO_TASKS,
  companyAgents: ReadonlyMap<string, WorkspaceAgent> | null = null,
) {
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.agentTasks === true,
  );
  const query = useEnvironmentQuery(
    supported ? serverEnvironment.agentApprovalsLive({ environmentId, input: {} }) : null,
  );
  const approvals = query.data?.approvals ?? NO_APPROVALS;
  return useMemo(() => {
    const matches = (item: { agentId: string | null }) =>
      companyAgents === null || (item.agentId !== null && companyAgents.has(item.agentId));
    const inCompany = approvals.filter(matches);
    const covered = new Set(inCompany.map(liveApprovalKey));
    return {
      approvals: inCompany,
      tasks: needsYou.filter(
        (task) =>
          matches(task) &&
          !(task.access && covered.has(approvalKey(task.access.kind, task.access.requestId))),
      ),
      error: query.error ? "Could not load agent approvals." : null,
      refresh: query.refresh,
    };
  }, [approvals, needsYou, companyAgents, query.error, query.refresh]);
}
