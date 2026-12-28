import { describe, expect, it } from "vite-plus/test";

import type { WorkspaceState } from "../../state/workspaceModel";
import {
  compactWorkspaceConnectionLabel,
  withLastUpdated,
  workspaceConnectionStatusPresentation,
} from "./workspace-connection-status";

function workspaceState(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    isLoadingConnections: false,
    hasConnections: true,
    hasLoadedShellSnapshot: true,
    hasPendingShellSnapshot: false,
    hasReadyEnvironment: true,
    hasConnectingEnvironment: false,
    connectingEnvironments: [],
    pairingExpiredEnvironments: [],
    connectionState: "connected",
    connectionError: null,
    shellSnapshotError: null,
    networkStatus: "online",
    ...overrides,
  };
}

describe("workspace connection status", () => {
  it("stays hidden while a ready environment is connected", () => {
    expect(workspaceConnectionStatusPresentation(workspaceState())).toBeNull();
  });

  it("surfaces offline snapshots", () => {
    const state = workspaceState({ networkStatus: "offline", hasReadyEnvironment: false });

    expect(workspaceConnectionStatusPresentation(state)).toEqual({
      label: "You are offline",
      showsProgress: false,
    });
  });

  it("names the environment while reconnecting", () => {
    const state = workspaceState({
      hasConnectingEnvironment: true,
      hasReadyEnvironment: false,
      connectingEnvironments: [
        {
          environmentId: "environment-1" as never,
          environmentLabel: "Julius\u2019s Mac mini",
          displayUrl: "",
          isRelayManaged: false,
          isEnabled: true,
          connectionState: "reconnecting",
          connectionError: null,
          connectionErrorTraceId: null,
        },
      ],
    });

    expect(workspaceConnectionStatusPresentation(state)).toEqual({
      label: "Reconnecting to Julius\u2019s Mac mini",
      showsProgress: true,
    });
  });

  it("surfaces expired pairings clearly instead of a raw error or generic disconnected state", () => {
    const firstExpired = {
      environmentId: "environment-1" as never,
      environmentLabel: "Julius\u2019s Mac mini",
      displayUrl: "",
      isRelayManaged: false,
      isEnabled: true,
      connectionState: "error" as const,
      connectionError: "Session token expired.",
      connectionErrorTraceId: null,
      credentialRejected: true,
    };
    const secondExpired = {
      ...firstExpired,
      environmentId: "environment-2" as never,
      environmentLabel: "Studio Mac",
    };

    expect(
      workspaceConnectionStatusPresentation(
        workspaceState({
          hasReadyEnvironment: false,
          pairingExpiredEnvironments: [firstExpired],
          connectionError: "Session token expired.",
        }),
      ),
    ).toEqual({
      label: "Pairing expired for Julius\u2019s Mac mini",
      showsProgress: false,
    });

    expect(
      workspaceConnectionStatusPresentation(
        workspaceState({
          hasReadyEnvironment: false,
          pairingExpiredEnvironments: [firstExpired, secondExpired],
          connectionError: "Session token expired.",
        }),
      ),
    ).toEqual({
      label: "2 pairings expired",
      showsProgress: false,
    });
  });

  it("surfaces connection errors before the generic disconnected fallback", () => {
    const state = workspaceState({
      connectionError: "Could not reach Julius\u2019s Mac mini",
      hasLoadedShellSnapshot: false,
      hasReadyEnvironment: false,
    });

    expect(workspaceConnectionStatusPresentation(state)).toEqual({
      label: "Could not reach Julius\u2019s Mac mini",
      showsProgress: false,
    });
  });

  it("shows shell catch-up while cached threads remain visible", () => {
    const state = workspaceState({ hasPendingShellSnapshot: true });

    expect(workspaceConnectionStatusPresentation(state)).toEqual({
      label: "Syncing threads...",
      showsProgress: true,
    });
  });

  it("distinguishes initial shell loading from cached catch-up", () => {
    const state = workspaceState({
      hasLoadedShellSnapshot: false,
      hasPendingShellSnapshot: true,
    });

    expect(workspaceConnectionStatusPresentation(state)).toEqual({
      label: "Loading threads...",
      showsProgress: true,
    });
  });
});

describe("compactWorkspaceConnectionLabel", () => {
  it("shortens reconnect and expired-pairing labels for a narrow header", () => {
    expect(compactWorkspaceConnectionLabel("Reconnecting 3 environments")).toBe("Reconnecting");
    expect(compactWorkspaceConnectionLabel("Reconnecting to MacBook Air")).toBe("Reconnecting");
    expect(compactWorkspaceConnectionLabel("Pairing expired for MacBook Air")).toBe(
      "Pairing expired",
    );
    expect(compactWorkspaceConnectionLabel("2 pairings expired")).toBe("Pairing expired");
  });

  it("leaves other labels as they are", () => {
    expect(compactWorkspaceConnectionLabel("You are offline")).toBe("You are offline");
    expect(compactWorkspaceConnectionLabel("Syncing threads...")).toBe("Syncing threads...");
  });
});

describe("withLastUpdated", () => {
  const offline = { label: "You are offline", showsProgress: false };
  const now = Date.parse("2026-11-10T07:00:00Z");
  it("adds how old the list is to a status that is not reconnecting", () => {
    expect(withLastUpdated(offline, now - 12 * 60_000, now).label).toBe(
      "You are offline \u00b7 updated 12m ago",
    );
    expect(withLastUpdated(offline, now - 3 * 3_600_000, now).label).toBe(
      "You are offline \u00b7 updated 3h ago",
    );
    expect(compactWorkspaceConnectionLabel("You are offline \u00b7 updated 12m ago")).toBe(
      "Offline \u00b7 12m ago",
    );
    expect(
      compactWorkspaceConnectionLabel("Pairing expired for MacBook Air \u00b7 updated 12m ago"),
    ).toBe("Pairing expired \u00b7 12m ago");
  });

  it("leaves a fresh drop, an unknown time and a reconnect as they are", () => {
    expect(withLastUpdated(offline, now - 30_000, now)).toBe(offline);
    expect(withLastUpdated(offline, null, now)).toBe(offline);
    const reconnecting = { label: "Reconnecting to Server", showsProgress: true };
    expect(withLastUpdated(reconnecting, now - 600_000, now)).toBe(reconnecting);
  });
});
