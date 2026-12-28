import type { AgentTasksState } from "@t3tools/client-runtime/operations/agent-tasks";
import { EnvironmentId, RuntimeRequestId, type AgentTaskItem } from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { act, useEffect, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { HANDLED_SHOWN_MS } from "../home/home-needs-you";
import { mobileInboxStateStore } from "./inbox-state";
import { taskItem } from "./taskFixtures.test-support";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  expanded: true,
  savePreferences: vi.fn(),
  states: new Map<string, AgentTasksState | null>(),
  handlers: new Map<string, (result: string) => void>(),
  notNowHandlers: new Map<string, () => void>(),
  cardNowValues: [] as number[],
  appStateListener: null as ((state: string) => void) | null,
}));

vi.mock("react-native", () => ({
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
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      mocks.appStateListener = listener;
      return {
        remove: () => {
          if (mocks.appStateListener === listener) mocks.appStateListener = null;
        },
      };
    },
  },
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: mocks.navigate }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => AsyncResult.success({ homeNeedsYouExpanded: mocks.expanded }),
  useAtomSet: () => (patch: { homeNeedsYouExpanded?: boolean }) => {
    mocks.savePreferences(patch);
    if (typeof patch.homeNeedsYouExpanded === "boolean") {
      mocks.expanded = patch.homeNeedsYouExpanded;
    }
  },
}));
vi.mock("../../components/AppSymbol", () => ({
  SymbolView: () => null,
}));
vi.mock("../../components/AppText", () => ({
  AppText: (props: { children?: ReactNode; testID?: string }) => (
    <span data-testid={props.testID}>{props.children}</span>
  ),
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: "mobilePreferencesAtom",
  updateMobilePreferencesAtom: "updateMobilePreferencesAtom",
}));
vi.mock("../settings/components/SettingsSection", () => ({
  SettingsSection: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("./EnvironmentInboxSync", () => ({
  EnvironmentInboxSync: () => null,
}));
vi.mock("./EnvironmentTasksSource", () => ({
  EnvironmentTasksSource: (props: {
    environmentId: string;
    onChange: (environmentId: string, report: unknown) => void;
  }) => {
    const state = mocks.states.get(props.environmentId) ?? null;
    const { environmentId, onChange } = props;
    useEffect(() => {
      onChange(environmentId, {
        state,
        error: null,
        refresh: () => {},
        agentNames: new Map(),
      });
    }, [environmentId, onChange, state]);
    return null;
  },
}));
vi.mock("./TaskCard", () => ({
  TaskCard: (props: {
    row: { item: AgentTaskItem };
    now: number;
    result: string | null;
    onHandled: (result: string) => void;
    onNotNow?: () => void;
  }) => {
    mocks.cardNowValues.push(props.now);
    mocks.handlers.set(props.row.item.key, props.onHandled);
    if (props.onNotNow) mocks.notNowHandlers.set(props.row.item.key, props.onNotNow);
    return (
      <span>
        {`card:${props.row.item.title}`}
        {props.result ? ` =${props.result}` : ""}
      </span>
    );
  },
}));
vi.mock("./SecretAccessTaskCard", () => ({
  SecretAccessTaskCard: (props: { row: { item: AgentTaskItem }; result: string | null }) => (
    <span>{`secret:${props.row.item.title}${props.result ? ` =${props.result}` : ""}`}</span>
  ),
}));

import { HomeNeedsYouBlock } from "../home/HomeNeedsYouBlock";

const home = EnvironmentId.make("home");
let renderer: ReactTestRenderer | undefined;

function stateOf(items: ReadonlyArray<AgentTaskItem>): AgentTasksState {
  const pick = (section: AgentTaskItem["section"]) => items.filter((i) => i.section === section);
  return {
    items: new Map(items.map((item) => [item.key, item])),
    sections: {
      "needs-you": pick("needs-you"),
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
  mocks.navigate.mockReset();
  mocks.savePreferences.mockReset();
  mocks.expanded = true;
  mocks.states.clear();
  mocks.handlers.clear();
  mocks.notNowHandlers.clear();
  mocks.cardNowValues = [];
  mocks.appStateListener = null;
  mobileInboxStateStore.reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("HomeNeedsYouBlock", () => {
  it("shows collapsed category summary and See All even when <= 3 items exist", async () => {
    mocks.expanded = false;
    mocks.states.set(
      home,
      stateOf([
        taskItem({
          key: "a1",
          section: "needs-you",
          need: "approval",
          title: "Approve migration",
        }),
        taskItem({
          key: "a2",
          section: "needs-you",
          need: "approval",
          title: "Approve deploy",
        }),
        taskItem({
          key: "q1",
          section: "needs-you",
          need: "input",
          title: "Pick target branch",
        }),
      ]),
    );

    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await act(() => {
      renderer = create(<HomeNeedsYouBlock targets={[{ environmentId: home, label: "Home" }]} />);
    });

    expect(text()).toContain("Needs you \u00b7 3");
    expect(text()).toContain("2 approvals \u00b7 1 question");
    expect(text()).toContain("See All");
    expect(text()).not.toContain("card:Approve migration");

    // Tapping See All navigates straight to Tasks without expanding first.
    const seeAll = renderer!.root.find(
      (node) => node.type === "button" && node.props["data-testid"] === "home-needs-you-see-all",
    );
    await act(async () => seeAll.props.onClick());
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith("Tasks");
  });

  it("hides See All when expanded with <= 3 items, and hides cards put off via Not Now", async () => {
    mocks.expanded = true;
    mocks.states.set(
      home,
      stateOf([
        taskItem({
          key: "thread:one",
          section: "needs-you",
          need: "approval",
          title: "Approve migration",
          request: {
            id: RuntimeRequestId.make("r1"),
            kind: "command",
            createdAt: "2026-10-24T11:00:00Z",
            respondable: true,
            detail: "pnpm migrate",
          },
        }),
      ]),
    );

    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await act(() => {
      renderer = create(<HomeNeedsYouBlock targets={[{ environmentId: home, label: "Home" }]} />);
    });

    expect(text()).toContain("card:Approve migration");
    expect(
      renderer!.root.findAll(
        (node) => node.type === "button" && node.props["data-testid"] === "home-needs-you-see-all",
      ),
    ).toHaveLength(0);

    // Putting off the only Needs you card removes the block completely from Home.
    await act(async () => mocks.notNowHandlers.get("thread:one")!());
    expect(text()).toBe("");
  });

  it("refreshes timestamp on AppState foreground resume and expires handled results after 10 minutes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-22T12:00:00.000Z"));
    mocks.expanded = true;
    mocks.states.set(
      home,
      stateOf([
        taskItem({
          key: "thread:handled",
          section: "needs-you",
          need: "approval",
          title: "Push tag",
        }),
      ]),
    );

    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await act(() => {
      renderer = create(<HomeNeedsYouBlock targets={[{ environmentId: home, label: "Home" }]} />);
    });

    await act(async () => mocks.handlers.get("thread:handled")!("Approved"));
    expect(text()).toContain("card:Push tag =Approved");

    // Simulate phone sleeping past HANDLED_SHOWN_MS without interval ticks, then resuming to active.
    vi.setSystemTime(new Date(Date.parse("2026-11-22T12:00:00.000Z") + HANDLED_SHOWN_MS + 1_000));
    await act(async () => {
      mocks.appStateListener?.("active");
    });

    expect(text()).toContain("card:Push tag");
    expect(text()).not.toContain("=Approved");
  });
});
