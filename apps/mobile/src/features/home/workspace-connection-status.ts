import type { WorkspaceState } from "../../state/workspaceModel";

export interface WorkspaceConnectionStatusPresentation {
  readonly label: string;
  /** True while actively working (connecting/syncing) — render a spinner. False for offline/error/idle states — render a wifi-slash icon. */
  readonly showsProgress: boolean;
}

function shouldShowWorkspaceConnectionStatus(state: WorkspaceState): boolean {
  return (
    state.networkStatus === "offline" ||
    state.connectionError !== null ||
    state.hasConnectingEnvironment ||
    state.hasPendingShellSnapshot ||
    (state.hasLoadedShellSnapshot && !state.hasReadyEnvironment)
  );
}

function workspaceConnectionStatusLabel(state: WorkspaceState): string {
  if (state.networkStatus === "offline") return "You are offline";
  if (state.connectingEnvironments.length === 1) {
    return `Reconnecting to ${state.connectingEnvironments[0]!.environmentLabel}`;
  }
  if (state.connectingEnvironments.length > 1) {
    return `Reconnecting ${state.connectingEnvironments.length} environments`;
  }
  const expired = state.pairingExpiredEnvironments ?? [];
  if (expired.length === 1) {
    return `Pairing expired for ${expired[0]!.environmentLabel}`;
  }
  if (expired.length > 1) {
    return `${expired.length} pairings expired`;
  }
  if (state.connectionError !== null) return state.connectionError;
  if (state.hasPendingShellSnapshot) {
    return state.hasLoadedShellSnapshot ? "Syncing threads..." : "Loading threads...";
  }
  return "Not connected";
}

/** Header-title presentation of the connection state, or null while connected. */
export function workspaceConnectionStatusPresentation(
  state: WorkspaceState,
): WorkspaceConnectionStatusPresentation | null {
  if (!shouldShowWorkspaceConnectionStatus(state)) return null;
  return {
    label: workspaceConnectionStatusLabel(state),
    showsProgress:
      state.networkStatus !== "offline" &&
      state.connectionError === null &&
      (state.connectingEnvironments.length > 0 || state.hasPendingShellSnapshot),
  };
}

/**
 * An offline or failed status says how old the list is ("You are offline · updated 12m ago"),
 * so a stale list is not mistaken for a live one. A status still working on it, or one that
 * started under a minute ago, reads as it is.
 */
export function withLastUpdated(
  presentation: WorkspaceConnectionStatusPresentation,
  lastConnectedAtMs: number | null,
  nowMs: number,
): WorkspaceConnectionStatusPresentation {
  if (presentation.showsProgress || lastConnectedAtMs === null) return presentation;
  const minutes = Math.floor((nowMs - lastConnectedAtMs) / 60_000);
  if (minutes < 1) return presentation;
  const age =
    minutes < 60
      ? `${minutes}m`
      : minutes < 24 * 60
        ? `${Math.floor(minutes / 60)}h`
        : `${Math.floor(minutes / (24 * 60))}d`;
  return { ...presentation, label: `${presentation.label} · updated ${age} ago` };
}

/**
 * The status as it reads in a narrow header slot (iPhone Home): reconnect and pairing-expired
 * labels drop the environment name or count, which still reach VoiceOver through the full label
 * and show in Environments when the status is tapped. Other labels are already short.
 */
export function compactWorkspaceConnectionLabel(label: string): string {
  if (label.startsWith("Reconnecting")) return "Reconnecting";
  if (label.startsWith("Pairing expired") || /^\d+ pairings expired/.test(label)) {
    const updated = /· updated (.+)$/.exec(label);
    return updated ? `Pairing expired · ${updated[1]}` : "Pairing expired";
  }
  // "You are offline · updated 12m ago" keeps its age in the narrow slot: "Offline · 12m ago".
  const updated = /^You are offline · updated (.+)$/.exec(label);
  return updated ? `Offline · ${updated[1]}` : label;
}
