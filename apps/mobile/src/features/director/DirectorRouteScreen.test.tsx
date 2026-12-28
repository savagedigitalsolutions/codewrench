import { createVoiceMeter } from "@t3tools/client-runtime/voice-conversation/meter";
import {
  ThreadId,
  type DirectorBoard,
  type DirectorInitiativeId,
  type DirectorItemId,
} from "@t3tools/contracts";
import { makeBoard, makeInitiative, makeItem } from "@t3tools/shared/director2Fixtures";
import { act, createElement, useEffect, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const env = vi.hoisted(() => ({
  targets: [] as Array<Record<string, unknown>>,
  available: [] as Array<Record<string, unknown>>,
  board: null as unknown,
  error: null as string | null,
  retry: vi.fn(),
  run: vi.fn(async (): Promise<unknown> => ({ initiativeId: null, itemId: null, board: null })),
  navigate: vi.fn(),
  aside: new Set<string>(),
  tasks: null as unknown,
  tasksError: null as string | null,
  setNotNow: vi.fn(),
}));

vi.mock("react-native", () => ({
  KeyboardAvoidingView: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  Platform: { OS: "ios" },
  Modal: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  Text: "span",
  ScrollView: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  Pressable: (props: { children: ReactNode; onPress: () => void; accessibilityLabel?: string }) =>
    createElement(
      "button",
      { "aria-label": props.accessibilityLabel, onClick: props.onPress },
      props.children,
    ),
  TextInput: (props: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (text: string) => void;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      value={props.value}
      onChange={(event) => props.onChangeText(event.target.value)}
    />
  ),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: env.navigate }) }));
vi.mock("../voice/DirectorVoiceOrb", () => ({
  DirectorVoiceOrb: () => createElement("div", { "data-testid": "director-orb" }),
  DirectorMiniEqualizer: () => createElement("div", { "data-testid": "director-eq" }),
}));
vi.mock("../../components/AppText", () => ({
  AppText: (props: { children: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../../components/ScreenScrollView", () => ({
  ScreenScrollView: (props: { children: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../../components/SegmentedControl", () => ({
  SegmentedControl: (props: {
    options: ReadonlyArray<{ value: string; label: string }>;
    onSelect: (value: string) => void;
  }) => (
    <div>
      {props.options.map((option) =>
        createElement(
          "button",
          {
            key: option.value,
            "aria-label": `tab:${option.label}`,
            onClick: () => props.onSelect(option.value),
          },
          option.label,
        ),
      )}
    </div>
  ),
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: env.available }),
}));
vi.mock("../../state/agent-board", () => ({
  useAgentBoard: () => ({ entries: [], loaded: true }),
}));
vi.mock("../settings/AgentAvatar", () => ({ AgentAvatar: () => null }));
vi.mock("../settings/components/ActionButton", () => ({
  ActionButton: (props: { label: string; accessibilityLabel?: string; onPress: () => void }) =>
    createElement(
      "button",
      { "aria-label": props.accessibilityLabel ?? props.label, onClick: props.onPress },
      props.label,
    ),
}));
vi.mock("../settings/components/SettingsEnvironmentFilterHeader", () => ({
  AndroidSettingsEnvironmentFilter: () => null,
  SettingsEnvironmentFilterHeader: () => null,
}));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: (props: { children: ReactNode }) => <section>{props.children}</section>,
}));
vi.mock("../settings/components/SettingsSection", () => ({
  SettingsSection: (props: { children: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../settings/settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    selectedTargets: env.targets,
    availableTargets: env.available,
  }),
}));
vi.mock("../tasks/TaskCard", () => ({
  TaskCard: (props: { row: { item: { title: string } } }) => (
    <span>{`task:${props.row.item.title}`}</span>
  ),
}));
vi.mock("../tasks/EnvironmentTasksSource", () => ({
  EnvironmentTasksSource: (props: {
    environmentId: string;
    onChange: (environmentId: string, report: unknown) => void;
  }) => {
    const { environmentId, onChange } = props;
    const { tasks: state, tasksError: error } = env;
    useEffect(() => {
      onChange(environmentId, {
        state,
        error,
        unsupported: false,
        refresh: () => {},
        agentNames: new Map(),
      });
    }, [environmentId, error, onChange, state]);
    return null;
  },
}));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/GlassSurface", () => ({ GlassSurface: "section" }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "light" }),
}));
vi.mock("./SessionsView", () => ({ SessionsView: () => <span>Sessions List</span> }));
vi.mock("./useTodayTasks", () => ({
  useTodayTasks: (_id: string, tasks = []) => ({
    tasks,
    approvals: [],
    error: null,
    refresh: vi.fn(),
  }),
  otherDecisionHiddenKey: () => null,
}));
vi.mock("./CalmOtherDecision", () => ({
  CalmOtherDecision: (props: { source: { task?: { title: string }; pr?: { title: string } } }) => (
    <span>{props.source.task?.title ?? props.source.pr?.title}</span>
  ),
}));
vi.mock("./DirectorItemCard", () => ({
  DirectorItemCard: (props: { item: { title: string }; suggestion: { aside: boolean } | null }) => (
    <span>{`card:${props.item.title}${props.suggestion ? (props.suggestion.aside ? " (aside)" : " (suggestion)") : ""}`}</span>
  ),
}));
vi.mock("./CompanyFilter", () => ({
  CompanyFilter: () => null,
  useDirectorCompany: () => "All",
  useSetDirectorCompany: () => vi.fn(),
}));
vi.mock("./ItemTranscript", () => ({ ItemTranscript: () => null }));
vi.mock("./useDirector", () => ({
  useDirectorBoard: () => ({
    board: env.board,
    loading: env.board === null && env.error === null,
    error: env.error,
    retry: env.retry,
  }),
  useDirectorCommand: () => ({ run: env.run, pending: null, notice: null }),
  useDirectorDeviceState: () => ({
    aside: env.aside,
    voiceDone: new Set(),
    notNow: new Set(),
    notNowEntries: [],
    setNotNow: env.setNotNow,
    putAside: vi.fn(),
    bringBack: vi.fn(),
    markVoiceAskDone: vi.fn(),
    closeStopped: vi.fn(),
  }),
  useNow: () => Date.parse("2026-10-30T10:00:00.000Z"),
}));

import { suggestionKey } from "@t3tools/shared/director2Board";
import { taskItem } from "../tasks/taskFixtures.test-support";
import { DirectorCountSource, HomeDirectorRow } from "./HomeDirectorRow";
import {
  MobileDirectorCallContext,
  type MobileDirectorCallContextValue,
} from "../voice/mobileDirectorCallContext";
import { extractDirectorNotificationTarget } from "../agent-awareness/notificationPayload";
import { DirectorRouteScreen } from "./DirectorRouteScreen";

const target = (enabled: boolean) => ({
  environmentId: "home",
  label: "Home",
  connection: { phase: "connected" },
  serverConfig: {
    environment: { capabilities: { director2Settings: true } },
    settings: { director2: { enabled } },
  },
});

let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  env.targets = [];
  env.available = [];
  env.board = null;
  env.error = null;
  env.aside = new Set();
  env.tasks = null;
  env.tasksError = null;
  env.retry.mockClear();
  env.run.mockClear();
  env.navigate.mockClear();
  vi.unstubAllGlobals();
});

async function render(
  options: { board?: DirectorBoard | null; error?: string; enabled?: boolean } = {},
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  env.targets = [target(options.enabled ?? true)];
  env.available = env.targets;
  env.board = options.board ?? null;
  env.error = options.error ?? null;
  await act(() => {
    renderer = create(<DirectorRouteScreen />);
  });
}

const text = () =>
  renderer!.root
    .findAll((node) => typeof node.type === "string")
    .flatMap((node) => node.children.filter((child) => typeof child === "string"))
    .join(" ")
    .replace(/\s+/g, " ");
const press = (label: string) =>
  act(async () =>
    renderer!.root
      .find((node) => node.type === "button" && node.props["aria-label"] === label)
      .props.onClick(),
  );

const itemId = (id: string) => id as DirectorItemId;

describe("Director Notification Continuity", () => {
  const link = extractDirectorNotificationTarget({
    notification: {
      request: {
        content: { data: { deepLink: "/director/today?environmentId=home&decisionKey=q" } },
      },
    },
  })!;
  const question = makeItem({
    id: itemId("q"),
    title: "Choose a Cover",
    question: "Which cover?",
    state: "needs_owner",
    threadId: ThreadId.make("cover"),
  });
  it("shows the exact recommendation and supporting checks on Home before submitting only once", async () => {
    await render({
      board: makeBoard({
        items: [
          {
            ...question,
            directorRecommendation: "Choose the lighter cover.",
            directorChecked: "The darker one failed the contrast test.",
          },
        ],
      }),
    });
    const session = { drafts: new Map<string, string>(), submitted: new Set<string>() };
    await act(() =>
      renderer!.update(
        <DirectorCountSource
          environmentId={"home" as never}
          olderAfterDays={undefined}
          session={session}
          onChange={() => {}}
        />,
      ),
    );
    await press("Answer, Choose a Cover");
    expect(text()).toContain("Choose the lighter cover.");
    expect(text()).toContain("The darker one failed the contrast test.");
    expect(env.run).not.toHaveBeenCalled();
    const input = renderer!.root.find(
      (node) => node.type === "input" && node.props["aria-label"] === "Your Answer",
    );
    await act(() => input.props.onChange({ target: { value: "The light cover" } }));
    await press("Answer and Continue");
    expect(env.run).toHaveBeenCalledWith(
      expect.objectContaining({ _tag: "item.answer", itemId: "q", note: "The light cover" }),
      expect.anything(),
    );
    expect(env.run).toHaveBeenCalledTimes(1);
    expect(session.submitted.size).toBe(1);
  });
  async function update(nonce = 1) {
    await act(() =>
      renderer!.update(
        <DirectorRouteScreen
          focusEnvironmentId={link.environmentId}
          focusDecisionKey={link.focusDecisionKey}
          focusNonce={nonce}
        />,
      ),
    );
  }
  it("opens evidence on the right server after reconnect and keeps the unsent answer", async () => {
    await render({ board: makeBoard({ items: [question] }) });
    env.targets = [{ ...target(true), environmentId: "other" }];
    await update();
    expect(text()).toContain("Reconnect or sign in");
    expect(text()).not.toContain("Evidence");
    env.targets = [target(true), ...env.targets];
    await update();
    expect(text().match(/Evidence/g)).toHaveLength(1);
    const input = () =>
      renderer!.root.find(
        (node) =>
          node.type === "input" && ["Your Answer", "Your Note"].includes(node.props["aria-label"]),
      );
    await act(() => input().props.onChange({ target: { value: "The blue cover" } }));
    env.targets = [];
    await update();
    env.targets = [target(true)];
    await update();
    expect(input().props.value).toBe("The blue cover");
    await press("Open Thread");
    expect(env.navigate).toHaveBeenCalledWith("Thread", {
      environmentId: "home",
      threadId: "cover",
    });
    await update();
    expect(text()).not.toContain("Evidence");
    expect(env.run).not.toHaveBeenCalled();
  });

  it.each(["done", "cancelled"] as const)(
    "shows a %s result outside today's list without answer controls",
    async (state) => {
      await render({
        board: makeBoard({
          items: [
            {
              ...question,
              state,
              updatedAt: "2025-01-01T00:00:00Z",
              spec: "The print proof is ready.",
            },
          ],
        }),
      });
      await update();
      expect(text()).toContain("The print proof is ready.");
      expect(text()).toContain("History");
      expect(text()).not.toContain("Your Answer");
      await press("Dismiss Sheet");
      await update();
      expect(text()).not.toContain("History");
      expect(env.run).not.toHaveBeenCalled();
    },
  );

  it("refreshes a missing decision without replaying it and honors dismissal", async () => {
    await render({ error: "Access expired" });
    await update();
    await press("Try Again");
    env.error = null;
    env.board = makeBoard({ items: [] });
    await update();
    expect(text()).toContain("This decision is unavailable");
    await press("Refresh");
    expect(env.retry).toHaveBeenCalledTimes(2);
    await press("Dismiss");
    env.board = makeBoard({ items: [question] });
    await update();
    expect(text()).not.toContain("Evidence");
    await update(2);
    expect(text()).toContain("Evidence");
    expect(env.run).not.toHaveBeenCalled();
  });

  it("keeps a failed answer editable and never retries it on reconnect", async () => {
    await render({ board: makeBoard({ items: [question] }) });
    await update();
    const input = () =>
      renderer!.root.find(
        (node) => node.type === "input" && node.props["aria-label"] === "Your Answer",
      );
    await act(() => input().props.onChange({ target: { value: "The blue cover" } }));
    env.run.mockResolvedValueOnce(null);
    await press("Answer and Continue");
    env.targets = [];
    await update();
    env.targets = [target(true)];
    await update();
    expect(input().props.value).toBe("The blue cover");
    expect(env.run).toHaveBeenCalledTimes(1);
    env.board = makeBoard({ items: [{ ...question, revision: 2, question: "Which paper?" }] });
    await update();
    expect(input().props.value).toBe("");
  });

  it("does not switch back to Today after the user chooses Work while disconnected", async () => {
    await render({ board: makeBoard({ items: [question] }) });
    env.targets = [];
    await update();
    await press("tab:Work");
    env.targets = [target(true)];
    await update();
    expect(text()).not.toContain("History");
    await press("tab:Today");
    expect(text()).not.toContain("History");
    expect(env.run).not.toHaveBeenCalled();
  });

  it("submits once across repeated taps and opens the updated result on a new tap", async () => {
    await render({
      board: makeBoard({ items: [{ ...question, questionChoices: ["Blue", "Red"] }] }),
    });
    await update();
    const send = renderer!.root.find(
      (node) => node.type === "button" && node.props["aria-label"] === "Blue",
    ).props.onClick;
    await act(async () => {
      await Promise.all([send(), send()]);
    });
    expect(env.run).toHaveBeenCalledTimes(1);
    env.targets = [];
    await update();
    env.targets = [target(true)];
    await update(2);
    expect(text()).toContain("Waiting for the board to update.");
    expect(text()).not.toContain("Your Answer");
    env.board = makeBoard({ items: [{ ...question, state: "done", spec: "Blue selected." }] });
    await update(2);
    expect(text()).toContain("Blue selected.");
    expect(env.run).toHaveBeenCalledTimes(1);
  });
});

describe("DirectorRouteScreen", () => {
  it("says the Director is off when no server has it on", async () => {
    await render({ enabled: false });
    expect(text()).toContain("The Director is off on this server.");
    await press("Open Agents");
    expect(env.navigate).toHaveBeenCalledWith("Agents");
  });

  it("opens the thread for a waiting question without answering it", async () => {
    const threadId = ThreadId.make("wake-7");
    await render({
      board: makeBoard({ items: [makeItem({ title: "Publish", state: "needs_owner", threadId })] }),
    });
    await press("Open Thread, Publish");
    expect(env.navigate).toHaveBeenCalledWith("Thread", { environmentId: "home", threadId });
    expect(env.run).not.toHaveBeenCalled();
  });

  it("shows loading, then an error with Try Again", async () => {
    await render();
    expect(text()).toContain("Loading the Director's list…");
    await act(() => renderer!.unmount());
    await render({ error: "Socket closed." });
    expect(text()).toContain("Could not load the Director's list. Socket closed.");
    await press("Try Again");
    expect(env.retry).toHaveBeenCalled();
  });

  it("lists what needs you on Today, with suggestions first and put-aside ones left out", async () => {
    const aside = makeItem({
      id: itemId("a"),
      title: "Old idea",
      createdAt: "2026-10-30T08:00:00.000Z",
    });
    env.aside = new Set([suggestionKey(aside)]);
    await render({
      board: makeBoard({
        mode: "shadow",
        items: [
          aside,
          makeItem({ id: itemId("s"), title: "Reply to Jo" }),
          makeItem({ id: itemId("q"), title: "Publish the page", state: "needs_owner" }),
          makeItem({
            id: itemId("r"),
            title: "Tidy docs",
            state: "running",
            laneAgentId: "agent-seo",
          }),
        ],
      }),
    });
    expect(text()).toContain("2 decisions need you. 1 running.");
    expect(text()).toContain("Reply to Jo");
    expect(text()).toContain("Publish the Page");
    expect(text()).not.toContain("Old idea");
    expect(text()).toContain("Suggest mode");
  });

  it("shows the agents' own questions on Today and counts them", async () => {
    env.tasks = {
      items: new Map(),
      completedTotal: 0,
      sections: {
        "needs-you": [
          taskItem({ key: "thread:t9", section: "needs-you", title: "Which logo?", need: "input" }),
        ],
        working: [],
        ready: [],
        scheduled: [],
        completed: [],
      },
    };
    await render({ board: makeBoard({ mode: "live" }) });
    expect(text()).toContain("1 decision needs you.");
    expect(text()).toContain("Which logo?");
    expect(text()).not.toContain("are in Tasks");
    await act(() => renderer!.update(<HomeDirectorRow />));
    expect(text()).toContain("1 thing needs you.");
  });

  it("points to Tasks when the agents' questions cannot be loaded", async () => {
    env.tasksError = "Socket closed.";
    await render({ board: makeBoard({ mode: "live" }) });
    expect(text()).toContain("Nothing needs you.");
    expect(text()).toContain("Some agent requests could not be loaded.");
  });

  it("says when nothing needs you, and sends a new ask as an outcome", async () => {
    await render({ board: makeBoard({ mode: "live" }) });
    expect(text()).toContain("Nothing needs you.");
    const input = renderer!.root.find(
      (node) => node.type === "input" && String(node.props["aria-label"]).startsWith("Tell"),
    );
    await act(async () => input.props.onChange({ target: { value: "Answer the emails" } }));
    await press("Add to the List");
    expect(env.run).toHaveBeenCalledWith(
      { _tag: "initiative.create", title: "Answer the emails" },
      expect.objectContaining({ key: "today-outcome" }),
    );
  });

  it("counts the day from the live board, and lists what waits on you", async () => {
    // A morning digest that went stale: its numbers must not show.
    const digest = {
      sequence: 9,
      at: "2026-10-30T08:00:00.000Z",
      kind: "digest.daily",
      actor: "system" as const,
      itemId: null,
      initiativeId: null,
      laneAgentId: null,
      summary: "Done 1, doing 0, needs you 4.",
      detail: null,
    };
    await render({
      board: {
        ...makeBoard({
          mode: "live",
          items: [
            makeItem({ id: itemId("d"), title: "Fix the nightly job", state: "done" }),
            makeItem({ id: itemId("r"), title: "Finish #12", state: "running" }),
            makeItem({
              id: itemId("q"),
              title: "Draft a reply for Sasha",
              state: "needs_owner",
              question: "Does the promo cover it?",
              questionKind: "run_again",
              questionChoices: ["Yes: send draft A", "No: send draft B"],
            }),
            makeItem({ id: itemId("f"), title: "Fix the checks", state: "failed" }),
          ],
        }),
        digest,
        waitingOnYou: {
          pullRequests: [
            {
              repo: "example/codewrench",
              number: 154,
              title: "Treat refusals",
              url: "https://github.com/example/codewrench/pull/154",
            },
          ],
          deferred: [{ title: "Draft a reply for Jo", source: "leads", priority: "normal" }],
          caps: { perScan: 2, perDay: 6, open: 4 },
          scannedAt: "2026-10-30T09:55:00.000Z",
        },
      },
    });
    expect(text()).not.toContain("needs you 4");
    expect(text()).toContain("3 decisions need you. 1 running.");
    expect(text()).toContain("Treat refusals");
    expect(text()).toContain("Fix the Checks");
    expect(text()).toMatch(/Done Today.*1.*Fix the Nightly Job/);
  });

  it("puts Director-handled failures in Running and keeps diagnostics behind the sheet disclosure", async () => {
    const item = makeItem({
      title: "Fix report",
      id: itemId("report"),
      state: "failed",
      handlingReason: "dependency_failed",
      question: "grep: /tmp/output: No such file",
      lastError: "grep: /tmp/output: No such file",
    });
    await render({ board: makeBoard({ items: [item] }) });
    expect(text()).toMatch(
      /Nothing needs you.*Decide.*Running.*Fix Report.*Earlier work did not finish/,
    );
    expect(text()).not.toContain("grep:");
    await press("Details, Fix Report");
    expect(text()).toContain("History");
    expect(text()).toContain("Evidence");
    expect(text()).not.toContain("grep:");
    const disclosure = renderer!.root
      .findAll((node) => node.type === "button")
      .find(
        (node) => node.findAll((child) => child.children.includes("Technical Details")).length > 0,
      );
    await act(() => disclosure!.props.onClick());
    expect(text()).toContain("grep: /tmp/output");
    await press("Dismiss Sheet");
    await press("More Actions for Fix Report");
    await press("Not Now (3 Days)");
    expect(env.setNotNow).toHaveBeenCalledWith("activity:failed:report");
  });

  it("pauses the whole board", async () => {
    await render({ board: makeBoard({ mode: "live" }) });
    await press("Pause All");
    expect(env.run).toHaveBeenCalledWith({ _tag: "pause" }, expect.anything());
  });

  it("groups everything under its outcome on Work, put-aside suggestions included", async () => {
    const aside = makeItem({ id: itemId("a"), title: "Old idea" });
    env.aside = new Set([suggestionKey(aside)]);
    await render({
      board: makeBoard({
        mode: "shadow",
        initiatives: [makeInitiative({ id: "ini-1" as DirectorInitiativeId, title: "Inbox zero" })],
        items: [aside, makeItem({ id: itemId("d"), title: "Sort labels", state: "done" })],
      }),
    });
    await press("tab:Work");
    expect(text()).toContain("Inbox zero");
    expect(text()).toContain("1 open · 1 done");
    expect(text()).toContain("card:Old idea (aside)");
    expect(text()).toContain("card:Sort labels");
    await press("Pause Inbox zero");
    expect(env.run).toHaveBeenCalledWith(
      { _tag: "initiative.update", initiativeId: "ini-1", status: "paused" },
      expect.anything(),
    );
  });

  it("folds matching check-ins, shows spend glance, collapsed Daily Digest, filter chips, batch toggle, and Stuck and Why", async () => {
    const digest = {
      sequence: 11,
      at: "2026-10-30T08:00:00.000Z",
      kind: "digest.daily" as const,
      actor: "system" as const,
      itemId: null,
      initiativeId: null,
      laneAgentId: null,
      summary: "Done 3, doing 1, needs you 2.",
      detail: JSON.stringify({ done: ["Shipped v2"], doing: ["Testing mobile"] }),
    };
    env.tasks = {
      items: new Map(),
      completedTotal: 0,
      sections: {
        "needs-you": [
          taskItem({
            key: "check-in:dup-1",
            source: "check-in",
            checkInId: "dup-1",
            section: "needs-you",
            need: "check-in",
            title: "Rollback check-in",
            detail: "Site down — approve rollback?",
            threadId: ThreadId.make("t-q1"),
            itemRefs: ["item_5945912a"],
            askText: "Site down — approve rollback? Board item item_5945912a tracks the rollback.",
          }),
        ],
        working: [],
        ready: [],
        scheduled: [],
        completed: [],
      },
    };
    await render({
      board: {
        ...makeBoard({
          mode: "live",
          spentTodayUsd: 4.5,
          items: [
            makeItem({
              id: itemId("item_5945912a-1111-2222-3333-444455556666"),
              title: "Production outage rollback",
              state: "needs_owner",
              threadId: ThreadId.make("t-q1"),
              question: "Site down — approve rollback?",
              questionKind: "allow",
            }),
            makeItem({
              id: itemId("q2"),
              title: "Rename settings label",
              state: "needs_owner",
              question: "Rename label?",
              questionKind: "allow",
            }),
            makeItem({
              id: itemId("f1"),
              title: "Deploy worker",
              state: "failed",
              lastError: "Timed out waiting for lock",
            }),
          ],
        }),
        digest,
        waitingOnYou: {
          pullRequests: [
            {
              repo: "acme/app",
              number: 77,
              title: "Tighten nav bar",
              url: "https://github.com/acme/app/pull/77",
            },
          ],
          externalQuestions: [],
          deferred: [],
          caps: { perScan: 2, perDay: 6, open: 4 },
          scannedAt: "2026-10-30T09:55:00.000Z",
        },
      },
    });

    // Matching check-in folded onto q1 (so 4 decisions: q1, q2, PR #77, f1 — NOT 5).
    expect(text()).toContain("4 decisions need you.");
    expect(text()).not.toContain("Rollback check-in");

    // Spend glance and Stuck and Why section rendered without undefined fields.
    expect(text()).toContain("Spent today: $4.50.");
    expect(text()).toContain("Stuck and Why");
    expect(text()).not.toContain("undefined");

    // Daily Digest is collapsed by default, expands on press, and dismisses cleanly.
    expect(text()).toContain("Daily Digest");
    expect(text()).not.toContain("Done 3, doing 1");
    await press("Expand Daily Digest");
    expect(text()).toContain("Done 3, doing 1");
    expect(text()).toContain("Shipped v2");
    await press("Dismiss Daily Digest");
    expect(text()).not.toContain("Daily Digest");

    // Filter chips work cleanly.
    await press("Filter: PRs");
    expect(text()).toContain("Decide 1 Tighten nav bar");
    await press("Filter: All");
    expect(text()).toContain("Decide 4");

    // Batch Answer by Team expands cleanly.
    await press("Batch Answer by Team");
    expect(text()).toContain("Hide Batch Answer");
  });

  it("renders Call Director buttons on Home and Director screen and starts a live call", async () => {
    const startCall = vi.fn(async () => {});
    const callValue: MobileDirectorCallContextValue = {
      active: false,
      minimized: false,
      phase: "idle",
      displayMode: "hybrid",
      environmentId: null,
      environmentLabel: null,
      directorName: "Director",
      usingLocalVoice: true,
      handsFree: true,
      voiceId: "af_heart",
      speechSpeed: 1.0,
      meter: createVoiceMeter(),
      isHoldingToTalk: false,
      error: null,
      pending: false,
      screen: null,
      lines: [],
      agenda: [],
      actions: [],
      suggestions: [],
      triage: null,
      executedActionKeys: [],
      lastRecap: null,
      startCall,
      retryCall: async () => {},
      clearError: () => {},
      hangUp: async () => {},
      setMinimized: () => {},
      setDisplayMode: () => {},
      setHandsFree: () => {},
      setVoiceId: () => {},
      setSpeechSpeed: () => {},
      previewVoice: async () => {},
      toggleListening: async () => {},
      startHoldToTalk: async () => {},
      releaseHoldToTalk: async () => {},
      interruptAndListen: async () => {},
      sendText: async () => {},
      confirmPending: async () => {},
      cancelPending: async () => {},
      dismissRecap: () => {},
      executeScreenAction: async () => {},
    };

    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    env.targets = [target(true)];
    env.available = env.targets;
    env.board = makeBoard({ mode: "live" });

    // HomeDirectorRow exposes a direct Call button.
    await act(async () => {
      renderer = create(
        <MobileDirectorCallContext.Provider value={callValue}>
          <HomeDirectorRow />
        </MobileDirectorCallContext.Provider>,
      );
    });
    expect(text()).toContain("Call");
    await press("Call Director");
    expect(startCall).toHaveBeenCalledWith({ environmentId: "home", label: "Home" });

    // DirectorRouteScreen exposes a prominent Call Director hero button.
    startCall.mockClear();
    await act(async () => {
      renderer?.unmount();
      renderer = create(
        <MobileDirectorCallContext.Provider value={callValue}>
          <DirectorRouteScreen />
        </MobileDirectorCallContext.Provider>,
      );
    });
    expect(text()).toContain("Call Director");
    await press("Call Director");
    expect(startCall).toHaveBeenCalledWith({ environmentId: "home", label: "Home" });

    // No duplicate Voice Mode call button alongside Call Director.
    expect(text()).not.toContain("Voice Mode");

    // Quick-start Start Triage & Quick Brief pills launch with the right options.
    startCall.mockClear();
    await press("Start guided triage with Director");
    expect(startCall).toHaveBeenCalledWith({
      environmentId: "home",
      label: "Home",
      initialPrompt: "Walk me through what's open",
    });

    startCall.mockClear();
    await press("Quick board briefing");
    expect(startCall).toHaveBeenCalledWith({
      environmentId: "home",
      label: "Home",
      initialPrompt: "Board status",
    });

    // Post-call Last Briefing Recap card renders and dismisses cleanly.
    const dismissRecap = vi.fn();
    await act(async () => {
      renderer?.unmount();
      renderer = create(
        <MobileDirectorCallContext.Provider
          value={{
            ...callValue,
            lastRecap: {
              environmentId: "home" as never,
              label: "Home",
              endedAt: 1_700_000_000_000,
              durationSec: 75,
              turnCount: 3,
              lastSummary: "Walked through Codex sign-in and 1 open PR.",
              actionsTaken: ["Sign Into Codex"],
            },
            dismissRecap,
          }}
        >
          <DirectorRouteScreen />
        </MobileDirectorCallContext.Provider>,
      );
    });
    expect(text()).toContain("Last Briefing Recap");
    expect(text()).toContain("Walked through Codex sign-in and 1 open PR.");
    await press("Review current agenda with Director");
    expect(startCall).toHaveBeenLastCalledWith({
      environmentId: "home",
      label: "Home",
      initialPrompt: "Walk me through what's open",
    });
    await press("Dismiss call recap");
    expect(dismissRecap).toHaveBeenCalledTimes(1);
  });
});
