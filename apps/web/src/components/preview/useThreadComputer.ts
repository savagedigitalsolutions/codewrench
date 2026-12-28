import { computerFailureMessage } from "@t3tools/client-runtime/state/computers";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  SHARED_BROWSER_AGENT_ID,
  THREAD_SECRET_OWNER_PREFIX,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { type ComputerListResult } from "@t3tools/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";

import { computersEnvironment } from "../../state/computers";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadBrowserComputer } from "../computers/computers.logic";
import { useAgentApprovals } from "../workbench/AgentApprovalCards";
import { threadSignInCards } from "../workbench/agentAccounts.logic";
import { useDirector2Settings } from "../workbench/agents/useDirector2";
import { sessionKey, useWorkbenchPreferences } from "../workbench/workbenchPreferences";
import { panelComputerState, panelRefreshMs } from "./threadPanelSurface.logic";

const EMPTY_COMPUTERS: ComputerListResult["computers"] = [];

/**
 * The computer behind a thread's browser panel: which one it is, its state, and the waiting
 * sign-ins that belong to it. Computers are read here rather than in the panel's views, so the
 * panel can pick a surface before either of them draws. `activeTabUrl` is the panel's active tab:
 * with the shared browser on, a web page there is shown in the shared browser, a dev server not.
 */
export function useThreadComputer(
  threadRef: ScopedThreadRef,
  visible: boolean,
  activeTabUrl: string | null,
) {
  const { environmentId, threadId } = threadRef;
  const connected = useConnectedEnvironmentIds().includes(environmentId);
  const { approvals } = useAgentApprovals(environmentId, connected);
  const signInCards = useMemo(() => threadSignInCards(approvals, threadId), [approvals, threadId]);
  const director2 = useDirector2Settings(environmentId).value;
  const switchedOn = director2.computers;
  // The agent's web addresses open in the shared browser while this is on (the server's routeFor).
  const sharedOn = director2.sharedBrowser;
  const ownerAgentId = useWorkbenchPreferences(
    (state) => state.assignments[sessionKey(environmentId, threadId)] ?? null,
  );
  const run = useAtomCommand(computersEnvironment.command, { reportFailure: false });
  const [read, setRead] = useState<{
    readonly environmentId: string;
    readonly list: ComputerListResult | null;
    readonly error: string | null;
  } | null>(null);
  const [startingAgentId, setStartingAgentId] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const list = read?.environmentId === environmentId ? read.list : null;
  const listError = read?.environmentId === environmentId ? read.error : null;

  const send = useCallback(
    async (input: Parameters<typeof run>[0]["input"]) => {
      const result = await run({ environmentId, input });
      if (result._tag === "Success") {
        setRead({ environmentId, list: result.value, error: null });
        return null;
      }
      if (isAtomCommandInterrupted(result)) return null;
      const message = computerFailureMessage(squashAtomCommandFailure(result));
      if (input._tag === "list") {
        setRead((current) => ({
          environmentId,
          list: current?.environmentId === environmentId ? current.list : null,
          error: message,
        }));
      }
      return message;
    },
    [environmentId, run],
  );
  const refresh = useCallback(() => void send({ _tag: "list" }), [send]);

  // With computers switched off the agent's browser really is this panel, whatever containers
  // remain. A waiting computer card still names one, and the panel says why it cannot show it.
  const computers = list?.enabled ? list.computers : EMPTY_COMPUTERS;
  const computerAgentId = useMemo(
    () =>
      threadBrowserComputer({
        threadId,
        ownerAgentId,
        signInCards,
        computers,
        sharedBrowser: sharedOn,
        activeTabUrl,
      }),
    [activeTabUrl, computers, ownerAgentId, sharedOn, signInCards, threadId],
  );
  // The server gives a thread a computer on first use, under this id, while the switch is on.
  const futureAgentId = switchedOn
    ? (ownerAgentId ?? `${THREAD_SECRET_OWNER_PREFIX}${threadId}`)
    : null;
  const agentId = computerAgentId ?? futureAgentId;
  const starting = agentId !== null && startingAgentId === agentId;
  const state = panelComputerState({ list, listError, agentId, starting });
  const refreshMs = panelRefreshMs(visible, state.kind);

  useEffect(() => {
    if (!connected) return;
    void send({ _tag: "list" });
    const timer = setInterval(() => void send({ _tag: "list" }), refreshMs);
    return () => clearInterval(timer);
  }, [connected, refreshMs, send]);

  const start = useCallback(async () => {
    if (agentId === null) return;
    setStartingAgentId(agentId);
    setStartError(null);
    const failure = await send({ _tag: "start", agentId });
    setStartingAgentId(null);
    setStartError(failure);
    if (failure !== null) refresh();
  }, [agentId, refresh, send]);

  return {
    agentId,
    /** A card names this computer, it already exists, or it is the shared browser. */
    hasComputer: computerAgentId !== null,
    /** The first read is still out: the panel must not flash the local browser meanwhile. */
    deciding: connected && (switchedOn || sharedOn) && list === null && listError === null,
    /** The owner's switch is on, so this thread's browser tools use a computer. */
    switchedOn,
    /** The panel's computer is the shared browser, whose sign-ins every thread uses. */
    shared: agentId === SHARED_BROWSER_AGENT_ID,
    state,
    signInCards,
    startError,
    refresh,
    start,
  };
}

export type ThreadComputer = ReturnType<typeof useThreadComputer>;
