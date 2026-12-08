import type { AgentTasksState } from "@t3tools/client-runtime/operations/agent-tasks";
import { AGENT_TASKS_COMPLETED_PAGE, type EnvironmentId } from "@t3tools/contracts";
import { useCallback, useState } from "react";

import type { EnvironmentTasks } from "./tasks.logic";

export interface EnvironmentTasksReport {
  readonly state: AgentTasksState | null;
  readonly error: string | null;
  /** The server predates the Tasks list. */
  readonly unsupported: boolean;
  readonly refresh: () => void;
  /** Agent names by id, for the line under each card. */
  readonly agentNames: ReadonlyMap<string, string>;
}

/** Every environment's latest report, keyed by environment, for screens that merge them. */
export function useEnvironmentTaskReports() {
  const [reports, setReports] = useState<Readonly<Record<string, EnvironmentTasksReport>>>({});
  const report = useCallback(
    (environmentId: EnvironmentId, next: EnvironmentTasksReport) =>
      setReports((current) => {
        const held = current[environmentId];
        return held &&
          held.state === next.state &&
          held.error === next.error &&
          held.unsupported === next.unsupported &&
          held.agentNames === next.agentNames &&
          held.refresh === next.refresh
          ? current
          : { ...current, [environmentId]: next };
      }),
    [],
  );
  return { reports, report };
}

export function environmentTasksOf(
  targets: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>,
  reports: Readonly<Record<string, EnvironmentTasksReport>>,
): ReadonlyArray<EnvironmentTasks> {
  return targets.map((target) => ({
    environmentId: target.environmentId,
    label: target.label,
    state: reports[target.environmentId]?.state ?? null,
    error: reports[target.environmentId]?.error ?? null,
    unsupported: reports[target.environmentId]?.unsupported ?? false,
  }));
}

export const FIRST_COMPLETED_PAGE = AGENT_TASKS_COMPLETED_PAGE;
