import type { VoiceDirectorScreenAction } from "@t3tools/contracts";

// Use the same Today focus path as the notification bell. Switching the
// workspace alone left the requested decision off screen on a different host.
export function openDecision(
  action: VoiceDirectorScreenAction,
  environment: string,
  preferences: { selectAgentEnvironment: (environment: string) => void },
  workspace: {
    openDirectorDecision: (key: string) => void;
    clearFocusedDecision: () => void;
    setMode: (mode: "agent") => void;
    setAgentView: (view: "today") => void;
  },
) {
  preferences.selectAgentEnvironment(environment);
  const key = action.itemId ?? (action.requestId ? "approval:" + action.requestId : null);
  if (key) return workspace.openDirectorDecision(key);
  workspace.clearFocusedDecision();
  workspace.setMode("agent");
  workspace.setAgentView("today");
}
