import { notNowKey, type AgentTasksState } from "@t3tools/client-runtime/operations/agent-tasks";
import { EnvironmentId, RuntimeRequestId, type AgentTaskItem } from "@t3tools/contracts";
import { act, useEffect, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { mobileInboxStateStore } from "../tasks/inbox-state";
import { taskItem } from "../tasks/taskFixtures.test-support";

const mocks = vi.hoisted(() => ({
  states: new Map<string, AgentTasksState | null>(),
  sourceCalls: [] as Array<{
    environmentId: string;
    completedLimit: number;
    sections?: ReadonlyArray<string>;
    withAgentNames: boolean;
  }>,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: (props: { children?: ReactNode; testID?: string }) => (
    <div data-testid={props.testID}>{props.children}</div>
  ),
  Pressable: (props: {
    children?: ReactNode;
    testID?: string;
    accessibilityLabel?: string;
    onPress?: () => void;
  }) => (
    <button
      data-testid={props.testID}
      aria-label={props.accessibilityLabel}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
}));
vi.mock("../../components/AppSymbol", () => ({
  SymbolView: () => null,
}));
vi.mock("../../components/AppText", () => ({
  AppText: (props: { children?: ReactNode; testID?: string }) => (
    <span data-testid={props.testID}>{props.children}</span>
  ),
}));
vi.mock("../tasks/EnvironmentInboxSync", () => ({
  EnvironmentInboxSync: () => null,
}));
vi.mock("../tasks/EnvironmentTasksSource", () => ({
  EnvironmentTasksSource: (props: {
    environmentId: string;
    completedLimit: number;
    sections?: ReadonlyArray<string>;
    withAgentNames: boolean;
    onChange: (environmentId: string, report: unknown) => void;
  }) => {
    const state = mocks.states.get(props.environmentId) ?? null;
    const { environmentId, completedLimit, sections, withAgentNames, onChange } = props;
    useEffect(() => {
      mocks.sourceCalls.push({ environmentId, completedLimit, sections, withAgentNames });
      onChange(environmentId, {
        state,
        error: null,
        refresh: () => {},
        agentNames: new Map(),
      });
    }, [completedLimit, environmentId, onChange, sections, state, withAgentNames]);
    return null;
  },
}));

import { SidebarNeedsYouBanner } from "./SidebarNeedsYouBanner";

const localEnv = EnvironmentId.make("env-local");
const remoteEnv = EnvironmentId.make("env-remote");
let renderer: ReactTestRenderer | undefined;

function stateOf(items: ReadonlyArray<AgentTaskItem>): AgentTasksState {
  return {
    items: new Map(items.map((item) => [item.key, item])),
    sections: {
      "needs-you": items.filter((item) => item.section === "needs-you"),
      working: [],
      ready: [],
      scheduled: [],
      completed: [],
    },
    completedTotal: 0,
  };
}

const text = () =>
  renderer!.root
    .findAll((node) => typeof node.type === "string")
    .flatMap((node) => node.children.filter((child) => typeof child === "string"))
    .join(" ")
    .replace(/\s+/g, " ");

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  mocks.states.clear();
  mocks.sourceCalls.length = 0;
  mobileInboxStateStore.reset();
  vi.unstubAllGlobals();
});

describe("SidebarNeedsYouBanner", () => {
  it("renders nothing visible when 0 items need attention or when all items are put off via Not now", async () => {
    const deferred = taskItem({
      key: "thread:deferred",
      section: "needs-you",
      title: "Put off approval",
      need: "approval",
      request: {
        id: RuntimeRequestId.make("req-deferred"),
        kind: "command",
        createdAt: "2026-04-12T11:55:00.000Z",
        respondable: true,
        detail: "pnpm build",
      },
    });
    mocks.states.set(localEnv, stateOf([]));
    mocks.states.set(remoteEnv, stateOf([deferred]));
    mobileInboxStateStore.putNotNow(remoteEnv, notNowKey(deferred));

    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await act(() => {
      renderer = create(
        <SidebarNeedsYouBanner
          targets={[
            { environmentId: localEnv, label: "MacBook" },
            { environmentId: remoteEnv, label: "Cloud VM" },
          ]}
          onOpenTasks={vi.fn()}
        />,
      );
    });

    expect(renderer!.toJSON()).toBeNull();
  });

  it("renders the merged Needs you count and summary breakdown across environments and invokes onOpenTasks when pressed", async () => {
    const localApproval = taskItem({
      key: "thread:local-1",
      section: "needs-you",
      title: "Approve migration",
      need: "approval",
      request: {
        id: RuntimeRequestId.make("req-1"),
        kind: "command",
        createdAt: "2026-04-12T11:55:00.000Z",
        respondable: true,
        detail: "pnpm db:migrate",
      },
    });
    const remoteQuestion = taskItem({
      key: "thread:remote-1",
      section: "needs-you",
      title: "Pick deployment region",
      need: "input",
      request: {
        id: RuntimeRequestId.make("req-2"),
        kind: "user-input",
        createdAt: "2026-04-12T11:58:00.000Z",
        respondable: true,
        detail: null,
      },
    });
    mocks.states.set(localEnv, stateOf([localApproval]));
    mocks.states.set(remoteEnv, stateOf([remoteQuestion]));

    const onOpenTasks = vi.fn();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await act(() => {
      renderer = create(
        <SidebarNeedsYouBanner
          targets={[
            { environmentId: localEnv, label: "MacBook" },
            { environmentId: remoteEnv, label: "Cloud VM" },
          ]}
          onOpenTasks={onOpenTasks}
        />,
      );
    });

    expect(mocks.sourceCalls).toEqual([
      {
        environmentId: localEnv,
        completedLimit: 1,
        sections: ["needs-you"],
        withAgentNames: false,
      },
      {
        environmentId: remoteEnv,
        completedLimit: 1,
        sections: ["needs-you"],
        withAgentNames: false,
      },
    ]);

    expect(text()).toContain("Needs you · 2");
    expect(text()).toContain("1 approval · 1 question");

    const banner = renderer!.root.find(
      (node) => node.type === "button" && node.props["data-testid"] === "sidebar-needs-you-banner",
    );
    expect(banner.props["aria-label"]).toBe("Needs you, 2, 1 approval · 1 question");

    await act(async () => banner.props.onClick());
    expect(onOpenTasks).toHaveBeenCalledTimes(1);

    // Putting off one item updates the live count and summary immediately.
    await act(async () => {
      mobileInboxStateStore.putNotNow(localEnv, notNowKey(localApproval));
    });
    expect(text()).toContain("Needs you · 1");
    expect(text()).toContain("1 question");
  });
});
