import { useNavigation } from "@react-navigation/native";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import type { HomeHeaderProps } from "./HomeHeader.types";
import { buildHomeWorkspaceHeaderItems } from "./home-workspace-menu";

export type { HomeHeaderEnvironment } from "./HomeHeader.types";

// Setup can mount briefly while saved connections load. UIKit keeps an installed
// bottom toolbar when PhoneWorkspace hides the header on this same route.
// Keep setup top-only. PhoneWorkspace owns search, filters, compose and the dock.
export function HomeHeader(props: Pick<HomeHeaderProps, "onOpenEnvironments" | "onOpenSettings">) {
  const navigation = useNavigation();
  const iconColor = useUniwindTheme()["--color-icon"];

  return (
    <NativeStackScreenOptions
      options={{
        headerTintColor: iconColor,
        unstable_headerRightItems: () =>
          buildHomeWorkspaceHeaderItems({
            onOpenDirector: () => navigation.navigate("Director"),
            onOpenAgents: () => navigation.navigate("Agents"),
            onOpenTasks: () => navigation.navigate("Tasks"),
            onOpenCode: () => navigation.navigate("Code"),
            onOpenCampaigns: () => navigation.navigate("Campaigns"),
            onOpenEnvironments: props.onOpenEnvironments,
            onOpenSettings: props.onOpenSettings,
          }),
      }}
    />
  );
}
