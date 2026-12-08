import { TASKS_NEED_SERVER_UPDATE } from "@t3tools/client-runtime/errors";
import type { AgentTasksState } from "@t3tools/client-runtime/operations/agent-tasks";
import { useAtomValue } from "@effect/atom-react";
import type { AgentTasksLiveInput, EnvironmentId } from "@t3tools/contracts";
import { useEffect, useMemo, useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import type { EnvironmentTasksReport } from "./useEnvironmentTasks";

const NO_NAMES: ReadonlyMap<string, string> = new Map();

/**
 * Subscribes to one environment's Tasks stream and reports it upward. Renders nothing; a screen
 * mounts one per environment, since hooks cannot be called in a loop.
 */
export function EnvironmentTasksSource(props: {
  readonly environmentId: EnvironmentId;
  readonly completedLimit: number;
  /** Only these sections; an older server ignores it and sends all of them. */
  readonly sections?: AgentTasksLiveInput["sections"];
  /** Names are only needed where cards are shown, not for a count. */
  readonly withAgentNames: boolean;
  readonly onChange: (environmentId: EnvironmentId, report: EnvironmentTasksReport) => void;
}) {
  const { environmentId, onChange } = props;
  // An older server has no Tasks list; it is never asked, and Tasks says to update it.
  const support = useAtomValue(serverEnvironment.configValueAtom(environmentId), (config) =>
    config == null
      ? "unknown"
      : config.environment.capabilities.agentTasks === true
        ? "supported"
        : "unsupported",
  );
  const unsupported = support === "unsupported";
  const query = useEnvironmentQuery(
    support === "supported"
      ? serverEnvironment.agentTasksLive({
          environmentId,
          input: {
            completedLimit: props.completedLimit,
            ...(props.sections ? { sections: props.sections } : {}),
          },
        })
      : null,
  );
  const agents = useEnvironmentQuery(
    props.withAgentNames ? serverEnvironment.agentList({ environmentId, input: {} }) : null,
  );
  // A wider page of Completed is a new subscription; the list on screen stays until it arrives.
  const [held, setHeld] = useState<AgentTasksState | null>(null);
  if (query.data !== null && query.data !== held) setHeld(query.data);
  const state = query.data ?? held;
  const agentList = agents.data;
  const agentNames = useMemo(
    () =>
      agentList
        ? new Map(agentList.map((agent) => [agent.profile.id, agent.profile.name]))
        : NO_NAMES,
    [agentList],
  );
  const { refresh } = query;
  const error = unsupported ? TASKS_NEED_SERVER_UPDATE : query.error;
  useEffect(() => {
    onChange(environmentId, { state, error, unsupported, refresh, agentNames });
  }, [agentNames, environmentId, error, onChange, refresh, state, unsupported]);
  return null;
}
