import type { NativeStackHeaderItem } from "@react-navigation/native-stack";

import { withNativeGlassHeaderItem } from "../layout/native-glass-header-items";

export type HomeWorkspaceDestinationId =
  | "director"
  | "agents"
  | "tasks"
  | "code"
  | "campaigns"
  | "environments";

export interface HomeWorkspaceDestination {
  readonly id: HomeWorkspaceDestinationId;
  readonly title: string;
  readonly icon: string;
}

export const HOME_WORKSPACE_DESTINATIONS = [
  { id: "director", title: "Director", icon: "sparkles" },
  { id: "agents", title: "Agents", icon: "person.2" },
  { id: "tasks", title: "Tasks", icon: "list.number" },
  { id: "code", title: "Code", icon: "terminal" },
  { id: "campaigns", title: "Campaigns", icon: "megaphone" },
  { id: "environments", title: "Environments", icon: "desktopcomputer" },
] as const satisfies ReadonlyArray<HomeWorkspaceDestination>;

export interface HomeWorkspaceHeaderActions {
  readonly onOpenDirector: () => void;
  readonly onOpenAgents: () => void;
  readonly onOpenTasks: () => void;
  readonly onOpenCode: () => void;
  readonly onOpenCampaigns: () => void;
  readonly onOpenEnvironments: () => void;
  readonly onOpenSettings: () => void;
}

function destinationHandler(
  id: HomeWorkspaceDestinationId,
  actions: HomeWorkspaceHeaderActions,
): () => void {
  switch (id) {
    case "director":
      return actions.onOpenDirector;
    case "agents":
      return actions.onOpenAgents;
    case "tasks":
      return actions.onOpenTasks;
    case "code":
      return actions.onOpenCode;
    case "campaigns":
      return actions.onOpenCampaigns;
    case "environments":
      return actions.onOpenEnvironments;
  }
}

/**
 * Right-side UINavigationBar items for the compact Home screen: a single
 * Workspace switcher menu plus a dedicated Settings button (2 items total,
 * ~102pt wide on iOS 26 instead of 4 items / ~228pt) so the brand lockup and
 * connection status never collide or overlap on narrow phones.
 */
export function buildHomeWorkspaceHeaderItems(
  actions: HomeWorkspaceHeaderActions,
): NativeStackHeaderItem[] {
  return [
    withNativeGlassHeaderItem({
      type: "menu",
      identifier: "home-workspace-menu",
      label: "",
      accessibilityLabel: "Open workspace menu",
      icon: { type: "sfSymbol", name: "square.grid.2x2" } as const,
      menu: {
        title: "Workspace",
        items: HOME_WORKSPACE_DESTINATIONS.map((destination) => ({
          type: "action" as const,
          label: destination.title,
          icon: { type: "sfSymbol" as const, name: destination.icon as never },
          onPress: destinationHandler(destination.id, actions),
        })),
      },
    }),
    withNativeGlassHeaderItem({
      type: "button",
      identifier: "home-settings",
      label: "",
      accessibilityLabel: "Open settings",
      icon: { type: "sfSymbol", name: "gearshape" } as const,
      onPress: actions.onOpenSettings,
    }),
  ];
}

export function buildHomeWorkspaceAndroidMenuActions() {
  return HOME_WORKSPACE_DESTINATIONS.map((destination) => ({
    id: `workspace:${destination.id}`,
    title: destination.title,
    icon: destination.icon,
  }));
}

export function dispatchHomeWorkspaceAndroidMenuAction(
  id: string,
  actions: Omit<HomeWorkspaceHeaderActions, "onOpenSettings">,
): boolean {
  if (!id.startsWith("workspace:")) return false;
  const destination = id.slice("workspace:".length) as HomeWorkspaceDestinationId;
  switch (destination) {
    case "director":
      actions.onOpenDirector();
      return true;
    case "agents":
      actions.onOpenAgents();
      return true;
    case "tasks":
      actions.onOpenTasks();
      return true;
    case "code":
      actions.onOpenCode();
      return true;
    case "campaigns":
      actions.onOpenCampaigns();
      return true;
    case "environments":
      actions.onOpenEnvironments();
      return true;
    default:
      return false;
  }
}
