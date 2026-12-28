import {
  DEFAULT_INBOX_STATE,
  EnvironmentId,
  ThreadId,
  type SpendApproval,
} from "@t3tools/contracts";
import { DIRECTOR_NOT_NOW_MS } from "@t3tools/shared/director2Board";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { taskItem } from "../tasks/taskFixtures.test-support";
import type { DecisionSession } from "./CalmBoardRow";
import { CalmOtherDecision, type OtherDecisionSource } from "./CalmOtherDecision";
import { otherDecisionHiddenKey, otherDecisionKey } from "./otherDecision.logic";

const mocks = vi.hoisted(() => ({
  answer: vi.fn(),
  alert: vi.fn(),
  directorRun: vi.fn(),
  platform: { OS: "ios" as "ios" | "android" },
  directorPending: null as string | null,
  directorNotice: null as {
    readonly key: string;
    readonly tone: "error" | "info";
    readonly text: string;
  } | null,
}));
vi.mock("react-native", () => ({
  Alert: { alert: mocks.alert },
  KeyboardAvoidingView: "aside",
  Platform: mocks.platform,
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
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/AppText", () => ({ AppText: "span" }));
vi.mock("../settings/AgentAvatar", () => ({ AgentAvatar: () => null }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "light" }),
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { agentApprovalsAnswer: "answer" } }));
vi.mock("../../state/threads", () => ({ threadEnvironment: {} }));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: vi.fn() }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => mocks.answer,
}));
vi.mock("../tasks/TaskCard", () => ({ TaskCard: () => null }));
vi.mock("./useDirector", () => ({
  useDirectorCommand: () => ({
    run: mocks.directorRun,
    pending: mocks.directorPending,
    notice: mocks.directorNotice,
  }),
}));

const at = "2026-11-22T09:00:00Z";
const nowMs = Date.parse(at);
const environmentId = EnvironmentId.make("home");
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
const spend: SpendApproval = {
  _tag: "spend",
  id: "purchase",
  agentId: "finance",
  agentLabel: "Finance",
  threadId: ThreadId.make("thread"),
  amount: "120.00",
  currency: "EUR",
  payee: "Printer",
  purpose: "Print the leaflets\nrg -n private /home",
  link: null,
  createdAt: at,
  expiresAt: "2026-11-23T09:00:00Z",
};
let renderer: ReactTestRenderer | undefined;

function makeSession(): DecisionSession {
  return { drafts: new Map(), submitted: new Set() };
}

async function render(source: OtherDecisionSource, onOpen = vi.fn(), session?: DecisionSession) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.answer.mockResolvedValue({ _tag: "Success" });
  await act(() => {
    renderer = create(
      <CalmOtherDecision
        source={source}
        environmentId={environmentId}
        session={session}
        agents={new Map()}
        nowMs={nowMs}
        device={device}
        onOpen={onOpen}
      />,
    );
  });
}

function press(label: string | RegExp) {
  return act(async () => {
    const button = renderer!.root.find(
      (node) =>
        node.type === "button" &&
        (typeof label === "string"
          ? node.props.accessibilityLabel === label
          : label.test(node.props.accessibilityLabel)),
    );
    await button.props.onPress();
  });
}

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  mocks.directorNotice = null;
  mocks.platform.OS = "ios";
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("keeps a snoozed purchase hidden when its richer approval arrives and brings it back after three days", () => {
  const task: OtherDecisionSource = {
    kind: "task",
    task: taskItem({
      section: "needs-you",
      access: {
        kind: "spend",
        requestId: spend.id,
        service: spend.payee,
        reason: spend.purpose,
        amountUsd: null,
        url: null,
      },
    }),
  };
  const approval: OtherDecisionSource = { kind: "approval", approval: spend };
  const key = otherDecisionKey(task);
  expect(otherDecisionHiddenKey(approval, [{ key, at }], nowMs)).toBe(key);
  expect(otherDecisionHiddenKey(approval, [{ key, at }], nowMs + DIRECTOR_NOT_NOW_MS)).toBeNull();
});

it("does not mark a voice request done when it is closed or brought back", async () => {
  const source: OtherDecisionSource = {
    kind: "voice",
    ask: { sequence: 12, text: "Send the leaflets", why: null, at },
  };
  await render(source);
  await press(/^More Actions/);
  await press("Close");
  const key = device.setNotNow.mock.calls[0]![0] as string;
  expect(otherDecisionHiddenKey(source, [{ key, at }], nowMs + DIRECTOR_NOT_NOW_MS)).toBe(key);
  expect(otherDecisionHiddenKey(source, [], nowMs)).toBeNull();
  expect(device.markVoiceAskDone).not.toHaveBeenCalled();
  expect(mocks.answer).not.toHaveBeenCalled();
  await press(/^Done,/);
  expect(device.markVoiceAskDone).toHaveBeenCalledWith(12);
});

it("snoozes spend requests without answering and denies them when explicitly closed", async () => {
  const source: OtherDecisionSource = { kind: "approval", approval: spend };
  await render(source);
  await press(/^More Actions/);
  await press("Not Now (3 Days)");
  expect(device.setNotNow).toHaveBeenCalledWith(otherDecisionKey(source));
  expect(mocks.answer).not.toHaveBeenCalled();
  await press(/^More Actions/);
  await press("Close");
  expect(mocks.answer).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { _tag: "spend", id: spend.id, decision: "deny" },
  });
});

it("sends the spend note only after explicit confirmation", async () => {
  await render({ kind: "approval", approval: spend });
  await press(/^Review,/);
  expect(JSON.stringify(renderer!.toJSON())).not.toContain("rg -n private");
  await press("Add a Note");
  await act(() => renderer!.root.findByType("input").props.onChangeText("Use the agreed quote"));
  await press("Approve");
  expect(mocks.answer).not.toHaveBeenCalled();
  const confirm = mocks.alert.mock.calls[0]![2].find(
    (choice: { text: string }) => choice.text === "Approve",
  );
  await act(async () => confirm.onPress());
  expect(mocks.answer).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { _tag: "spend", id: spend.id, decision: "approve", note: "Use the agreed quote" },
  });
});

it.each([
  ["Allow Once", "allow_once"],
  ["Allow for This Task", "allow_task"],
  ["Deny", "deny"],
])("uses the selected key permission for %s", async (label, decision) => {
  await render({
    kind: "approval",
    approval: {
      _tag: "secret_use",
      id: "key-use",
      agentId: "publisher",
      agentLabel: "Publisher",
      threadId: spend.threadId,
      secretId: "saved-key",
      secretName: "Publish key",
      purpose: "Publish the approved update",
      createdAt: at,
      expiresAt: spend.expiresAt,
    },
  });
  await press(/^Review,/);
  await press(label);
  expect(mocks.answer).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { _tag: "secret_use", id: "key-use", decision },
  });
});

it("dismisses a sign-in without telling the waiting threads that sign-in succeeded", async () => {
  await render({
    kind: "approval",
    approval: {
      _tag: "sign_in",
      id: "sign-in",
      agentId: "publisher",
      agentLabel: "Publisher",
      threadId: spend.threadId,
      host: "example.com",
      url: "https://example.com",
      computerAgentId: "publisher",
      tabId: null,
      wall: "login",
      alsoThreadIds: [ThreadId.make("also-waiting")],
      createdAt: at,
    },
  });
  await press(/^More Actions/);
  await press("Close");
  expect(mocks.answer).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { _tag: "sign_in", id: "sign-in", decision: "dismiss" },
  });
});

it("shows inline thread title and assistant preview for approval cards when present", async () => {
  await render({
    kind: "approval",
    approval: {
      ...spend,
      threadTitle: "Renew Domain",
      latestAssistantPreview: "Checked the registrar rate and ready to submit payment.",
    },
  });
  const rendered = JSON.stringify(renderer!.toJSON());
  expect(rendered).toContain("Renew Domain");
  expect(rendered).toContain("Checked the registrar rate and ready to submit payment.");
});

it("renders PR #373 Team Inbox context, remembers answers for future clients by default, guards Use Draft, and dismisses server-side via 2-step No Reply Needed", async () => {
  mocks.directorRun.mockResolvedValue(true);
  const question = {
    id: "rq-1",
    clientId: "client-1",
    clientName: "Acme Corp",
    channel: "WHATSAPP",
    clientMessage: "Can we delay the launch until Friday?",
    question: "Waiting on your call for Acme launch timing.",
    proposedReply: "Yes, we can move the launch to Friday morning.",
    reasons: ["deadline_change", "deadline_change", "vip_client"],
    ageMinutes: 120,
    urgent: true,
    createdAt: "2026-11-22T07:00:00Z",
    recentMessages: [
      {
        direction: "INBOUND",
        authorType: "CLIENT",
        body: "We need two more days for QA.",
        createdAt: "2026-11-22T06:55:00Z",
      },
      {
        direction: "OUTBOUND",
        authorType: "AI",
        body: "Checking with the team now.",
        createdAt: "2026-11-22T06:58:00Z",
      },
    ],
  };

  await render({ kind: "externalInbox", question: question as never });

  // Team Inbox rows must NOT offer a local-only Close action in More Actions
  await press(/^More Actions/);
  const buttonsInMenu = renderer!.root
    .findAllByType("button")
    .map((node) => node.props.accessibilityLabel);
  expect(buttonsInMenu).not.toContain("Close");

  // Open the Team Inbox sheet
  await press(/^Answer,/);
  const sheetText = JSON.stringify(renderer!.toJSON());
  expect(sheetText).toContain("WhatsApp");
  expect(sheetText).toContain("Urgent");
  expect(sheetText).toContain("Can we delay the launch until Friday?");
  expect(sheetText).toContain("Yes, we can move the launch to Friday morning.");
  // Recent conversation starts collapsed and expands on tap
  expect(sheetText).not.toContain("We need two more days for QA.");
  await press("Recent conversation (2)");
  expect(JSON.stringify(renderer!.toJSON())).toContain("We need two more days for QA.");

  // Answers are remembered for future clients unless Owner switches to this client only.
  expect(JSON.stringify(renderer!.toJSON())).toContain(
    "Team Inbox remembers this answer for future clients too.",
  );

  // "Use Draft" fills an empty reply box, and becomes disabled once text is present
  await press("Use Draft");
  const input = renderer!.root.findByType("input");
  expect(input.props.value).toBe("Yes, we can move the launch to Friday morning.");
  const useDraftBtn = renderer!.root.find(
    (node) => node.type === "button" && node.props.accessibilityLabel === "Use Draft",
  );
  expect(useDraftBtn.props.disabled).toBe(true);

  // Team Inbox's draft is written to this client, so Use Draft keeps it to this client; Owner can
  // still switch it back.
  expect(JSON.stringify(renderer!.toJSON())).toContain(
    "Team Inbox uses this answer for this client only.",
  );
  await press("This Client Only");
  expect(JSON.stringify(renderer!.toJSON())).toContain(
    "Team Inbox remembers this answer for future clients too.",
  );
  await press("Send Answer");
  expect(mocks.directorRun).toHaveBeenCalledWith(
    {
      _tag: "external_inbox.answer",
      questionId: "rq-1",
      answer: "Yes, we can move the launch to Friday morning.",
    },
    expect.objectContaining({ key: "externalInbox:rq-1" }),
  );
  // "Saved for future clients" only when the portal says it kept a shared answer.
  const feedback = mocks.directorRun.mock.calls[0]![1];
  expect(feedback.success({ externalSharedAnswerSaved: true })).toBe(
    "Answer sent and saved for future clients. Team Inbox will redraft her reply from it.",
  );
  expect(feedback.success({ externalSharedAnswerSaved: null })).toBe(
    "Answer sent. Team Inbox will redraft her reply from it.",
  );
});

it("sends thisClientOnly when Owner keeps the answer to one client", async () => {
  mocks.directorRun.mockResolvedValue(true);
  const question = {
    id: "rq-3",
    clientName: "Gamma Co",
    channel: "EMAIL",
    clientMessage: "Can you waive the travel fee for us?",
    question: "Waive travel for Gamma?",
    proposedReply: "Yes, we can waive it this time.",
    reasons: [],
    ageMinutes: 30,
    urgent: false,
    createdAt: at,
    recentMessages: [],
  };
  await render({ kind: "externalInbox", question: question as never });
  await press(/^Answer,/);
  await press("Remember for Future Clients");
  expect(JSON.stringify(renderer!.toJSON())).toContain(
    "Team Inbox uses this answer for this client only.",
  );
  await press("Use Draft");
  await press("Send Answer");
  expect(mocks.directorRun).toHaveBeenCalledWith(
    {
      _tag: "external_inbox.answer",
      questionId: "rq-3",
      answer: "Yes, we can waive it this time.",
      thisClientOnly: true,
    },
    expect.objectContaining({ key: "externalInbox:rq-3" }),
  );
});

it("marks an already-replied Team Inbox question and leads with No Reply Needed", async () => {
  mocks.directorRun.mockResolvedValue(true);
  const question = {
    id: "rq-4",
    clientName: "Delta Inc",
    channel: "SMS",
    clientMessage: "Thanks!",
    question: "Anything else to tell Delta?",
    proposedReply: null,
    reasons: [],
    ageMinutes: 600,
    urgent: false,
    createdAt: at,
    recentMessages: [],
    conversationId: "conv-4",
    collapsedCount: 3,
    collapsedQuestionIds: ["rq-4b", "rq-4c"],
    repliedSinceAsked: { at: "2026-11-22T10:00:00Z", by: "Team Inbox" },
  };
  await render({ kind: "externalInbox", question: question as never });
  await press(/^Answer,/);
  const sheetText = JSON.stringify(renderer!.toJSON());
  expect(sheetText).toMatch(/Already Replied[^"]* by Team Inbox/);
  expect(sheetText).toContain("2 Earlier Questions");
  expect(sheetText).toContain("closes all of them");
  const labels = renderer!.root
    .findAllByType("button")
    .map((node) => node.props.accessibilityLabel as string);
  expect(labels.indexOf("No Reply Needed")).toBeLessThan(labels.indexOf("Send Answer"));
});

it("ignores a reply that predates the shown question and keeps it urgent", async () => {
  mocks.directorRun.mockResolvedValue(true);
  const question = {
    id: "rq-5",
    clientName: "Echo Studio",
    channel: "SMS",
    clientMessage: "One more question about the timeline.",
    question: "What should Team Inbox tell Echo Studio?",
    proposedReply: null,
    reasons: [],
    ageMinutes: 30,
    urgent: true,
    createdAt: at,
    recentMessages: [],
    conversationId: "conv-5",
    collapsedCount: 2,
    collapsedQuestionIds: ["rq-5a"],
    // Answered the earlier question, before the client wrote again.
    repliedSinceAsked: { at: "2026-11-21T09:00:00Z", by: "Team Inbox" },
  };
  await render({ kind: "externalInbox", question: question as never });
  expect(JSON.stringify(renderer!.toJSON())).not.toContain("Already Replied");
  await press(/^Answer,/);
  const sheetText = JSON.stringify(renderer!.toJSON());
  expect(sheetText).not.toContain("Already Replied");
  expect(sheetText).toContain("Urgent");
  expect(sheetText).toContain("No Reply Needed closes the newest only");
  const labels = renderer!.root
    .findAllByType("button")
    .map((node) => node.props.accessibilityLabel as string);
  expect(labels.indexOf("Send Answer")).toBeLessThan(labels.indexOf("No Reply Needed"));
});

it("hides Use Draft for holding replies and uses 2-step confirmation for No Reply Needed", async () => {
  mocks.directorRun.mockResolvedValue(true);
  const question = {
    id: "rq-2",
    clientId: "client-2",
    clientName: "Beta LLC",
    channel: "SMS",
    clientMessage: "Thanks, got it!",
    question: "No action needed?",
    proposedReply: "Let me check on that for you.",
    reasons: ["holding_reply"],
    ageMinutes: 5,
    urgent: false,
    createdAt: at,
    recentMessages: [],
  };

  await render({ kind: "externalInbox", question: question as never });
  await press(/^Answer,/);

  const labels = renderer!.root
    .findAllByType("button")
    .map((node) => node.props.accessibilityLabel);
  expect(labels).not.toContain("Use Draft");

  // First tap asks for confirmation without calling backend
  await press("No Reply Needed");
  expect(mocks.directorRun).not.toHaveBeenCalled();

  // Second tap dispatches server-side dismissal
  await press("Tap Again to Confirm No Reply Needed");
  expect(mocks.directorRun).toHaveBeenCalledWith(
    {
      _tag: "external_inbox.answer",
      questionId: "rq-2",
      answer: "",
      noReplyNeeded: true,
    },
    expect.objectContaining({ key: "externalInbox:dismiss:rq-2" }),
  );
});

it("shows Open Thread consistently on collapsed approval rows and opens the thread", async () => {
  const onOpen = vi.fn();
  await render({ kind: "approval", approval: spend }, onOpen);
  await press(/^Open Thread,/);
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(spend.threadId);
});

it("preserves a spend note across Open Thread dismiss and reopen, opens the note field by default, and clears it after submit", async () => {
  const session = makeSession();
  const onOpen = vi.fn();
  const draftKey = JSON.stringify([environmentId, "spend", spend.id]);

  await render({ kind: "approval", approval: spend }, onOpen, session);
  await press(/^Review,/);
  await press("Add a Note");
  await act(() =>
    renderer!.root.findByType("input").props.onChangeText("Use the approved print quote"),
  );
  expect(session.drafts.get(draftKey)).toBe("Use the approved print quote");

  // Open Thread inside the sheet dismisses the modal and navigates away.
  await press("Open Thread");
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(spend.threadId);
  expect(renderer!.root.findAllByType("section")).toHaveLength(0);

  // Reopening restores the note with the input expanded immediately.
  await press(/^Review,/);
  const input = renderer!.root.findByType("input");
  expect(input.props.value).toBe("Use the approved print quote");
  expect(
    renderer!.root.findAllByType("button").map((node) => node.props.accessibilityLabel),
  ).not.toContain("Add a Note");

  // Submitting clears the draft from the session.
  await press("Approve");
  const confirm = mocks.alert.mock.calls[0]![2].find(
    (choice: { text: string }) => choice.text === "Approve",
  );
  await act(async () => confirm.onPress());
  expect(mocks.answer).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: {
      _tag: "spend",
      id: spend.id,
      decision: "approve",
      note: "Use the approved print quote",
    },
  });
  expect(session.drafts.has(draftKey)).toBe(false);
});

it("clears a saved spend draft when explicitly closed from More Actions", async () => {
  const session = makeSession();
  const draftKey = JSON.stringify([environmentId, "spend", spend.id]);

  await render({ kind: "approval", approval: spend }, vi.fn(), session);
  await press(/^Review,/);
  await press("Add a Note");
  await act(() => renderer!.root.findByType("input").props.onChangeText("Hold until Friday"));
  expect(session.drafts.get(draftKey)).toBe("Hold until Friday");

  await press("Dismiss Sheet");
  await press(/^More Actions/);
  await press("Close");
  expect(mocks.answer).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { _tag: "spend", id: spend.id, decision: "deny" },
  });
  expect(session.drafts.has(draftKey)).toBe(false);
});

it("preserves Team Inbox draft text and This Client Only scope across onRequestClose and Done, and clears them on submit", async () => {
  mocks.directorRun.mockResolvedValue({ externalSharedAnswerSaved: null });
  const session = makeSession();
  const question = {
    id: "rq-draft-1",
    clientName: "Foxtrot Events",
    channel: "EMAIL",
    clientMessage: "Can we add a second photographer?",
    question: "What should Team Inbox tell Foxtrot Events?",
    proposedReply: "Yes, we can add a second shooter for $450.",
    reasons: [],
    ageMinutes: 15,
    urgent: false,
    createdAt: at,
    recentMessages: [],
  };
  const draftKey = JSON.stringify([environmentId, "externalInbox", question.id]);

  await render({ kind: "externalInbox", question: question as never }, vi.fn(), session);
  await press(/^Answer,/);
  await act(() =>
    renderer!.root
      .findByType("input")
      .props.onChangeText("Offer a second shooter for this wedding only."),
  );
  await press("Remember for Future Clients");
  expect(
    renderer!.root.findAllByType("button").map((node) => node.props.accessibilityLabel),
  ).toContain("This Client Only");
  expect(session.drafts.has(draftKey)).toBe(true);

  // Hardware back / gesture dismiss (onRequestClose) unmounts the sheet.
  await act(() => renderer!.root.findByType("section").props.onRequestClose());
  expect(renderer!.root.findAllByType("section")).toHaveLength(0);

  // Reopen and verify both answer text and This Client Only scope survived.
  await press(/^Answer,/);
  expect(renderer!.root.findByType("input").props.value).toBe(
    "Offer a second shooter for this wedding only.",
  );
  expect(
    renderer!.root.findAllByType("button").map((node) => node.props.accessibilityLabel),
  ).toContain("This Client Only");

  // Dismiss via Done button and reopen again.
  await press("Dismiss Sheet");
  expect(renderer!.root.findAllByType("section")).toHaveLength(0);
  await press(/^Answer,/);
  expect(renderer!.root.findByType("input").props.value).toBe(
    "Offer a second shooter for this wedding only.",
  );
  expect(
    renderer!.root.findAllByType("button").map((node) => node.props.accessibilityLabel),
  ).toContain("This Client Only");

  // Submitting sends the restored text and scope and clears the session draft.
  await press("Send Answer");
  expect(mocks.directorRun).toHaveBeenCalledWith(
    {
      _tag: "external_inbox.answer",
      questionId: question.id,
      answer: "Offer a second shooter for this wedding only.",
      thisClientOnly: true,
    },
    expect.objectContaining({ key: `externalInbox:${question.id}` }),
  );
  expect(session.drafts.has(draftKey)).toBe(false);
});

it("clears a saved Team Inbox draft and scope after 2-step No Reply Needed dismissal", async () => {
  mocks.directorRun.mockResolvedValue({});
  const session = makeSession();
  const question = {
    id: "rq-draft-2",
    clientName: "Hotel Plaza",
    channel: "SMS",
    clientMessage: "All set, thanks!",
    question: "Anything else for Hotel Plaza?",
    proposedReply: null,
    reasons: [],
    ageMinutes: 10,
    urgent: false,
    createdAt: at,
    recentMessages: [],
  };
  const draftKey = JSON.stringify([environmentId, "externalInbox", question.id]);

  await render({ kind: "externalInbox", question: question as never }, vi.fn(), session);
  await press(/^Answer,/);
  await act(() =>
    renderer!.root.findByType("input").props.onChangeText("Already handled by phone"),
  );
  await press("Remember for Future Clients");
  expect(session.drafts.has(draftKey)).toBe(true);

  await press("No Reply Needed");
  await press("Tap Again to Confirm No Reply Needed");
  expect(mocks.directorRun).toHaveBeenCalledWith(
    {
      _tag: "external_inbox.answer",
      questionId: question.id,
      answer: "Already handled by phone",
      thisClientOnly: true,
      noReplyNeeded: true,
    },
    expect.objectContaining({ key: `externalInbox:dismiss:${question.id}` }),
  );
  expect(session.drafts.has(draftKey)).toBe(false);
});

it("enables height keyboard avoidance on Android modal sheets without double-offsetting iOS", async () => {
  mocks.platform.OS = "android";
  await render({ kind: "approval", approval: spend });
  await press(/^Review,/);
  expect(renderer!.root.findByType("aside").props.behavior).toBe("height");

  await act(() => renderer?.unmount());
  renderer = undefined;

  mocks.platform.OS = "ios";
  await render({ kind: "approval", approval: spend });
  await press(/^Review,/);
  expect(renderer!.root.findByType("aside").props.behavior).toBeUndefined();
});

it("retains spend and Team Inbox drafts on failed submit and isolates drafts per item ID", async () => {
  const session = makeSession();

  // Failed spend submit retains the note draft.
  await render({ kind: "approval", approval: spend }, vi.fn(), session);
  mocks.answer.mockResolvedValue({ _tag: "Failure" });
  await press(/^Review,/);
  await press("Add a Note");
  await act(() =>
    renderer!.root.findByType("input").props.onChangeText("Hold until invoice arrives"),
  );
  await press("Approve");
  const buttons = mocks.alert.mock.calls.at(-1)?.[2] as Array<{ onPress?: () => void }>;
  await act(async () => {
    buttons[1]?.onPress?.();
  });
  expect(session.drafts.get(JSON.stringify([environmentId, "spend", spend.id]))).toBe(
    "Hold until invoice arrives",
  );

  await act(() => renderer?.unmount());
  renderer = undefined;

  // Failed Team Inbox submit retains draft text + scope and does not leak to another question ID.
  mocks.directorRun.mockResolvedValue(null);
  const questionA = {
    id: "rq-fail-a",
    clientName: "Alpha Weddings",
    channel: "Email",
    clientMessage: "Can we change the start time?",
    question: "What should Team Inbox tell Alpha Weddings?",
    proposedReply: null,
    reasons: [],
    ageMinutes: 5,
    urgent: false,
    createdAt: at,
    recentMessages: [],
  };
  const questionB = { ...questionA, id: "rq-fail-b", clientName: "Beta Events" };

  await render({ kind: "externalInbox", question: questionA as never }, vi.fn(), session);
  await press(/^Answer,/);
  await act(() => renderer!.root.findByType("input").props.onChangeText("Start at 3pm for Alpha"));
  await press("Remember for Future Clients");
  await press("Send Answer");
  expect(session.drafts.get(JSON.stringify([environmentId, "externalInbox", questionA.id]))).toBe(
    JSON.stringify({ answer: "Start at 3pm for Alpha", thisClientOnly: true }),
  );

  await act(() => renderer?.unmount());
  renderer = undefined;

  await render({ kind: "externalInbox", question: questionB as never }, vi.fn(), session);
  await press(/^Answer,/);
  expect(renderer!.root.findByType("input").props.value).toBe("");
  expect(
    renderer!.root.findAllByType("button").map((node) => node.props.accessibilityLabel),
  ).toContain("Remember for Future Clients");
});

it("keeps an in-flight Team Inbox send disabled after dismissing and reopening the sheet", async () => {
  const session = makeSession();
  const question = {
    id: "rq-inflight-1",
    clientName: "Cedar Hall",
    channel: "Email",
    clientMessage: "Is raw footage included?",
    question: "What should Team Inbox tell Cedar Hall?",
    proposedReply: null,
    reasons: [],
    ageMinutes: 8,
    urgent: false,
    createdAt: at,
    recentMessages: [],
  };
  mocks.directorPending = `externalInbox:${question.id}`;

  await render({ kind: "externalInbox", question: question as never }, vi.fn(), session);
  await press(/^Answer,/);
  await act(() =>
    renderer!.root.findByType("input").props.onChangeText("Raw footage is an add-on."),
  );
  await press("Dismiss Sheet");
  await press(/^Answer,/);

  const sendingBtn = renderer!.root
    .findAllByType("button")
    .find((node) => node.props.accessibilityLabel === "Sending\u2026");
  expect(sendingBtn?.props.disabled).toBe(true);
});
