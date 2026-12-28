import { useEffect } from "react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

import type { ScreenHeaderMenu, ScreenHeaderMenuItem } from "../../components/ScreenHeader.types";
import { makeThreadShellFixture } from "../../test-fixtures";
import {
  useThreadGitMenuDefinition,
  useThreadToolsMenu,
  type ThreadGitMenuProps,
} from "./ThreadGitControls.shared";

const mocks = vi.hoisted(() => ({
  capabilities: {
    threadSettlement: true,
    threadSnooze: true,
    threadPinning: true,
  } as {
    threadSettlement?: boolean;
    threadSnooze?: boolean;
    threadPinning?: boolean;
  },
  thread: null as ReturnType<typeof makeThreadShellFixture> | null,
  projection: null as {
    plans: Array<{ id: string; kind: string; markdown: string }>;
    timeline: [];
  } | null,
  voice: false,
  startCall: vi.fn(),
  navigate: vi.fn(),
  alert: vi.fn(),
}));

vi.mock("../voice/mobileDirectorCallContext", () => ({
  useMobileDirectorCall: () => ({ active: false, startCall: mocks.startCall }),
}));
vi.mock("react-native", () => ({
  Alert: { alert: mocks.alert },
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: mocks.navigate }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => (mocks.thread ? [mocks.thread] : []),
}));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => ({
    environment: { capabilities: { ...mocks.capabilities, director2Settings: true } },
    settings: { director2: { enabled: true, voiceDirectorCall: mocks.voice } },
  }),
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: () => "shells-atom",
  threadEnvironment: {
    gitRunStackedAction: "gitRunStackedAction",
    gitPull: "gitPull",
    interruptTurn: "interruptTurn",
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => vi.fn(async () => ({ _tag: "Success", value: null })),
}));
vi.mock("../../state/use-thread-detail", () => ({
  useThreadProjection: () => ({ projection: mocks.projection }),
}));
vi.mock("../agent-awareness/threadMute", () => ({
  useThreadMuted: () => false,
  useToggleThreadMute: () => vi.fn(),
}));
vi.mock("../home/useThreadReadAction", () => ({
  useThreadReadAction: () => ({ supported: false, label: "", isUnread: false, onPress: vi.fn() }),
}));
vi.mock("../home/useThreadListActions", () => ({
  useThreadListActions: () => ({
    settle: vi.fn(),
    snooze: vi.fn(),
    pin: vi.fn(),
  }),
}));
vi.mock("../../components/nativeHeaderMenu.ios", () => ({
  createNativeHeaderMenu: () => ({}),
}));
vi.mock("../../native/StackHeader", () => ({
  NativeHeaderToolbar: () => null,
}));
vi.mock("../../lib/openExternalUrl", () => ({
  tryOpenExternalUrl: vi.fn(),
}));
vi.mock("./ThreadPlanCard", () => ({
  openThreadPlan: vi.fn(),
}));

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");

let latestToolsMenu: ScreenHeaderMenu | null = null;
let latestGitMenu: ScreenHeaderMenu | null = null;
let renderer: ReactTestRenderer | undefined;

function Harness(props: {
  onMergeBack?: () => void;
  onCapture: (gitMenu: ScreenHeaderMenu | null, toolsMenu: ScreenHeaderMenu) => void;
}) {
  const baseGitProps: ThreadGitMenuProps = {
    environmentId,
    threadId,
    currentBranch: "feature/mobile-p0",
    gitStatus: {
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "feature/mobile-p0",
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: true,
      aheadCount: 1,
      behindCount: 0,
      pr: null,
    },
    gitOperationLabel: null,
    onMergeBack: props.onMergeBack,
    onPull: async () => {},
    onRunAction: async () => null,
  };
  const gitMenu = useThreadGitMenuDefinition(baseGitProps);
  const toolsMenu = useThreadToolsMenu({
    ...baseGitProps,
    canOpenTerminal: false,
    canOpenFiles: false,
    projectScripts: [],
    terminalSessions: [],
    onOpenTerminal: vi.fn(),
    onOpenNewTerminal: vi.fn(),
    onRunProjectScript: async () => {},
  });
  const { onCapture } = props;
  useEffect(() => {
    onCapture(gitMenu, toolsMenu);
  }, [gitMenu, onCapture, toolsMenu]);
  return null;
}

function collectIds(items: ReadonlyArray<ScreenHeaderMenuItem>): string[] {
  return items.flatMap((item) =>
    "items" in item ? [item.id, ...collectIds(item.items)] : [item.id],
  );
}

function findItem(
  items: ReadonlyArray<ScreenHeaderMenuItem>,
  id: string,
): ScreenHeaderMenuItem | undefined {
  for (const item of items) {
    if (item.id === id) return item;
    if ("items" in item) {
      const nested = findItem(item.items, id);
      if (nested) return nested;
    }
  }
  return undefined;
}

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  latestToolsMenu = null;
  latestGitMenu = null;
  mocks.voice = false;
  mocks.thread = null;
  mocks.projection = null;
  mocks.capabilities = {
    threadSettlement: true,
    threadSnooze: true,
    threadPinning: true,
  };
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("wires onMergeBack into both standalone Git menu and Tools Git submenu", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.thread = makeThreadShellFixture({ environmentId, id: threadId });
  const onMergeBack = vi.fn();

  await act(() => {
    renderer = create(
      <Harness
        onMergeBack={onMergeBack}
        onCapture={(gitMenu, toolsMenu) => {
          latestGitMenu = gitMenu;
          latestToolsMenu = toolsMenu;
        }}
      />,
    );
  });

  const standaloneItem = findItem(latestGitMenu!.items, "git-merge-back");
  const submenuItem = findItem(latestToolsMenu!.items, "git-merge-back");
  expect(standaloneItem).toBeDefined();
  expect(submenuItem).toBeDefined();
  if (standaloneItem && "onPress" in standaloneItem) standaloneItem.onPress();
  if (submenuItem && "onPress" in submenuItem) submenuItem.onPress();
  expect(onMergeBack).toHaveBeenCalledTimes(2);

  // Omitted when onMergeBack is undefined
  await act(() => {
    renderer!.update(
      <Harness
        onMergeBack={undefined}
        onCapture={(gitMenu, toolsMenu) => {
          latestGitMenu = gitMenu;
          latestToolsMenu = toolsMenu;
        }}
      />,
    );
  });
  expect(findItem(latestGitMenu!.items, "git-merge-back")).toBeUndefined();
  expect(findItem(latestToolsMenu!.items, "git-merge-back")).toBeUndefined();
});

it("gates settle, snooze, and pin actions behind server capabilities", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.thread = makeThreadShellFixture({ environmentId, id: threadId });
  mocks.capabilities = {
    threadSettlement: false,
    threadSnooze: false,
    threadPinning: false,
  };

  await act(() => {
    renderer = create(
      <Harness
        onCapture={(gitMenu, toolsMenu) => {
          latestGitMenu = gitMenu;
          latestToolsMenu = toolsMenu;
        }}
      />,
    );
  });

  const ids = collectIds(latestToolsMenu!.items);
  expect(ids).not.toContain("settle");
  expect(ids).not.toContain("snooze");
  expect(ids).not.toContain("pin");

  // Re-enable capabilities and verify actions appear
  mocks.capabilities = {
    threadSettlement: true,
    threadSnooze: true,
    threadPinning: true,
  };
  await act(() => {
    renderer!.update(
      <Harness
        onCapture={(gitMenu, toolsMenu) => {
          latestGitMenu = gitMenu;
          latestToolsMenu = toolsMenu;
        }}
      />,
    );
  });
  const enabledIds = collectIds(latestToolsMenu!.items);
  expect(enabledIds).toContain("settle");
  expect(enabledIds).toContain("snooze");
  expect(enabledIds).toContain("pin");
});

it("hides View Latest Plan when no proposed plan exists and shows it when available", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.thread = makeThreadShellFixture({
    environmentId,
    id: threadId,
    hasActionableProposedPlan: false,
  });
  mocks.projection = { plans: [], timeline: [] };

  await act(() => {
    renderer = create(
      <Harness
        onCapture={(gitMenu, toolsMenu) => {
          latestGitMenu = gitMenu;
          latestToolsMenu = toolsMenu;
        }}
      />,
    );
  });
  expect(findItem(latestToolsMenu!.items, "plan")).toBeUndefined();

  // Available via thread shell flag
  mocks.thread = makeThreadShellFixture({
    environmentId,
    id: threadId,
    hasActionableProposedPlan: true,
  });
  await act(() => {
    renderer!.update(
      <Harness
        onCapture={(gitMenu, toolsMenu) => {
          latestGitMenu = gitMenu;
          latestToolsMenu = toolsMenu;
        }}
      />,
    );
  });
  expect(findItem(latestToolsMenu!.items, "plan")).toBeDefined();
});

it.each([true, false])(
  "limits Director context to session metadata when voice is enabled (%s)",
  async (enabled) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mocks.voice = enabled;
    mocks.thread = makeThreadShellFixture({ environmentId, id: threadId, title: "Rollout review" });
    mocks.projection = {
      plans: [{ id: "p", kind: "proposed", markdown: "sensitive transcript" }],
      timeline: [],
    };
    await act(() => {
      renderer = create(
        <Harness
          onCapture={(_, menu) => {
            latestToolsMenu = menu;
          }}
        />,
      );
    });
    const action = findItem(latestToolsMenu!.items, "ask-director");
    if (!enabled) {
      expect(action).toBeUndefined();
      return;
    }
    if (action && "onPress" in action) action.onPress();
    expect(mocks.startCall).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId,
        initialPrompt: expect.stringContaining("Rollout review"),
      }),
    );
    expect(mocks.startCall.mock.calls[0]?.[0].initialPrompt).not.toContain("sensitive transcript");
  },
);
