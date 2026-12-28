// @vitest-environment jsdom
import {
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  type AgentApproval,
  type AgentTaskItem,
} from "@t3tools/contracts";
import { Cause } from "effect";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  command: vi.fn(),
  openView: vi.fn(),
  openLink: vi.fn(),
  putOff: vi.fn(),
  directorCommand: vi.fn(),
  toast: vi.fn(),
  reference: { projectId: "project-1", repository: "owner/repo", number: 8 },
  detail: {
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    checks: [],
    mergeCapabilities: { merge: true },
    capabilities: { mergeMethods: ["merge"], actions: ["merge"] },
    viewerPermissions: { actions: ["merge"] },
  },
  queryError: null as string | null,
  threadShell: null as {
    title: string;
    source: {
      latestVisibleMessage?: { role: "assistant" | "user" | "system"; text: string } | null;
    };
  } | null,
}));

vi.mock("../../../hooks/useNowMinute", () => ({ useNowMinute: () => "2026-11-22T10:00" }));
vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand: (name: string) => (input: unknown) => mocks.command(name, input),
}));
vi.mock("../../../state/server", () => ({
  serverEnvironment: { agentApprovalsAnswer: "approval", agentCheckInsReview: "check-in" },
}));
vi.mock("../../../state/threads", () => ({
  threadEnvironment: {
    respondToApproval: "permission",
    respondToUserInput: "answer",
    dismissUserInput: "dismiss",
  },
}));
vi.mock("../../../state/preview", () => ({ previewEnvironment: { refresh: "refresh" } }));
vi.mock("../../../state/entities", () => ({
  readThreadShell: () => null,
  useThreadShell: () => mocks.threadShell,
  useThreadProjection: () => null,
  useServerConfigs: () => new Map(),
}));
vi.mock("../../../state/pullRequests", () => ({
  pullRequestEnvironment: { detail: () => "detail", checks: () => "checks", runAction: "merge" },
}));
vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: mocks.queryError ? null : mocks.detail,
    error: mocks.queryError,
  }),
}));
vi.mock("../../../hooks/useAgentTasksSupport", () => ({ useAgentTasksSupport: () => "supported" }));
vi.mock("../../../browser/useOpenLink", () => ({ useOpenLink: () => mocks.openLink }));
vi.mock("../../../lib/openPullRequestLink", () => ({
  usePullRequestPreviewTarget: () => ({ input: mocks.reference }),
}));
vi.mock("../../../composerDraftStore", () => ({ useComposerDraftStore: {} }));
vi.mock("../../../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => vi.fn() }));
vi.mock("../../../lib/sourceControlActions", () => ({
  usePreparePullRequestThreadAction: () => ({}),
}));
vi.mock("../../ui/toast", () => ({
  toastManager: {
    add: (...args: unknown[]) => {
      mocks.toast(...args);
      return "toast-1";
    },
    close: vi.fn(),
  },
  stackedThreadToast: (input: unknown) => input,
}));
vi.mock("../AgentWatch", () => ({
  useOpenAgentView: () => mocks.openView,
  WatchButton: () => null,
}));
vi.mock("../ScheduledRunHistory", () => ({ ScheduledRunHistory: () => null }));
vi.mock("../useWorkbenchStartTurn", () => ({ useWorkbenchStartTurn: () => vi.fn() }));
vi.mock("../useNotNow", () => ({ useNotNow: () => ({ putOff: mocks.putOff }) }));
vi.mock("./useDirector2", () => ({
  useDirectorCommand: () => ({ pending: null, run: mocks.directorCommand }),
}));

import { useAgentTaskActions } from "../agentTaskActions";
import { useInboxStateStore } from "../inboxStateStore";
import { OtherDecision, type OtherDecisionSource } from "./OtherDecision";
import { buttonNamed, profile, typeInto } from "./director2.testUtils";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const agent = profile("agent-1", "Finance");
const secret: AgentApproval = {
  _tag: "secret_use",
  id: "approval-1",
  agentId: agent.id,
  agentLabel: agent.name,
  threadId,
  secretId: "secret-1",
  secretName: "Service key",
  purpose: "Publish the approved update",
  createdAt: "2026-11-22T09:50:00Z",
  expiresAt: "2026-11-22T10:50:00Z",
};
const task = (overrides: Partial<AgentTaskItem> = {}): AgentTaskItem => ({
  key: "thread:thread-1",
  section: "needs-you",
  source: "thread",
  title: "Send the update",
  agentId: agent.id,
  ownerLabel: null,
  need: "approval",
  detail: "May I send this update?",
  startedAt: null,
  updatedAt: "2026-11-22T09:50:00Z",
  threadId,
  request: {
    id: RuntimeRequestId.make("request-1"),
    kind: "command",
    createdAt: "2026-11-22T09:50:00Z",
    respondable: true,
    detail: "curl /home/developer/private.txt",
  },
  ...overrides,
});
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  mocks.command.mockResolvedValue({ _tag: "Success", value: {} });
  mocks.directorCommand.mockResolvedValue({});
  mocks.queryError = null;
  useAgentTaskActions.setState({ handled: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function render(source: OtherDecisionSource) {
  const props = {
    source,
    environmentId,
    profiles: new Map([[agent.id, agent]]),
    onOpen: vi.fn(),
    onVoiceAskDone: vi.fn(),
  };
  act(() =>
    root.render(
      <ul>
        <OtherDecision {...props} />
      </ul>,
    ),
  );
  return props;
}
async function press(name: string | RegExp) {
  const button = buttonNamed(document.body, name);
  expect(button, `Button ${name}`).toBeDefined();
  await act(async () => button!.click());
}
function publicText() {
  const copy = document.body.cloneNode(true) as HTMLElement;
  for (const details of copy.querySelectorAll("details:not([open])")) details.remove();
  return copy.textContent ?? "";
}

it.each([
  ["Allow Once", "allow_once"],
  ["Allow for This Task", "allow_task"],
  ["Deny", "deny"],
])("keeps the secret-use %s decision", async (label, decision) => {
  render({ kind: "approval", approval: secret });
  expect(container.querySelector(".calm-row")?.textContent).toContain(
    "Publish the approved update",
  );
  expect(container.querySelectorAll(".calm-actions button")).toHaveLength(1);
  expect(container.querySelector('[aria-label="Finance: Needs You"]')).not.toBeNull();
  await press("Review");
  await press(label);
  expect(mocks.command).toHaveBeenCalledWith("approval", {
    environmentId,
    input: { _tag: "secret_use", id: secret.id, decision },
  });
});

it("keeps spend notes and uses a fixed message when the server fails", async () => {
  render({
    kind: "approval",
    approval: {
      _tag: "spend",
      id: "spend-1",
      agentId: agent.id,
      agentLabel: agent.name,
      threadId,
      amount: "20.00",
      currency: "USD",
      payee: "Printer",
      purpose: "Print the approved leaflets",
      link: null,
      createdAt: "2026-11-22T09:50:00Z",
      expiresAt: "2026-11-22T10:50:00Z",
    },
  });
  await press("Review");
  await press("Add a Note");
  typeInto(document.querySelector("textarea")!, "Use the agreed quote");
  mocks.command.mockResolvedValueOnce({
    _tag: "Failure",
    cause: Cause.fail(new Error("ENOENT /home/developer/private.txt")),
  });
  await press("Approve");
  expect(mocks.command).toHaveBeenCalledWith("approval", {
    environmentId,
    input: { _tag: "spend", id: "spend-1", decision: "approve", note: "Use the agreed quote" },
  });
  expect(publicText()).toContain("Could not save your answer. Try again.");
  expect(publicText()).not.toContain("ENOENT");
  expect(mocks.toast).not.toHaveBeenCalled();
});

it("tells Decline, which answers the agent, from Not Now, which puts the spend aside", async () => {
  render({
    kind: "approval",
    approval: {
      _tag: "spend",
      id: "spend-2",
      agentId: agent.id,
      agentLabel: agent.name,
      threadId,
      amount: "24.00",
      currency: "USD",
      payee: "Type Foundry",
      purpose: "A font licence",
      link: null,
      createdAt: "2026-11-22T09:50:00Z",
      expiresAt: "2026-11-22T10:50:00Z",
    },
  });
  await press("Review");
  await press("Decline");
  expect(mocks.command).toHaveBeenCalledWith("approval", {
    environmentId,
    input: { _tag: "spend", id: "spend-2", decision: "deny" },
  });
});

it("keeps browser sign-in refresh and Done", async () => {
  render({
    kind: "approval",
    approval: {
      _tag: "sign_in",
      id: "signin-1",
      agentId: agent.id,
      agentLabel: agent.name,
      threadId,
      url: "https://example.com/login",
      host: "example.com",
      tabId: "tab-1",
      computerAgentId: null,
      wall: "login",
      createdAt: "2026-11-22T09:50:00Z",
    },
  });
  await press("Sign In");
  await press("Open Browser Tab");
  expect(mocks.command).toHaveBeenCalledWith("refresh", {
    environmentId,
    input: { threadId, tabId: "tab-1" },
  });
  expect(mocks.openView).toHaveBeenCalledWith(environmentId, threadId, {
    kind: "preview",
    tabId: "tab-1",
  });
  await press("Done");
  expect(mocks.command).toHaveBeenCalledWith("approval", {
    environmentId,
    input: { _tag: "sign_in", id: "signin-1", decision: "done" },
  });
});

it("dismisses a sign-in without treating it as completed", async () => {
  render({
    kind: "approval",
    approval: {
      _tag: "sign_in",
      id: "signin-2",
      agentId: agent.id,
      agentLabel: agent.name,
      threadId,
      url: "https://example.com/login",
      host: "example.com",
      tabId: null,
      computerAgentId: null,
      wall: "login",
      createdAt: "2026-11-22T09:50:00Z",
    },
  });
  await press("Sign In");
  const actions = document.querySelector<HTMLElement>(
    "[data-wb-approval-card] [data-wb-task-actions]",
  )!;
  await act(async () => buttonNamed(actions, "Close")!.click());
  expect(mocks.command).toHaveBeenCalledWith("approval", {
    environmentId,
    input: { _tag: "sign_in", id: "signin-2", decision: "dismiss" },
  });
});

it("approves the original provider request and confines command paths to technical details", async () => {
  render({ kind: "task", task: task({ title: "Error: ENOENT /home/developer/private.txt" }) });
  await press("Review");
  expect(publicText()).not.toContain("/home/developer");
  expect(document.querySelector("details pre")!.textContent).toContain(
    "curl /home/developer/private.txt",
  );
  expect(document.querySelector("details")!.open).toBe(false);
  await press("Approve");
  expect(mocks.command).toHaveBeenCalledWith("permission", {
    environmentId,
    input: { threadId, requestId: "request-1", decision: "accept" },
  });
  expect(container.querySelector(".calm-copy small")!.textContent).toBe("Approved");
});

it("formats option labels while preserving exact provider answer values", async () => {
  render({
    kind: "task",
    task: task({
      need: "input",
      request: {
        ...task().request!,
        kind: "user_input",
        questions: [
          {
            id: "question-1",
            header: "delivery",
            question: "Which delivery should I use?",
            allowCustomAnswer: true,
            options: [
              { label: "send by email", description: "Send the agreed message." },
              {
                label: "keep the draft",
                value: "provider-draft-id",
                description: "Leave it ready for later.",
              },
            ],
          },
        ],
      },
    }),
  });
  await press("Answer");
  await press("Send by Email");
  await press("Send Answer");
  expect(mocks.command).toHaveBeenCalledWith("answer", {
    environmentId,
    input: { threadId, requestId: "request-1", answers: { "question-1": "send by email" } },
  });
});

it("preserves a custom answer when the sheet is closed and reopened", async () => {
  render({
    kind: "task",
    task: task({
      need: "input",
      request: {
        ...task().request!,
        kind: "user_input",
        questions: [
          { id: "question-1", header: "delivery", question: "What should I send?", options: [] },
        ],
      },
    }),
  });
  await press("Answer");
  typeInto(document.querySelector("textarea")!, "Use the approved draft");
  await act(async () =>
    document
      .querySelector<HTMLButtonElement>('[data-slot="sheet-popup"] > button[aria-label="Close"]')!
      .click(),
  );
  await press("Answer");
  expect(document.querySelector("textarea")!.value).toBe("Use the approved draft");
  await press("Send Answer");
  expect(mocks.command).toHaveBeenCalledWith("answer", {
    environmentId,
    input: {
      threadId,
      requestId: "request-1",
      answers: { "question-1": "Use the approved draft" },
    },
  });
});

it("does not mark a newer request on the same task as already handled", async () => {
  render({ kind: "task", task: task() });
  await press("Review");
  await press("Approve");
  render({
    kind: "task",
    task: task({ request: { ...task().request!, id: RuntimeRequestId.make("request-2") } }),
  });
  expect(container.querySelector(".calm-copy small")!.textContent).not.toBe("Approved");
  await press("Review");
  await press("Approve");
  expect(mocks.command).toHaveBeenLastCalledWith("permission", {
    environmentId,
    input: { threadId, requestId: "request-2", decision: "accept" },
  });
});

it("opens provider-specific approvals in their original thread", async () => {
  const value = task({ request: { ...task().request!, respondable: false } });
  const props = render({ kind: "task", task: value });
  await press("Review");
  expect(buttonNamed(document.body, "Approve")).toBeUndefined();
  await press("Open Thread");
  expect(props.onOpen).toHaveBeenCalledWith({ environmentId, threadId }, agent.id);
});

it("keeps check-in redirect, approval and dismissal controls", async () => {
  render({
    kind: "task",
    task: task({
      source: "check-in",
      need: "check-in",
      request: undefined,
      checkInId: "check-in-1",
    }),
  });
  await press("Review");
  expect(buttonNamed(document.body, "Approve")).toBeDefined();
  expect(buttonNamed(document.body, "Dismiss")).toBeDefined();
  await press("Redirect");
  typeInto(document.querySelector("textarea")!, "Ask the client for the missing photo");
  await press("Send Redirect");
  expect(mocks.command).toHaveBeenCalledWith("check-in", {
    environmentId,
    input: { id: "check-in-1", action: "redirect", note: "Ask the client for the missing photo" },
  });
});

it("folds earlier asks under the newest, and only Dismiss Earlier Asks reviews them", async () => {
  render({
    kind: "task",
    task: task({
      key: "check-in:check-in-3",
      source: "check-in",
      need: "check-in",
      request: undefined,
      checkInId: "check-in-3",
      detail: "Please renew the Claude 2 sign-in.",
      earlierAsks: [
        {
          checkInId: "check-in-2",
          detail: "Six schedules need switching back on.",
          createdAt: "2026-11-19T10:00:00Z",
        },
        {
          checkInId: "check-in-1",
          detail: "Rotate the deploy key.",
          createdAt: "2026-11-18T10:00:00Z",
        },
      ],
    }),
  });
  await press("Review");
  const disclosure = document.querySelector<HTMLDetailsElement>("details[data-wb-earlier-asks]")!;
  expect(disclosure.open).toBe(false);
  expect(disclosure.querySelector("summary")?.textContent).toBe("Earlier Asks From This Agent (2)");
  expect(disclosure.textContent).toContain("Six schedules need switching back on.");
  expect(disclosure.querySelector("time")?.textContent).toBe("3d");
  // Answering the newest reviews only the newest.
  await press("Approve");
  expect(mocks.command.mock.calls).toEqual([
    ["check-in", { environmentId, input: { id: "check-in-3", action: "approve" } }],
  ]);
  mocks.command.mockClear();
  render({
    kind: "task",
    task: task({
      key: "check-in:check-in-3b",
      source: "check-in",
      need: "check-in",
      request: undefined,
      checkInId: "check-in-3b",
      earlierAsks: [
        { checkInId: "check-in-2", detail: "Six schedules.", createdAt: "2026-11-19T10:00:00Z" },
        { checkInId: "check-in-1", detail: "Rotate the key.", createdAt: "2026-11-18T10:00:00Z" },
      ],
    }),
  });
  await press("Review");
  await press("Dismiss Earlier Asks");
  expect(mocks.command.mock.calls).toEqual([
    ["check-in", { environmentId, input: { id: "check-in-2", action: "dismiss" } }],
    ["check-in", { environmentId, input: { id: "check-in-1", action: "dismiss" } }],
  ]);
  expect(document.body.textContent).toContain("Earlier Asks Dismissed");
});

it("counts every earlier ask when the server sent only the newest ten", async () => {
  render({
    kind: "task",
    task: task({
      key: "check-in:check-in-13",
      source: "check-in",
      need: "check-in",
      request: undefined,
      checkInId: "check-in-13",
      earlierAsks: [
        { checkInId: "check-in-12", detail: "Six schedules.", createdAt: "2026-11-19T10:00:00Z" },
        { checkInId: "check-in-11", detail: "Rotate the key.", createdAt: "2026-11-18T10:00:00Z" },
      ],
      earlierAsksTotal: 12,
    }),
  });
  await press("Review");
  expect(document.querySelector("details[data-wb-earlier-asks] summary")?.textContent).toBe(
    "Earlier Asks From This Agent (2 of 12)",
  );
});

it("shows the age chip and Stale on a Decide row", () => {
  act(() =>
    root.render(
      <ul>
        <OtherDecision
          source={{ kind: "task", task: task() }}
          environmentId={environmentId}
          profiles={new Map([[agent.id, agent]])}
          onOpen={vi.fn()}
          onVoiceAskDone={vi.fn()}
          waiting={{
            at: "2026-11-15T10:00:00Z",
            nowMs: Date.parse("2026-11-22T10:00:00Z"),
            stale: true,
          }}
        />
      </ul>,
    ),
  );
  const chip = container.querySelector(".calm-decision-age")!;
  expect(chip.querySelector("time")?.textContent).toBe("7d");
  expect(chip.textContent).toContain("Stale");
});

it("marks only the selected voice ask done and resets for a different ask", async () => {
  const ask = {
    sequence: 17,
    at: "2026-11-22T09:50:00Z",
    text: "Send the approved update",
    why: "Finish the request on screen.",
  };
  const props = render({ kind: "voice", ask });
  await press("Done");
  expect(props.onVoiceAskDone).toHaveBeenCalledExactlyOnceWith(17);
  expect(buttonNamed(container, "Done")!.disabled).toBe(true);
  const next = render({ kind: "voice", ask: { ...ask, sequence: 18 } });
  await press("Done");
  expect(next.onVoiceAskDone).toHaveBeenCalledExactlyOnceWith(18);
});

it("uses the existing PR host checks and merge confirmation", async () => {
  render({
    kind: "pr",
    pr: {
      title: "Improve the editor",
      repo: "owner/repo",
      number: 8,
      url: "https://github.com/owner/repo/pull/8",
    },
  });
  await press("Review PR");
  await press("Merge pull request #8");
  await act(async () =>
    buttonNamed(document.querySelector('[role="alertdialog"]')!, "Merge")!.click(),
  );
  expect(mocks.command).toHaveBeenCalledWith("merge", {
    environmentId,
    input: { ...mocks.reference, action: "merge", mergeMethod: "merge" },
  });
});

it("keeps a failed PR lookup out of the sheet and disables merging", async () => {
  mocks.queryError = "ENOENT /home/developer/private.txt";
  render({
    kind: "pr",
    pr: {
      title: "Improve the editor",
      repo: "owner/repo",
      number: 8,
      url: "https://github.com/owner/repo/pull/8",
    },
  });
  await press("Review PR");
  await press("Merge pull request #8");
  expect(buttonNamed(document.querySelector('[role="alertdialog"]')!, "Merge")!.disabled).toBe(
    true,
  );
  expect(publicText()).not.toContain("ENOENT");
  expect(mocks.command).not.toHaveBeenCalled();
});

it("uses a fixed merge failure toast rather than raw host errors", async () => {
  render({
    kind: "pr",
    pr: {
      title: "Improve the editor",
      repo: "owner/repo",
      number: 8,
      url: "https://github.com/owner/repo/pull/8",
    },
  });
  await press("Review PR");
  await press("Merge pull request #8");
  mocks.command.mockResolvedValueOnce({
    _tag: "Failure",
    cause: Cause.fail(new Error("fatal: ENOENT /home/developer/private.txt")),
  });
  await act(async () =>
    buttonNamed(document.querySelector('[role="alertdialog"]')!, "Merge")!.click(),
  );
  expect(mocks.toast).toHaveBeenCalledWith(
    expect.objectContaining({ type: "error", title: "Could not merge this pull request" }),
  );
  expect(JSON.stringify(mocks.toast.mock.calls)).not.toContain("ENOENT");
  expect(JSON.stringify(mocks.toast.mock.calls)).not.toContain("/home/developer");
});

it("formats bare Team Inbox fragments, avoids duplicate sheet questions, remembers answers for future clients by default, and supports No Reply Needed", async () => {
  render({
    kind: "externalInbox",
    question: {
      id: "rq-1",
      lane: "inbox",
      question: "the answer to their question",
      clientName: "Michelle Lee",
      clientMessage: "Can you fly a drone at Villa Siena?",
      proposedReply: "Let me double-check airspace rules at Villa Siena and confirm shortly!",
      reasons: ["holding_reply_already_sent", "consultation: zoom_configuration_unverified"],
      recentMessages: [
        {
          direction: "INBOUND",
          authorType: "CLIENT",
          body: "Hi! Checking on packages for October.",
          createdAt: "2026-11-22T08:00:00.000Z",
        },
        {
          direction: "OUTBOUND",
          authorType: "AI",
          body: "Let me double-check airspace rules at Villa Siena and confirm shortly!",
          createdAt: "2026-11-22T08:05:00.000Z",
        },
      ],
      channel: "EMAIL",
      subject: "Villa Siena Drone Coverage",
      urgent: true,
      portalUrl: "https://portal.example.test/inbox?conversationId=conv-1",
      createdAt: "2026-11-22T08:00:00.000Z",
      ageMinutes: 135,
    },
  });

  expect(container.textContent).toContain("What should Team Inbox tell Michelle Lee?");
  expect(container.textContent).not.toContain("the answer to their question");

  await press("Answer");
  const sheet = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(sheet.textContent).toContain("Email · Villa Siena Drone Coverage · Waiting 2h");
  // Question prompt appears once in the card body rather than repeated in SheetDescription too.
  expect(sheet.textContent?.split("What should Team Inbox tell Michelle Lee?")).toHaveLength(2);
  expect(sheet.textContent).toContain("Holding Reply Sent");
  expect(sheet.textContent).toContain("Zoom Setup Unverified");
  expect(sheet.textContent).toContain("Recent Conversation (2 Messages)");
  expect(sheet.textContent).toContain("Let me double-check airspace rules at Villa Siena");

  const checkbox = sheet.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(checkbox.checked).toBe(false);
  expect(sheet.textContent).toContain("Team Inbox remembers this answer for future clients too.");
  expect(sheet.textContent).not.toContain("Already Replied");

  // The first press only arms the button; nothing is sent until it is confirmed.
  await press("No Reply Needed");
  expect(mocks.directorCommand).not.toHaveBeenCalled();
  await press("Confirm: Close With No Reply");
  expect(mocks.directorCommand).toHaveBeenCalledWith(
    {
      _tag: "external_inbox.answer",
      questionId: "rq-1",
      answer: "",
      noReplyNeeded: true,
    },
    expect.objectContaining({ key: "externalInbox:dismiss:rq-1" }),
  );
});

it("marks a Team Inbox question the client already got a reply to and leads with No Reply Needed", async () => {
  render({
    kind: "externalInbox",
    question: {
      id: "rq-2",
      lane: "inbox",
      question: "Is the date available?",
      clientName: "Sam Ortiz",
      clientMessage: "Is June 6 open?",
      proposedReply: null,
      channel: "SMS",
      subject: null,
      urgent: false,
      portalUrl: "https://portal.example.test/inbox?conversationId=conv-2",
      createdAt: "2026-11-22T08:00:00.000Z",
      ageMinutes: 300,
      conversationId: "conv-2",
      collapsedCount: 2,
      collapsedQuestionIds: ["rq-1b"],
      repliedSinceAsked: { at: "2026-11-22T09:00:00.000Z", by: "Team Inbox" },
    },
  });

  await press("Answer");
  const sheet = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(sheet.textContent).toMatch(/Already Replied .* by Team Inbox/);
  expect(sheet.textContent).toContain("1 Earlier Question");
  expect(sheet.textContent).toContain("closes all of them");
  expect(sheet.textContent).not.toContain("Urgent");
  const dismiss = Array.from(sheet.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === "No Reply Needed",
  )!;
  const send = Array.from(sheet.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === "Send Answer",
  )!;
  expect(dismiss.className).not.toBe(send.className);
});

const externalQuestion = (
  overrides: Partial<Extract<OtherDecisionSource, { kind: "externalInbox" }>["question"]> = {},
): Extract<OtherDecisionSource, { kind: "externalInbox" }>["question"] => ({
  id: "rq-3",
  lane: "inbox",
  question: "Is drone coverage included?",
  clientName: "Jamie Rivera",
  clientMessage: "Do you bring a drone?",
  proposedReply: "Hi Jamie, drone coverage is included when the venue allows it.",
  channel: "EMAIL",
  subject: null,
  urgent: false,
  portalUrl: "https://portal.example.test/inbox?conversationId=conv-3",
  createdAt: "2026-11-22T08:00:00.000Z",
  ageMinutes: 60,
  ...overrides,
});

it("sends thisClientOnly when This Client Only is ticked", async () => {
  render({ kind: "externalInbox", question: externalQuestion({ proposedReply: null }) });
  await press("Answer");
  const sheet = document.querySelector<HTMLElement>('[role="dialog"]')!;
  typeInto(sheet.querySelector("textarea")!, "Yes, for this couple only.");
  const checkbox = sheet.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => checkbox.click());
  expect(checkbox.checked).toBe(true);
  await press("Send Answer");
  expect(mocks.directorCommand).toHaveBeenCalledWith(
    {
      _tag: "external_inbox.answer",
      questionId: "rq-3",
      answer: "Yes, for this couple only.",
      thisClientOnly: true,
    },
    expect.objectContaining({ key: "externalInbox:rq-3" }),
  );
});

it("switches to This Client Only when Use Draft fills in Team Inbox's client reply", async () => {
  render({ kind: "externalInbox", question: externalQuestion() });
  await press("Answer");
  const sheet = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const checkbox = sheet.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(checkbox.checked).toBe(false);
  await press("Use Draft");
  expect(sheet.querySelector("textarea")!.value).toBe(
    "Hi Jamie, drone coverage is included when the venue allows it.",
  );
  expect(checkbox.checked).toBe(true);
  // Still the owner's choice: he can untick it before sending.
  await act(async () => checkbox.click());
  await press("Send Answer");
  const [command, feedback] = mocks.directorCommand.mock.calls[0]!;
  expect(command).toEqual({
    _tag: "external_inbox.answer",
    questionId: "rq-3",
    answer: "Hi Jamie, drone coverage is included when the venue allows it.",
  });
  // The confirmation claims a saved shared answer only when the portal says it kept one.
  expect(feedback.success({ externalSharedAnswerSaved: true })).toContain(
    "saved for future clients",
  );
  expect(feedback.success({ externalSharedAnswerSaved: null })).not.toContain("future clients");
});

it("ignores a reply that predates the shown Team Inbox question", async () => {
  render({
    kind: "externalInbox",
    question: externalQuestion({
      urgent: true,
      proposedReply: null,
      createdAt: "2026-11-22T08:00:00.000Z",
      collapsedCount: 2,
      collapsedQuestionIds: ["rq-3a"],
      // Answered the earlier question, before the client wrote again.
      repliedSinceAsked: { at: "2026-11-21T09:00:00.000Z", by: "Team Inbox" },
    }),
  });
  await press("Answer");
  const sheet = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(sheet.textContent).not.toContain("Already Replied");
  expect(sheet.textContent).toContain("No Reply Needed closes the newest only");
  const send = Array.from(sheet.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === "Send Answer",
  )!;
  const dismiss = Array.from(sheet.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === "No Reply Needed",
  )!;
  expect(send.className).toContain("bg-primary");
  expect(dismiss.className).not.toContain("bg-primary");
});

it("shows inline thread context snippet on compact Today rows for agent tasks", () => {
  mocks.threadShell = {
    title: "Migrate OAuth Tokens",
    source: {
      latestVisibleMessage: {
        role: "assistant",
        text: "I paused before rotating the production secret so you can confirm the rollout window.",
      },
    },
  };
  try {
    render({
      kind: "task",
      task: task({
        title: "Need your answer",
        need: "input",
        detail: "Choose rollout window",
        threadId: ThreadId.make("thread-task-ctx"),
        request: {
          id: RuntimeRequestId.make("req-ctx-1"),
          kind: "user_input",
          createdAt: "2026-11-22T09:50:00.000Z",
          respondable: true,
          detail: "Should we rotate now or tonight?",
          questions: [
            {
              id: "window",
              header: "Rollout",
              question: "Should we rotate now or tonight?",
              options: [],
            },
          ],
        },
      }),
    });
    const snippet = container.querySelector("[data-wb-thread-context]");
    expect(snippet).not.toBeNull();
    expect(snippet?.textContent).toContain("Migrate OAuth Tokens");
    expect(snippet?.textContent).toContain("rotating the production secret");
  } finally {
    mocks.threadShell = null;
  }
});

it("snoozes a PR decision with Not Now (3 Days) via the sheet footer", async () => {
  render({
    kind: "pr",
    pr: {
      title: "Tighten sidebar spacing",
      repo: "owner/repo",
      number: 91,
      url: "https://github.com/owner/repo/pull/91",
    },
  });
  // Keep single primary button inside .calm-actions.
  expect(container.querySelectorAll(".calm-actions button")).toHaveLength(1);
  await press("Review PR");
  const sheet = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await act(async () => buttonNamed(sheet, "Not Now (3 Days)")!.click());
  const pending = useInboxStateStore.getState().pending[environmentId] ?? [];
  expect(
    pending.some(
      (op) =>
        op.op === "put" &&
        op.list === "notNow" &&
        op.key === "pr:https://github.com/owner/repo/pull/91",
    ),
  ).toBe(true);
});
