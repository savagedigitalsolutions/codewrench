import { useWarmRecentThreads } from "../../state/warm-recent-threads";
import { useNavigation } from "@react-navigation/native";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Platform, useWindowDimensions } from "react-native";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import { NativeHeaderToolbar, NativeStackScreenOptions } from "../../native/StackHeader";
import { useProjects } from "../../state/entities";
import {
  useRefreshAgentOwnedThreadsOnForeground,
  useSessionNavigationThreadShells,
} from "../../state/agent-owned-threads";
import { usePendingNewTasks } from "../../state/use-pending-new-tasks";
import { useWorkspaceState } from "../../state/workspace";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { WorkspaceEmptyDetail } from "../layout/WorkspaceEmptyDetail";
import { AndroidScreenHeader } from "../../components/AndroidScreenHeader";
import { checkForAppUpdateOnLaunch, startAppUpdateForegroundRecheck } from "../updates/app-updates";
import { PhoneWorkspace } from "./PhoneWorkspace";
import type { HomeHeaderProps } from "./HomeHeader.types";
import { HomeSetup } from "./HomeSetup";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { HomeScreen } from "./HomeScreen";
import { HomeHeader } from "./HomeHeader";
import { useHomeListOptions } from "./home-list-options";
import { useHomeThreadSelection } from "./home-thread-navigation";
import { buildHomeProjectScopes, selectEnabledHomeEnvironments } from "./homeThreadList";
import { countThreadListV2Filters } from "../threads/threadListV2";
import { appAtomRegistry } from "../../state/atom-registry";
import { threadArrangementOpenAtom } from "../../state/thread-order";
import { usePendingTaskListActions } from "./usePendingTaskListActions";
import { useThreadListActions } from "./useThreadListActions";
import { getConnectionAwareBrandHeaderOptions } from "./WorkspaceConnectionTitle";

/**
 * How many buttons HomeHeader puts on the right of the native header: Workspace menu and
 * Settings on iOS (2 buttons). Android's Home renders its own Material toolbar instead.
 */
const HOME_HEADER_TRAILING_ITEM_COUNT = Platform.OS === "ios" ? 2 : 1;
/**
 * Room per button in the iOS 26 trailing glass capsule (2 buttons are ~102pt wide);
 * with bar margins this gives the brand and connection status ample room without overlapping.
 */
const HOME_HEADER_TRAILING_ITEM_WIDTH = 51;

const openThreadArrangement = () => appAtomRegistry.set(threadArrangementOpenAtom, true);

/* ─── Route screen ───────────────────────────────────────────────────── */

export function HomeRouteScreen() {
  const { width: windowWidth } = useWindowDimensions();
  const { layout, panes } = useAdaptiveWorkspaceLayout();
  const projects = useProjects();
  const threads = useSessionNavigationThreadShells();
  useRefreshAgentOwnedThreadsOnForeground();
  useWarmRecentThreads();
  const { environments: workspaceEnvironments, state: catalogState } = useWorkspaceState();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const navigation = useNavigation();
  const [searchQuery, setSearchQuery] = useState("");
  const handleSelectThread = useHomeThreadSelection();
  const handleNewThreadOnBranch = useCallback(
    (thread: EnvironmentThreadShell) => {
      navigation.navigate("NewTaskSheet", {
        screen: "NewTaskDraft",
        params: {
          environmentId: String(thread.environmentId),
          projectId: String(thread.projectId),
          branch: thread.branch,
          worktreePath: thread.worktreePath,
        },
      });
    },
    [navigation],
  );

  useEffect(() => {
    void checkForAppUpdateOnLaunch();
    startAppUpdateForegroundRecheck();
  }, []);

  const {
    archiveThread,
    confirmDeleteThread,
    settleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    setThreadAutoSettle,
    moveThread,
    renameThread,
    regenerateThreadTitle,
    unsettleThread,
  } = useThreadListActions();
  const pendingTasks = usePendingNewTasks();
  const { openPendingTask, confirmDeletePendingTask } = usePendingTaskListActions();
  const environments = useMemo(
    () =>
      selectEnabledHomeEnvironments({
        savedConnectionsById,
        workspaceEnvironments,
      }),
    [savedConnectionsById, workspaceEnvironments],
  );
  const availableEnvironmentIds = useMemo(
    () => new Set(environments.map((environment) => environment.environmentId)),
    [environments],
  );
  const {
    options: listOptions,
    storedProjectKey,
    setSelectedEnvironmentId,
    setSelectedProjectKey,
    setSessionFilter,
    setHideAutomation,
  } = useHomeListOptions(availableEnvironmentIds);
  const selectedEnvironmentId = listOptions.selectedEnvironmentId;
  const projectScopes = useMemo(
    () =>
      buildHomeProjectScopes({
        projects,
        environmentId: selectedEnvironmentId,
        projectGroupingMode: listOptions.projectGroupingMode,
      }),
    [listOptions.projectGroupingMode, projects, selectedEnvironmentId],
  );
  const projectFilterOptions = useMemo(
    () => projectScopes.map((scope) => ({ key: scope.key, label: scope.title })),
    [projectScopes],
  );
  // The saved project applies only while it is listed in the chosen environment.
  const selectedProjectScope =
    storedProjectKey === null
      ? null
      : (projectScopes.find((scope) => scope.key === storedProjectKey) ?? null);
  const selectedProjectKey = selectedProjectScope?.key ?? null;
  const sessionFilterCounts = useMemo(
    () =>
      countThreadListV2Filters({
        threads,
        environmentId: selectedEnvironmentId,
        projectRefs: selectedProjectScope?.projectRefs ?? null,
        now: Date.now(),
        hideAutomation: listOptions.hideAutomation,
      }),
    [listOptions.hideAutomation, selectedEnvironmentId, selectedProjectScope, threads],
  );

  const insets = useSafeAreaInsets();
  const scanConnection = () =>
    navigation.navigate("SettingsSheet", {
      screen: "SettingsContent",
      params: { screen: "SettingsEnvironmentNew", params: { mode: "scan_qr" } },
    });
  const addConnection = () =>
    navigation.navigate("SettingsSheet", {
      screen: "SettingsContent",
      params: { screen: "SettingsEnvironmentNew" },
    });
  // In split layouts the persistent sidebar IS the thread list — Home becomes
  // an empty detail pane so selecting a thread never transitions layouts.
  if (layout.usesSplitView) {
    const needsSetup = !catalogState.hasConnections && !catalogState.isLoadingConnections;
    return (
      <>
        <NativeStackScreenOptions
          options={
            Platform.OS === "android"
              ? { headerShown: false }
              : { title: "", headerTitle: "", unstable_headerLeftItems: () => [] }
          }
        />
        {Platform.OS === "ios" && !needsSetup ? (
          <NativeHeaderToolbar placement="left">
            <NativeHeaderToolbar.Button
              accessibilityLabel="New task"
              icon="square.and.pencil"
              onPress={() => navigation.navigate("NewTaskSheet", { screen: "NewTask" })}
            />
          </NativeHeaderToolbar>
        ) : null}
        {Platform.OS === "android" ? <AndroidScreenHeader title="Threads" /> : null}
        {needsSetup ? (
          <HomeSetup
            onScan={scanConnection}
            onManual={addConnection}
            top={NATIVE_LIQUID_GLASS_SUPPORTED ? insets.top + 72 : 0}
            bottom={Math.max(insets.bottom, 12)}
          />
        ) : (
          <WorkspaceEmptyDetail
            onStartNewTask={
              Platform.OS === "android" && panes.primarySidebarVisible
                ? undefined
                : () => navigation.navigate("NewTaskSheet", { screen: "NewTask" })
            }
          />
        )}
      </>
    );
  }

  const header: HomeHeaderProps = {
    onSessionFilterChange: setSessionFilter,
    environments: environments,
    projects: projectFilterOptions,
    searchQuery: searchQuery,
    selectedEnvironmentId: selectedEnvironmentId,
    selectedProjectKey: selectedProjectKey,
    sessionFilter: listOptions.sessionFilter,
    sessionFilterCounts: sessionFilterCounts,
    onArrange: openThreadArrangement,
    hideAutomation: listOptions.hideAutomation,
    onHideAutomationChange: setHideAutomation,
    onEnvironmentChange: setSelectedEnvironmentId,
    onProjectChange: setSelectedProjectKey,
    onOpenEnvironments: () =>
      navigation.navigate("SettingsSheet", {
        screen: "SettingsContent",
        params: { screen: "SettingsEnvironments" },
      }),
    onOpenSettings: () =>
      navigation.navigate("SettingsSheet", {
        screen: "SettingsContent",
        params: { screen: "Settings" },
      }),
    onSearchQueryChange: setSearchQuery,
    onStartNewTask: () => navigation.navigate("NewTaskSheet", { screen: "NewTask" }),
  };
  const list = (
    <HomeScreen
      conversationsOnly={catalogState.hasConnections}
      onScanConnection={scanConnection}
      onManageConnections={() =>
        navigation.navigate("SettingsSheet", {
          screen: "SettingsContent",
          params: { screen: "SettingsEnvironments" },
        })
      }
      catalogState={catalogState}
      environments={environments}
      onAddConnection={addConnection}
      onArchiveThread={archiveThread}
      onDeleteThread={confirmDeleteThread}
      onSettleThread={settleThread}
      onSnoozeThread={snoozeThread}
      onUnsnoozeThread={unsnoozeThread}
      onUnsettleThread={unsettleThread}
      onPinThread={pinThread}
      onUnpinThread={unpinThread}
      onSetThreadAutoSettle={setThreadAutoSettle}
      onMoveThread={moveThread}
      onRenameThread={renameThread}
      onRegenerateThreadTitle={regenerateThreadTitle}
      onEnvironmentChange={setSelectedEnvironmentId}
      onProjectChange={setSelectedProjectKey}
      onOpenSettings={() =>
        navigation.navigate("SettingsSheet", {
          screen: "SettingsContent",
          params: { screen: "Settings" },
        })
      }
      onSearchQueryChange={setSearchQuery}
      onSelectThread={handleSelectThread}
      onSelectPendingTask={openPendingTask}
      onDeletePendingTask={confirmDeletePendingTask}
      onNewThreadOnBranch={handleNewThreadOnBranch}
      onNewThreadInProject={(project) => {
        navigation.navigate("NewTaskSheet", {
          screen: "NewTaskDraft",
          params: {
            environmentId: String(project.environmentId),
            projectId: String(project.id),
            title: project.title,
          },
        });
      }}
      onStartNewTask={() => navigation.navigate("NewTaskSheet", { screen: "NewTask" })}
      pendingTasks={pendingTasks}
      projectGroupingMode={listOptions.projectGroupingMode}
      projects={projects}
      projectSortOrder={listOptions.projectSortOrder}
      savedConnectionsById={savedConnectionsById}
      searchQuery={searchQuery}
      selectedEnvironmentId={selectedEnvironmentId}
      selectedProjectKey={selectedProjectKey}
      sessionFilter={listOptions.sessionFilter}
      hideAutomation={listOptions.hideAutomation}
      threads={threads}
    />
  );
  if (catalogState.hasConnections) {
    return (
      <PhoneWorkspace
        header={header}
        environments={environments}
        threads={threads}
        onSelectThread={handleSelectThread}
      >
        {list}
      </PhoneWorkspace>
    );
  }
  return (
    <>
      {Platform.OS === "ios" ? (
        <NativeStackScreenOptions
          optionsVersion={windowWidth}
          options={{
            ...getConnectionAwareBrandHeaderOptions({
              headerWidth: windowWidth,
              trailingItemCount: HOME_HEADER_TRAILING_ITEM_COUNT,
              trailingItemWidth: HOME_HEADER_TRAILING_ITEM_WIDTH,
              onOpenEnvironments: () =>
                navigation.navigate("SettingsSheet", {
                  screen: "SettingsContent",
                  params: { screen: "SettingsEnvironments" },
                }),
            }),
            headerShown: true,
          }}
        />
      ) : null}
      <HomeHeader {...header} />
      {list}
    </>
  );
}
