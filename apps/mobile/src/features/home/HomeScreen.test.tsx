import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { act, useEffect, type ComponentProps, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { WorkspaceState } from "../../state/workspaceModel";

vi.mock("react-native", () => ({
  ActivityIndicator: () => <span>loading-spinner</span>,
  BackHandler: { addEventListener: () => ({ remove: () => {} }) },
  Platform: { OS: "ios" },
  View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("@react-navigation/native", () => ({
  useFocusEffect: (effect: () => () => void) => useEffect(effect, [effect]),
}));
vi.mock("@legendapp/list/react-native", () => ({
  LegendList: (props: {
    data: ReadonlyArray<unknown>;
    ListHeaderComponent?: ReactNode;
    ListEmptyComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
  }) => (
    <div data-testid="legend-list">
      {props.ListHeaderComponent}
      {props.data.length === 0 ? props.ListEmptyComponent : null}
      {props.ListFooterComponent}
    </div>
  ),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => {
    if (atom === "threadListEnvironmentsAtom") {
      return {
        providersByEnvironmentId: new Map(),
        machineByEnvironmentId: new Map(),
        settlementEnvironmentIds: new Set(),
        snoozeEnvironmentIds: new Set(),
        pinningEnvironmentIds: new Set(),
        autoSettleOptOutEnvironmentIds: new Set(),
        pinReorderEnvironmentIds: new Set(),
        activeReorderEnvironmentIds: new Set(),
        titleRegenerationEnvironmentIds: new Set(),
      };
    }
    if (atom === "sidebarThreadOrderAtom") return "recent";
    if (atom === "settledCountsByEnvironmentAtom") return new Map();
    return null;
  },
}));
vi.mock("../../components/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ fabClearance: 88 }),
}));
vi.mock("../../components/RenderErrorBoundary", () => ({
  RenderErrorBoundary: (props: { children: ReactNode }) => <>{props.children}</>,
}));
vi.mock("../../components/EmptyState", () => ({
  EmptyState: (props: { title: string; detail: string; actionLabel?: string }) => (
    <div>
      <span>{`empty:${props.title}`}</span>
      <span>{props.detail}</span>
      {props.actionLabel ? <button>{props.actionLabel}</button> : null}
    </div>
  ),
}));
vi.mock("./HomeSetup", () => ({
  HomeSetup: () => <span>setup</span>,
}));
vi.mock("../../native/native-glass", () => ({
  NATIVE_LIQUID_GLASS_SUPPORTED: false,
}));
vi.mock("../../state/queries", () => ({
  useThreadSearch: () => ({ matches: [], isPending: false }),
}));
vi.mock("../keyboard/threadKeyboardShortcuts", () => ({
  useThreadJumpShortcuts: () => {},
}));
vi.mock("../../state/thread-order", () => ({
  usePendingThreadOrder: () => null,
}));
vi.mock("../../connection/catalog", () => ({
  environmentCatalog: { catalogValueAtom: "catalogValueAtom" },
}));
vi.mock("../../state/server", () => ({
  sidebarThreadOrderAtom: "sidebarThreadOrderAtom",
  threadListEnvironmentsAtom: "threadListEnvironmentsAtom",
}));
vi.mock("../../state/shell", () => ({
  environmentShell: {
    settledCountsByEnvironmentAtom: () => "settledCountsByEnvironmentAtom",
  },
}));
vi.mock("../../state/use-thread-outbox", () => ({
  useQueuedThreadKeys: () => new Set<string>(),
}));
vi.mock("../threads/thread-list-v2-items", () => ({
  ThreadListV2PendingRow: () => null,
  ThreadListV2Row: () => null,
  ThreadListV2SettledShelfHeader: () => null,
  ThreadListV2ShowMoreRow: () => null,
  ThreadListV2SnoozedShelfHeader: () => null,
}));
vi.mock("../threads/thread-provider-instance", () => ({
  useThreadRowProviderInstanceResolver: () => () => null,
}));
vi.mock("../threads/use-thread-list-v2-shelf-preferences", () => ({
  useThreadListV2ShelfPreferences: () => ({
    loaded: true,
    settledShelfExpanded: false,
    snoozedShelfExpanded: false,
    toggleSettledShelf: () => {},
    toggleSnoozedShelf: () => {},
  }),
}));
vi.mock("../threads/use-settled-threads-on-demand", () => ({
  useSettledThreadsOnDemand: () => ({ settledNotLoaded: false }),
}));
vi.mock("./thread-swipe-actions", () => ({
  SwipeableScrollGateProvider: (props: { children: ReactNode }) => <>{props.children}</>,
  useSwipeableScrollGate: () => ({ swipeEnabled: false, scrollGateHandlers: {} }),
}));
vi.mock("./MaterialFabScrollContext", () => ({
  useMaterialFabScroll: () => undefined,
}));
vi.mock("./HomeSelectionBar", () => ({
  HomeSelectionBar: () => null,
}));
vi.mock("./useBulkThreadActions", () => ({
  bulkThreadCapabilities: {},
  useBulkThreadActions: () => async () => [],
}));
vi.mock("../notifications/HomeNotificationsRow", () => ({
  HomeNotificationsRow: () => <span>row:notifications</span>,
}));
vi.mock("./HomeNeedsYouBlock", () => ({
  HomeNeedsYouBlock: (props: { targets: ReadonlyArray<{ environmentId: string }> }) => (
    <span>{`row:needs-you:${props.targets.map((target) => target.environmentId).join(",")}`}</span>
  ),
}));
vi.mock("../agents/HomeAgentsRow", () => ({
  HomeAgentsRow: () => <span>row:agents</span>,
}));
vi.mock("../director/HomeDirectorRow", () => ({
  HomeDirectorRow: () => <span>row:director</span>,
}));

import { HomeScreen } from "./HomeScreen";

const envId = EnvironmentId.make("home");

function workspaceState(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    isLoadingConnections: false,
    hasConnections: true,
    hasReadyEnvironment: true,
    hasConnectingEnvironment: false,
    connectingEnvironments: [],
    connectionState: "connected",
    connectionError: null,
    networkStatus: "online",
    hasLoadedShellSnapshot: true,
    hasPendingShellSnapshot: false,
    shellSnapshotError: null,
    ...overrides,
  };
}

const sampleProject: EnvironmentProject = {
  environmentId: envId,
  id: ProjectId.make("proj-1"),
  title: "Repo",
  workspaceRoot: "/workspace/repo",
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-10-24T10:00:00Z",
  updatedAt: "2026-10-24T10:00:00Z",
  scripts: [],
};

function baseProps(
  overrides: Partial<ComponentProps<typeof HomeScreen>> = {},
): ComponentProps<typeof HomeScreen> {
  return {
    sessionFilter: "all",
    hideAutomation: false,
    projects: [sampleProject],
    threads: [],
    pendingTasks: [],
    catalogState: workspaceState(),
    savedConnectionsById: {},
    environments: [{ environmentId: envId, label: "Home server", connectionState: "connected" }],
    searchQuery: "",
    selectedEnvironmentId: null,
    selectedProjectKey: null,
    projectSortOrder: "updated_at",
    projectGroupingMode: "repository",
    onSearchQueryChange: () => {},
    onEnvironmentChange: () => {},
    onProjectChange: () => {},
    onAddConnection: () => {},
    onScanConnection: () => {},
    onManageConnections: () => {},
    onOpenSettings: () => {},
    onStartNewTask: () => {},
    onSelectThread: () => {},
    onArchiveThread: () => {},
    onDeleteThread: () => {},
    onSettleThread: async () => true,
    onSnoozeThread: async () => true,
    onUnsnoozeThread: async () => true,
    onUnsettleThread: () => {},
    onPinThread: async () => true,
    onUnpinThread: async () => true,
    onSetThreadAutoSettle: async () => true,
    onMoveThread: async () => true,
    onRenameThread: () => {},
    onRegenerateThreadTitle: async () => true,
    onSelectPendingTask: () => {},
    onDeletePendingTask: () => {},
    onNewThreadOnBranch: () => {},
    onNewThreadInProject: () => {},
    ...overrides,
  };
}

let renderer: ReactTestRenderer | undefined;

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

const text = () =>
  renderer!.root
    .findAll((node) => typeof node.type === "string")
    .flatMap((node) => node.children.filter((child) => typeof child === "string"))
    .join(" ")
    .replace(/\s+/g, " ");

describe("HomeScreen zero-thread states", () => {
  it("keeps Needs You, Agents, and Director rows visible when a ready environment has zero threads", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await act(() => {
      renderer = create(<HomeScreen {...baseProps()} />);
    });

    const rendered = text();
    expect(rendered).toContain("row:notifications");
    expect(rendered).toContain("row:needs-you:home");
    expect(rendered).toContain("row:agents");
    expect(rendered).toContain("row:director");
    expect(rendered).toContain("empty:No threads yet");
  });

  it("keeps Needs You, Agents, and Director rows visible when a ready environment has zero projects", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await act(() => {
      renderer = create(<HomeScreen {...baseProps({ projects: [] })} />);
    });

    const rendered = text();
    expect(rendered).toContain("row:needs-you:home");
    expect(rendered).toContain("row:agents");
    expect(rendered).toContain("row:director");
    expect(rendered).toContain("empty:No projects found");
  });

  it.each([
    { loading: true, expected: "loading-spinner" },
    { loading: false, expected: "Manage Environments" },
  ])("keeps setup out of saved and loading states ($expected)", async ({ loading, expected }) => {
    await act(async () => {
      renderer = create(
        <HomeScreen
          {...baseProps({
            projects: [],
            catalogState: workspaceState({
              isLoadingConnections: loading,
              hasConnections: !loading,
              hasReadyEnvironment: false,
              connectionState: "offline",
              hasLoadedShellSnapshot: false,
            }),
          })}
        />,
      );
    });
    expect(text()).toContain(expected);
    expect(text()).not.toContain("setup");
  });

  it("shows the full-page setup empty state without agent rows when no environment is ready", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await act(() => {
      renderer = create(
        <HomeScreen
          {...baseProps({
            projects: [],
            environments: [],
            catalogState: workspaceState({
              hasConnections: false,
              hasReadyEnvironment: false,
              connectionState: "available",
              hasLoadedShellSnapshot: false,
            }),
          })}
        />,
      );
    });

    const rendered = text();
    expect(rendered).toContain("setup");
    expect(rendered).not.toContain("row:agents");
    expect(rendered).not.toContain("row:director");
  });
});
