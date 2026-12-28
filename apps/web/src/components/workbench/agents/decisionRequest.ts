import type { EnvironmentId } from "@t3tools/contracts";
import { create } from "zustand";
import { useWorkbenchStore } from "../workbenchStore";
import { openWorkbenchTab } from "../workbenchTabs";

export type DecisionRequest = {
  environmentId: EnvironmentId;
  company: string;
};
export const useRequest = create<{ pending: DecisionRequest | null }>(() => ({ pending: null }));

/** Carry only navigation intent across a tab mount. Never cache decision text or IDs in search. */
export function requestNextDecision(environmentId: EnvironmentId) {
  const { mode, company } = useWorkbenchStore.getState();
  if (mode !== "agent") {
    openWorkbenchTab("agent");
    const target = useWorkbenchStore.getState();
    // Mounting the conversation rail can start the selected agent. Navigation must be read-only.
    if (target.mode === "agent" && target.agentView === "conversation")
      target.setAgentView("today");
  }
  if (useWorkbenchStore.getState().mode !== "agent") return;
  const view = useWorkbenchStore.getState().agentView;
  useRequest.setState({ pending: { environmentId, company } });
  // Leaving while the board is loading must not open a sheet on the next visit.
  const stopWatchingView = useWorkbenchStore.subscribe((state) => {
    if (state.mode !== "agent" || state.agentView !== view || state.company !== company)
      useRequest.setState({ pending: null });
  });
  const stopWatchingRequest = useRequest.subscribe(() => {
    stopWatchingView();
    stopWatchingRequest();
  });
}
