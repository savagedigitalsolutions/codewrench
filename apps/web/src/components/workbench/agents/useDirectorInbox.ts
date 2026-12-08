import type { AgentApproval, EnvironmentId } from "@t3tools/contracts";
import { directorNeeds, type DirectorNeed } from "@t3tools/shared/director2Board";
import { useMemo } from "react";

import { useNowMinute } from "../../../hooks/useNowMinute";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../../state/environments";
import { useAgentApprovals } from "../AgentApprovalCards";
import { useNotNow } from "../useNotNow";
import { useWorkbenchPreferences } from "../workbenchPreferences";
import { useDirector2Settings, useDirectorBoard } from "./useDirector2";
import { useSuggestionsAside } from "./useSuggestionsAside";
import { useVoiceAsksDone } from "./useVoiceAsksDone";

const NO_NEEDS: ReadonlyArray<DirectorNeed> = [];
const NO_THREADS: ReadonlySet<string> = new Set();

/**
 * What the Agents tab needs from the owner, for places outside it (the bell): the Director's
 * needs as Today counts them, and the agents' approvals. Empty, never failing, while the Director
 * is off, the environment is not connected or the board could not be loaded.
 */
export function useDirectorInbox(): {
  /** The environment the Agents tab works against. */
  readonly environmentId: EnvironmentId | null;
  readonly directorOn: boolean;
  readonly needs: ReadonlyArray<DirectorNeed>;
  readonly approvals: ReadonlyArray<AgentApproval>;
  /** Conversations of the Director's items, so their entries can open beside the board. */
  readonly itemThreadIds: ReadonlySet<string>;
} {
  const agentEnvironmentId = useWorkbenchPreferences((state) => state.agentEnvironmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const environmentId = (
    environments.some((environment) => environment.environmentId === agentEnvironmentId)
      ? agentEnvironmentId
      : primaryEnvironmentId
  ) as EnvironmentId | null;
  const connected = useConnectedEnvironmentIds().some((id) => id === environmentId);
  const director2 = useDirector2Settings(environmentId);
  const directorOn = director2.supported && director2.value.enabled;
  const board = useDirectorBoard(connected ? environmentId : null, directorOn).data;
  const { approvals } = useAgentApprovals(environmentId, connected);
  const { aside } = useSuggestionsAside(environmentId);
  const { done } = useVoiceAsksDone(environmentId);
  const { keys: notNowKeys } = useNotNow(environmentId);
  const minute = useNowMinute();
  const needs = useMemo(
    () =>
      board && directorOn
        ? directorNeeds(board, {
            asideKeys: aside,
            voiceDone: done,
            nowMs: Date.parse(`${minute}:00Z`),
            notNowKeys,
          })
        : NO_NEEDS,
    [board, directorOn, aside, done, minute, notNowKeys],
  );
  const itemThreadIds = useMemo(
    () =>
      board && directorOn
        ? new Set(board.items.flatMap((item) => (item.threadId ? [item.threadId] : [])))
        : NO_THREADS,
    [board, directorOn],
  );
  return { environmentId, directorOn, needs, approvals, itemThreadIds };
}
