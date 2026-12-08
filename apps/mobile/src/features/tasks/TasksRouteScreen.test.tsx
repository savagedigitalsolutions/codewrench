import type { AgentTasksState } from "@t3tools/client-runtime/operations/agent-tasks";
import type { AgentTaskItem } from "@t3tools/contracts";
import { act, useEffect, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { taskItem } from "./taskFixtures.test-support";

const env = vi.hoisted(() => ({
  targets: [] as Array<{ environmentId: string; label: string }>,
  states: new Map<string, unknown>(),
  limits: [] as number[],
  navigate: vi.fn(),
  handlers: new Map<string, (result: string) => void>(),
}));

vi.mock("react-native", () => ({
  View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  Text: "span",
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: env.navigate }),
  useFocusEffect: (effect: () => () => void) => useEffect(effect, [effect]),
}));
vi.mock("../../components/AppText", () => ({
  AppText: (props: { children: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../../components/ScreenScrollView", () => ({
  ScreenScrollView: (props: { children: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../settings/components/ActionButton", () => ({
  ActionButton: (props: { label: string; onPress: () => void }) => (
    <button onClick={props.onPress}>{props.label}</button>
  ),
}));
vi.mock("../settings/components/SettingsEnvironmentFilterHeader", () => ({
  AndroidSettingsEnvironmentFilter: () => null,
  SettingsEnvironmentFilterHeader: () => null,
}));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: (props: { title: string; children: ReactNode }) => (
    <section aria-label={props.title}>{props.children}</section>
  ),
}));
vi.mock("../settings/components/SettingsSection", () => ({
  SettingsSection: (props: { children: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../settings/settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    selectedTargets: env.targets,
    availableTargets: env.targets,
  }),
}));
vi.mock("./SecretAccessTaskCard", () => ({
  SecretAccessTaskCard: (props: {
    row: { item: AgentTaskItem; environmentLabel: string | null };
    result: string | null;
    onHandled: (result: string) => void;
  }) => {
    env.handlers.set(`secret:${props.row.item.section}:${props.row.item.key}`, props.onHandled);
    return (
      <span>
        {`secretCard:${props.row.item.title}`}
        {props.result ? ` =${props.result}` : ""}
      </span>
    );
  },
}));
vi.mock("./TaskCard", () => ({
  TaskCard: (props: {
    row: { item: AgentTaskItem; environmentLabel: string | null };
    result: string | null;
    onHandled: (result: string) => void;
  }) => {
    env.handlers.set(`${props.row.item.section}:${props.row.item.key}`, props.onHandled);
    return (
      <span>
        {`card:${props.row.item.title}`}
        {props.row.environmentLabel ? ` @${props.row.environmentLabel}` : ""}
        {props.result ? ` =${props.result}` : ""}
      </span>
    );
  },
}));
vi.mock("./EnvironmentTasksSource", () => ({
  EnvironmentTasksSource: (props: {
    environmentId: string;
    completedLimit: number;
    onChange: (environmentId: string, report: unknown) => void;
  }) => {
    const state = env.states.get(props.environmentId) ?? null;
    env.limits.push(props.completedLimit);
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

import { TasksRouteScreen } from "./TasksRouteScreen";

let renderer: ReactTestRenderer | undefined;

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  env.targets = [];
  env.states.clear();
  env.limits = [];
  env.handlers.clear();
  vi.unstubAllGlobals();
});

function stateOf(items: ReadonlyArray<AgentTaskItem>, completedTotal = 0): AgentTasksState {
  const pick = (section: AgentTaskItem["section"]) => items.filter((i) => i.section === section);
  return {
    items: new Map(items.map((item) => [item.key, item])),
    sections: {
      "needs-you": pick("needs-you"),
      working: pick("working"),
      ready: pick("ready"),
      scheduled: pick("scheduled"),
      completed: pick("completed"),
    },
    completedTotal,
  };
}

const text = () =>
  renderer!.root
    .findAll((node) => typeof node.type === "string")
    .flatMap((node) => node.children.filter((child) => typeof child === "string"))
    .join(" ")
    .replace(/\s+/g, " ");

async function render() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await act(() => {
    renderer = create(<TasksRouteScreen />);
  });
}

it("shows the five sections with the web headline, across machines", async () => {
  env.targets = [
    { environmentId: "home", label: "Home server" },
    { environmentId: "laptop", label: "Laptop" },
  ];
  env.states.set(
    "home",
    stateOf([
      taskItem({ key: "approval", section: "needs-you", need: "approval", title: "Push the fix" }),
      taskItem({ key: "w1", title: "Write tests" }),
    ]),
  );
  env.states.set("laptop", stateOf([taskItem({ key: "w2", title: "Build the app" })]));
  await render();
  expect(text()).toContain("2 things in progress and 1 that needs you");
  expect(text()).toContain("Needs you · 1");
  expect(text()).toContain("card:Push the fix @Home server");
  expect(text()).toContain("card:Build the app @Laptop");
  expect(text()).toContain("Ready for your OK · 0");
  expect(text()).toContain("Finished work waits here until you mark it complete.");
  expect(text()).toContain("Nothing is scheduled.");
  expect(text()).not.toContain("Show Older");
});

it("keeps a card's result in place after the work moves on", async () => {
  env.targets = [{ environmentId: "home", label: "Home server" }];
  env.states.set(
    "home",
    stateOf([
      taskItem({ key: "approval", section: "needs-you", need: "approval", title: "Push the fix" }),
    ]),
  );
  await render();
  await act(async () => env.handlers.get("needs-you:approval")!("Approved"));
  expect(text()).toContain("card:Push the fix =Approved");
  env.states.set("home", stateOf([]));
  await act(() => renderer!.update(<TasksRouteScreen />));
  expect(text()).toContain("card:Push the fix =Approved");
  expect(text()).toContain("Nothing in progress and nothing that needs you");
});

it("pages Completed and says when nothing is connected", async () => {
  env.targets = [{ environmentId: "home", label: "Home server" }];
  env.states.set(
    "home",
    stateOf(
      [
        taskItem({
          key: "done",
          section: "completed",
          title: "Old work",
          completion: { kind: "thread", id: "t1", completedAt: "2026-10-23T10:00:00Z" },
        }),
      ],
      25,
    ),
  );
  await render();
  expect(text()).toContain("Completed · 25");
  await act(async () =>
    renderer!.root
      .find((node) => node.type === "button" && node.children.includes("Show Older"))
      .props.onClick(),
  );
  expect(env.limits.at(-1)).toBe(20);

  await act(() => renderer!.unmount());
  env.targets = [];
  await render();
  expect(text()).toContain("Connect to your agent workspace to see tasks.");
});

it("shows a task that moved on after you acted as new work, once", async () => {
  env.targets = [{ environmentId: "home", label: "Home server" }];
  const running = taskItem({ key: "thread:t1", title: "Write tests" });
  env.states.set("home", stateOf([running]));
  await render();
  await act(async () => env.handlers.get("working:thread:t1")!("Stopped"));
  expect(text()).toContain("card:Write tests =Stopped");
  // Stopped work waits for your OK under the same key.
  env.states.set(
    "home",
    stateOf([
      {
        ...running,
        section: "ready",
        completion: { kind: "thread", id: "t1", completedAt: null },
      },
    ]),
  );
  await act(() => renderer!.update(<TasksRouteScreen />));
  expect(text()).toContain("Working · 0");
  expect(text()).toContain("No agent is working right now.");
  expect(text().match(/card:Write tests/g)).toHaveLength(1);
  expect(text()).not.toContain("=Stopped");
});

it("renders SecretAccessTaskCard for saved-key secret approvals instead of TaskCard", async () => {
  env.targets = [{ environmentId: "home", label: "Home server" }];
  env.states.set(
    "home",
    stateOf([
      taskItem({
        key: "secret:1",
        section: "needs-you",
        need: "approval",
        title: "Use Deploy Key",
        access: {
          kind: "secret",
          requestId: "req-secret",
          service: "Deploy Key",
          url: null,
          amountUsd: null,
          reason: "Publish release",
        },
      }),
    ]),
  );
  await render();
  expect(text()).toContain("secretCard:Use Deploy Key");
  expect(text()).not.toContain("card:Use Deploy Key");
});
