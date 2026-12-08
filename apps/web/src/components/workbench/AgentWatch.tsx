import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId, type EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Eye } from "lucide-react";
import { createContext, useCallback, useContext } from "react";

import { useRightPanelStore } from "../../rightPanelStore";
import { previewEnvironment } from "../../state/preview";
import { useEnvironmentQuery } from "../../state/query";
import { useThreadRunningTerminalIds } from "../../state/terminalSessions";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { watchTarget, type AgentView } from "./agentAccounts.logic";
import { AGENT_PEEK_VIEWS, useWorkbenchStore } from "./workbenchStore";

/**
 * Opens an agent's conversation with its browser tab or terminal beside it. By default that is the
 * Threads tab; `inPlace` keeps the Agents tab open on the conversation instead (Director 2.0), so
 * watching never leaves the agents.
 */
export function useOpenAgentView({ inPlace = false }: { inPlace?: boolean } = {}) {
  const navigate = useNavigate();
  return useCallback(
    (environmentId: EnvironmentId, threadId: string, view: AgentView) => {
      const ref = scopeThreadRef(environmentId, ThreadId.make(threadId));
      const panels = useRightPanelStore.getState();
      if (view.kind === "preview") {
        if (view.tabId) panels.openBrowser(ref, view.tabId);
        else panels.open(ref, "preview");
        panels.show(ref);
      } else if (view.kind === "terminal") {
        panels.openTerminal(ref, view.terminalId);
        panels.show(ref);
      }
      const workbench = useWorkbenchStore.getState();
      if (inPlace) {
        workbench.setMode("agent");
        if (AGENT_PEEK_VIEWS.has(workbench.agentView)) workbench.setAgentPeek("side");
        else workbench.setAgentView("conversation");
      } else workbench.setMode("thread");
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams({ environmentId, threadId: ThreadId.make(threadId) }),
      });
    },
    [navigate, inPlace],
  );
}

/** True inside the Director 2.0 Agents tab, where every Watch button stays in the tab. */
export const WatchInPlaceContext = createContext(false);

/**
 * Watch: opens the agent's live browser tab, or else its running terminal. Renders nothing when the
 * conversation has neither, so it never offers something empty to look at.
 */
export function WatchButton({
  environmentId,
  threadId,
  title,
  size = "sm",
}: {
  environmentId: EnvironmentId;
  threadId: string;
  /** For the button's accessible name, for example the task's title. */
  title: string;
  size?: "sm" | "xs";
}) {
  const previews = useEnvironmentQuery(
    previewEnvironment.list({ environmentId, input: { threadId: ThreadId.make(threadId) } }),
  );
  const terminals = useThreadRunningTerminalIds({
    environmentId,
    threadId: ThreadId.make(threadId),
  });
  const openView = useOpenAgentView({ inPlace: useContext(WatchInPlaceContext) });
  const target = watchTarget(
    (previews.data?.sessions ?? []).map((session) => session.tabId),
    terminals,
  );
  if (target === null) return null;
  return (
    <Button
      variant="ghost"
      size={size}
      aria-label={`Watch ${title}`}
      title={target.kind === "preview" ? "Open its browser tab" : "Open its terminal"}
      onClick={() => openView(environmentId, threadId, target)}
    >
      <Eye size={14} aria-hidden />
      Watch
    </Button>
  );
}

/** Board items can be watched even when the worker has no open browser or terminal. */
export function ItemWatchButton(target: ScopedThreadRef) {
  const watch = () => useWorkbenchStore.getState().watchItem(target);
  return (
    <Button size="sm" variant="outline" onClick={watch}>
      Watch
    </Button>
  );
}
