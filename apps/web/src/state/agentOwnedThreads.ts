import { useAtomValue } from "@effect/atom-react";
import { createAgentOwnedThreadsAtom } from "@t3tools/client-runtime/state/agent-owned-threads";
import { Atom } from "effect/unstable/reactivity";
import { useEffect } from "react";

import { AGENTS_CHANGED_EVENT } from "../components/workbench/useAgentWorkspace";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "./presentation";
import { serverEnvironment } from "./server";

const agentOwnedThreadsAtom = createAgentOwnedThreadsAtom({
  agentList: serverEnvironment.agentList,
  environmentIdsAtom: environmentSummaries.connectedEnvironmentIdsAtom,
  retainedEnvironmentIdsAtom: environmentSummaries.environmentIdsAtom,
}).pipe(Atom.keepAlive);

/**
 * Threads the server says belong to an agent, per enabled environment.
 * Retains last-known ids across transient disconnects/reloads so background
 * agent conversations do not flash into the sidebar while reconnecting.
 */
export function useAgentOwnedThreads() {
  return useAtomValue(agentOwnedThreadsAtom);
}

/** Mount once: re-reads the agent lists on focus and after the Agents workspace saves. */
export function useRefreshAgentOwnedThreads() {
  const environmentIds = useAtomValue(environmentSummaries.connectedEnvironmentIdsAtom);
  useEffect(() => {
    const refresh = () => {
      for (const environmentId of environmentIds) {
        appAtomRegistry.refresh(serverEnvironment.agentList({ environmentId, input: {} }));
      }
    };
    window.addEventListener(AGENTS_CHANGED_EVENT, refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener(AGENTS_CHANGED_EVENT, refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [environmentIds]);
}
