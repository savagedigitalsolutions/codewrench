import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../native/native-glass", () => ({
  LIQUID_GLASS_SUPPORTED: true,
}));

import {
  HOME_WORKSPACE_DESTINATIONS,
  buildHomeWorkspaceAndroidMenuActions,
  buildHomeWorkspaceHeaderItems,
  dispatchHomeWorkspaceAndroidMenuAction,
} from "./home-workspace-menu";

describe("home-workspace-menu", () => {
  it("keeps the iOS Home top bar to exactly 2 trailing items (Workspace menu + Settings)", () => {
    const actions = {
      onOpenDirector: vi.fn(),
      onOpenAgents: vi.fn(),
      onOpenTasks: vi.fn(),
      onOpenCode: vi.fn(),
      onOpenCampaigns: vi.fn(),
      onOpenEnvironments: vi.fn(),
      onOpenSettings: vi.fn(),
    };

    const items = buildHomeWorkspaceHeaderItems(actions);
    expect(items).toHaveLength(2);
    expect(items[0]?.type).toBe("menu");
    expect(items[1]?.type).toBe("button");

    const menuItem = items[0] as Extract<(typeof items)[number], { type: "menu" }>;
    expect(menuItem.menu.items).toHaveLength(HOME_WORKSPACE_DESTINATIONS.length);
    for (const entry of menuItem.menu.items) {
      if (entry.type === "action") entry.onPress();
    }
    expect(actions.onOpenDirector).toHaveBeenCalledTimes(1);
    expect(actions.onOpenAgents).toHaveBeenCalledTimes(1);
    expect(actions.onOpenTasks).toHaveBeenCalledTimes(1);
    expect(actions.onOpenCode).toHaveBeenCalledTimes(1);
    expect(actions.onOpenCampaigns).toHaveBeenCalledTimes(1);
    expect(actions.onOpenEnvironments).toHaveBeenCalledTimes(1);

    const settingsItem = items[1] as Extract<(typeof items)[number], { type: "button" }>;
    settingsItem.onPress();
    expect(actions.onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("dispatches Android workspace menu actions consistently", () => {
    const actions = {
      onOpenDirector: vi.fn(),
      onOpenAgents: vi.fn(),
      onOpenTasks: vi.fn(),
      onOpenCode: vi.fn(),
      onOpenCampaigns: vi.fn(),
      onOpenEnvironments: vi.fn(),
    };

    const menuActions = buildHomeWorkspaceAndroidMenuActions();
    expect(menuActions).toHaveLength(HOME_WORKSPACE_DESTINATIONS.length);
    for (const action of menuActions) {
      expect(dispatchHomeWorkspaceAndroidMenuAction(action.id ?? "", actions)).toBe(true);
    }
    expect(dispatchHomeWorkspaceAndroidMenuAction("unknown", actions)).toBe(false);
    expect(actions.onOpenDirector).toHaveBeenCalledTimes(1);
    expect(actions.onOpenCode).toHaveBeenCalledTimes(1);
    expect(actions.onOpenCampaigns).toHaveBeenCalledTimes(1);
  });
});
