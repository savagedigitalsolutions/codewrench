import { DEFAULT_INBOX_STATE, type DirectorItem } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { CalmBoardRow } from "./CalmBoardRow";

vi.mock("react-native", () => ({
  KeyboardAvoidingView: "div",
  Platform: { OS: "ios" },
  View: "div",
  Modal: "section",
  Text: "span",
  Pressable: "button",
  ScrollView: "main",
  TextInput: "input",
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../settings/AgentAvatar", () => ({ AgentAvatar: () => null }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "light" }),
}));

const at = "2026-11-22T09:00:00Z";
const nowMs = Date.parse(at);

function makeItem(overrides: Partial<DirectorItem> = {}): DirectorItem {
  return {
    id: "item-1",
    initiativeId: null,
    title: "Review Mobile Diff",
    spec: "Update apps/mobile/src/features/director/CalmBoardRow.tsx for PR #373.\n```ts\nconst rawSecretCode = true;\n```\nKeep /Users/alice/private/config.json out of chips.",
    status: "blocked",
    laneAgentId: null,
    requestedByAgentId: null,
    threadId: "thread-1",
    threadTitle: "Mobile parity",
    latestAssistantPreview: "Prepared the diff for review.",
    question: "Should we ship apps/web/src/App.tsx alongside PR #374?",
    questionChoices: ["Ship It", "Hold"],
    holdReason: null,
    attempts: 1,
    maxAttempts: 3,
    costUsd: 0.12,
    liveRun: null,
    acceptance: [],
    state: "needs_you",
    evidence: [],
    createdAt: at,
    updatedAt: at,
    ...overrides,
  } as unknown as DirectorItem;
}

const device = {
  inboxState: DEFAULT_INBOX_STATE,
  aside: new Set<string>(),
  notNow: new Set<string>(),
  notNowEntries: [],
  voiceDone: new Set<number>(),
  setNotNow: vi.fn(),
  removeNotNow: vi.fn(),
  putAside: vi.fn(),
  bringBack: vi.fn(),
  markVoiceAskDone: vi.fn(),
  closeStopped: vi.fn(),
};

let renderer: ReactTestRenderer | undefined;

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("extracts repo/path/PR scope chips, excludes host paths, and strips fenced code blocks from visible facts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await act(() => {
    renderer = create(
      <CalmBoardRow
        kind="question"
        item={makeItem()}
        events={[]}
        agents={new Map()}
        names={new Map()}
        nowMs={nowMs}
        command={{ run: vi.fn(), pending: null, notice: null }}
        device={device}
        onOpen={vi.fn()}
        onWatch={vi.fn()}
      />,
    );
  });

  // Open the sheet by tapping the primary "Answer" button.
  await act(async () => {
    const answerBtn = renderer!.root.find(
      (node) =>
        node.type === "button" && String(node.props.accessibilityLabel).startsWith("Answer,"),
    );
    await answerBtn.props.onPress();
  });

  const rendered = JSON.stringify(renderer!.toJSON());
  expect(rendered).toContain("apps/mobile/src/features/director/CalmBoardRow.tsx");
  expect(rendered).toContain("apps/web/src/App.tsx");
  expect(rendered).toContain("#373");
  expect(rendered).toContain("#374");
  expect(rendered).not.toContain("/Users/alice/private/config.json");
  // Fenced code should be stripped from the primary calm body (only inside collapsed Technical Details, which isn't expanded).
  expect(rendered).not.toContain("rawSecretCode");
});

it("renders folded check-ins inside the sheet, dismisses them on answer, and shows urgency badge with single inline Open Thread", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const run = vi.fn(async () => ({ initiativeId: null, itemId: null, board: {} as any }));
  const dismissCheckIn = vi.fn(async () => {});
  const onOpen = vi.fn();
  await act(() => {
    renderer = create(
      <CalmBoardRow
        kind="question"
        item={makeItem()}
        events={[]}
        agents={new Map()}
        names={new Map()}
        nowMs={nowMs}
        command={{ run, pending: null, notice: null, dismissCheckIn }}
        device={device}
        onOpen={onOpen}
        onWatch={vi.fn()}
        urgencyLabel="Outage"
        urgencyReason="outage"
        checkIns={[
          {
            key: "checkin:c-1",
            checkInId: "c-1",
            title: "Waiting on ship sign-off",
            detail: "Please confirm whether to ship mobile diff now.",
            section: "needs-you",
            agentId: null,
            threadId: "thread-1",
          } as any,
        ]}
      />,
    );
  });

  // Urgency badge rendered and exactly one Open Thread button on the collapsed row.
  const collapsedJson = JSON.stringify(renderer!.toJSON());
  expect(collapsedJson).toContain("Outage");
  const openThreadButtons = renderer!.root.findAll(
    (node) =>
      node.type === "button" && node.props.accessibilityLabel === "Open Thread, Review Mobile Diff",
  );
  expect(openThreadButtons).toHaveLength(1);

  // Open sheet, verify folded check-in text, and answer the first choice.
  await act(async () => {
    const answerBtn = renderer!.root.find(
      (node) =>
        node.type === "button" && String(node.props.accessibilityLabel).startsWith("Answer,"),
    );
    await answerBtn.props.onPress();
  });
  const sheetJson = JSON.stringify(renderer!.toJSON());
  expect(sheetJson).toContain("From the Agent’s Check-In");
  expect(sheetJson).toContain("Please confirm whether to ship mobile diff now.");

  await act(async () => {
    const shipBtn = renderer!.root.find(
      (node) => node.type === "button" && node.props.accessibilityLabel === "Ship It",
    );
    await shipBtn.props.onPress();
  });
  expect(run).toHaveBeenCalled();
  expect(dismissCheckIn).toHaveBeenCalledWith("c-1", "Answered on its board item.");
});
