import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useMemo } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import { DecisionSheet } from "../workbench/agents/DecisionSheet";
import { useDirectorCommand } from "../workbench/agents/useDirector2";
import { useVoiceAsksDone } from "../workbench/agents/useVoiceAsksDone";
import { agentName } from "../workbench/agentTasks.logic";
import type { InboxDecision } from "./inboxDecisions.logic";

function useAgents(environmentId: EnvironmentId | null) {
  return useEnvironmentQuery(
    environmentId ? serverEnvironment.agentList({ environmentId, input: {} }) : null,
  ).data;
}

/** What each agent is called, archived ones included, for the rows and the text they show. */
export function useAgentNames(environmentId: EnvironmentId | null): ReadonlyMap<string, string> {
  const agents = useAgents(environmentId);
  return useMemo(
    () => new Map(agents?.map(({ profile }) => [profile.id, agentName(profile.name)])),
    [agents],
  );
}

/** The panel Today answers this decision in, opened over the Inbox. */
export function InboxDecisionSheet({
  decision,
  environmentId,
  agentNames,
  onClose,
}: {
  readonly decision: InboxDecision;
  readonly environmentId: EnvironmentId;
  readonly agentNames: ReadonlyMap<string, string>;
  readonly onClose: () => void;
}) {
  const navigate = useNavigate();
  const agents = useAgents(environmentId);
  const command = useDirectorCommand(environmentId);
  const { markDone } = useVoiceAsksDone(environmentId);
  const nowMinute = useNowMinute();
  const { profiles, team } = useMemo(
    () => ({
      profiles: new Map(agents?.map(({ profile }) => [profile.id, profile])),
      team: agents?.filter(({ archivedAt }) => !archivedAt).map(({ profile }) => profile) ?? [],
    }),
    [agents],
  );
  return (
    <DecisionSheet
      entry={decision}
      environmentId={environmentId}
      profiles={profiles}
      team={team}
      command={command}
      agentNames={agentNames}
      nowMs={Date.parse(`${nowMinute}:00Z`)}
      onVoiceAskDone={markDone}
      onOpen={(target) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams({
            environmentId,
            threadId: target.threadId as ThreadId,
          }),
        })
      }
      onClose={onClose}
    />
  );
}
