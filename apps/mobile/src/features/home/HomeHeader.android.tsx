import { NativeStackScreenOptions } from "../../native/StackHeader";
import { MaterialThreadListToolbar } from "./MaterialThreadListToolbar";
import type { HomeHeaderProps } from "./HomeHeader.types";
import { useWorkspaceMenu } from "./useWorkspaceMenu";
export type { HomeHeaderEnvironment } from "./HomeHeader.types";

export function HomeHeader(props: HomeHeaderProps) {
  const { handleWorkspaceAction, menuActions, handleMenuAction, hasCustomListOptions } =
    useWorkspaceMenu(props);
  return (
    <>
      <NativeStackScreenOptions options={{ headerShown: false }} />
      <MaterialThreadListToolbar
        searchQuery={props.searchQuery}
        onSearchQueryChange={props.onSearchQueryChange}
        filterActions={menuActions}
        filterCustomized={hasCustomListOptions}
        filterCount={
          Number(props.sessionFilter !== "all") +
          Number(props.selectedEnvironmentId !== null) +
          Number(props.selectedProjectKey !== null)
        }
        onFilterAction={handleMenuAction}
        onWorkspaceAction={handleWorkspaceAction}
        onOpenSettings={props.onOpenSettings}
        onOpenEnvironments={props.onOpenEnvironments}
      />
    </>
  );
}
