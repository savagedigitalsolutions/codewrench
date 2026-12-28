import { EnvironmentId, RuntimeRequestId, type AgentTaskItem } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const calls = vi.hoisted(() => ({
  log: [] as Array<{ command: string; value: unknown }>,
  fail: false,
  offline: false,
  threadShell: null as {
    readonly title: string;
    readonly source: {
      readonly latestVisibleMessage?: {
        readonly role: "user" | "assistant";
        readonly text: string;
      } | null;
    };
  } | null,
}));

vi.mock("react-native", () => ({
  View: (props: { children?: ReactNode; accessibilityLabel?: string }) => (
    <div aria-label={props.accessibilityLabel}>{props.children}</div>
  ),
  Text: "span",
  Pressable: (props: {
    children: ReactNode;
    onPress: () => void;
    accessibilityLabel?: string;
    disabled?: boolean;
  }) => (
    <button aria-label={props.accessibilityLabel} disabled={props.disabled} onClick={props.onPress}>
      {props.children}
    </button>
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
vi.mock("../../components/AppText", () => ({
  AppText: (props: { children: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../settings/components/ActionButton", () => ({
  ActionButton: (props: {
    label: string;
    accessibilityLabel?: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button
      aria-label={props.accessibilityLabel ?? props.label}
      disabled={props.disabled}
      onClick={props.onPress}
    >
      {props.label}
    </button>
  ),
}));
vi.mock("../settings/components/ClampedText", () => ({
  ClampedText: (props: { text: string }) => <span>{props.text}</span>,
}));
vi.mock("../settings/components/ScheduleFields", () => ({
  FormField: (props: { label: string; value: string; onChange: (text: string) => void }) => (
    <input
      aria-label={props.label}
      value={props.value}
      onChange={(event) => props.onChange(event.target.value)}
    />
  ),
}));
vi.mock("../../state/entities", () => ({
  useThreadShell: () => calls.threadShell,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    agentApprovalsAnswer: "agentApprovalsAnswer",
    agentCheckInsReview: "agentCheckInsReview",
    agentTasksComplete: "agentTasksComplete",
    agentTasksReopen: "agentTasksReopen",
  },
}));
vi.mock("../../state/threads", () => ({
  threadEnvironment: {
    respondToApproval: "respondToApproval",
    respondToUserInput: "respondToUserInput",
    interruptTurn: "interruptTurn",
  },
}));
vi.mock("../../state/thread-action-outbox", () => ({
  THREAD_ACTION_QUEUED_NOTICE: "Will send when you're back online",
  // Logs in the shape the thread's own responders take, so both paths read alike.
  sendOrQueueThreadAction: async (action: {
    kind: "approval" | "answer";
    environmentId: unknown;
    threadId: unknown;
    requestId: unknown;
    decision?: unknown;
    answers?: unknown;
  }) => {
    const { kind, environmentId, threadId, requestId } = action;
    calls.log.push({
      command: kind === "approval" ? "respondToApproval" : "respondToUserInput",
      value: {
        environmentId,
        input:
          kind === "approval"
            ? { threadId, requestId, decision: action.decision }
            : { threadId, requestId, answers: action.answers },
      },
    });
    return calls.offline
      ? { status: "queued" }
      : calls.fail
        ? { status: "failed", cause: null }
        : { status: "sent" };
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => async (value: unknown) => {
    calls.log.push({ command, value });
    return calls.fail ? { _tag: "Failure" } : { _tag: "Success", value: null };
  },
}));

import { TaskCard } from "./TaskCard";
import { taskItem } from "./taskFixtures.test-support";

const environmentId = EnvironmentId.make("home");
let renderer: ReactTestRenderer | undefined;

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  calls.log = [];
  calls.fail = false;
  calls.offline = false;
  calls.threadShell = null;
  vi.unstubAllGlobals();
});

async function render(
  item: AgentTaskItem,
  options: {
    readonly result?: string | null;
    readonly environmentLabel?: string;
    readonly onNotNow?: () => void;
    readonly onBringBack?: () => void;
  } = {},
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onHandled = vi.fn();
  const onOpen = vi.fn();
  await act(() => {
    renderer = create(
      <TaskCard
        row={{ environmentId, environmentLabel: options.environmentLabel ?? null, item }}
        first
        now={Date.parse("2026-10-24T12:00:00Z")}
        agentName={item.agentId ? "Scout" : null}
        result={options.result ?? null}
        onHandled={onHandled}
        onOpen={onOpen}
        onNotNow={options.onNotNow}
        onBringBack={options.onBringBack}
      />,
    );
  });
  return { onHandled, onOpen };
}

const text = () =>
  renderer!.root
    .findAll((node) => typeof node.type === "string")
    .flatMap((node) => node.children.filter((child) => typeof child === "string"))
    .join(" ")
    .replace(/\s+/g, " ");
const button = (label: string) =>
  renderer!.root.find((node) => node.type === "button" && node.props["aria-label"] === label);
const buttons = (label: string) =>
  renderer!.root.findAll((node) => node.type === "button" && node.props["aria-label"] === label);
const press = (label: string) => act(async () => button(label).props.onClick());

const approval = (overrides: Partial<NonNullable<AgentTaskItem["request"]>> = {}) =>
  taskItem({
    section: "needs-you",
    need: "approval",
    agentId: "a1",
    request: {
      id: RuntimeRequestId.make("r1"),
      kind: "command",
      createdAt: "2026-10-24T11:00:00Z",
      respondable: true,
      detail: "git push origin main",
      ...overrides,
    },
  });

describe("TaskCard", () => {
  it("shows the exact command and approves or denies it through the thread's responder", async () => {
    const { onHandled } = await render(approval(), { environmentLabel: "Home server" });
    expect(text()).toContain("git push origin main");
    expect(text()).toContain("Approval waiting");
    expect(text()).toContain("Scout");
    expect(text()).toContain("Home server");
    await press("Deny: Fix the login page");
    expect(calls.log).toEqual([
      {
        command: "respondToApproval",
        value: {
          environmentId,
          input: { threadId: "t1", requestId: "r1", decision: "decline" },
        },
      },
    ]);
    expect(onHandled).toHaveBeenCalledWith("Denied");
  });

  it("says an approval made offline will send later, not that it was approved", async () => {
    calls.offline = true;
    const { onHandled } = await render(approval());
    await press("Approve: Fix the login page");
    expect(onHandled).toHaveBeenCalledWith("Will send when you're back online");
    expect(text()).not.toContain("Could not send");
  });

  it("offers the provider's own approval choices", async () => {
    const { onHandled } = await render(
      approval({
        options: [
          { decision: "acceptForSession", label: "Allow session" },
          { decision: "cancel", label: "Cancel run" },
        ],
      }),
    );
    expect(buttons("Approve: Fix the login page")).toHaveLength(0);
    await press("Allow session: Fix the login page");
    expect(calls.log[0]!.value).toMatchObject({ input: { decision: "acceptForSession" } });
    expect(onHandled).toHaveBeenCalledWith("Approved");
  });

  it("sends a request only its thread can answer to the thread", async () => {
    const { onOpen } = await render(approval({ respondable: false }));
    expect(buttons("Approve: Fix the login page")).toHaveLength(0);
    expect(text()).toContain("This one needs an answer in its thread.");
    await press("Open Fix the login page");
    expect(onOpen).toHaveBeenCalledWith(environmentId, "t1");
  });

  it("answers a question with a chosen option", async () => {
    const { onHandled } = await render(
      taskItem({
        section: "needs-you",
        need: "input",
        request: {
          id: RuntimeRequestId.make("r2"),
          kind: "user-input",
          createdAt: "2026-10-24T11:00:00Z",
          respondable: true,
          detail: null,
          questions: [
            {
              id: "target",
              header: "Target",
              question: "Which branch?",
              options: [
                { label: "main", description: "The default branch" },
                { label: "release", description: "The release branch" },
              ],
              allowCustomAnswer: false,
            },
          ],
        },
      }),
    );
    expect(text()).toContain("Which branch?");
    expect(button("Send answer: Fix the login page").props.disabled).toBe(true);
    await press("release");
    await press("Send answer: Fix the login page");
    expect(calls.log).toEqual([
      {
        command: "respondToUserInput",
        value: {
          environmentId,
          input: { threadId: "t1", requestId: "r2", answers: { target: "release" } },
        },
      },
    ]);
    expect(onHandled).toHaveBeenCalledWith("Answered");
  });

  it("reviews a check-in, and asks for a note before redirecting", async () => {
    const checkIn = taskItem({
      section: "needs-you",
      source: "check-in",
      need: "check-in",
      checkInId: "c1",
      threadId: null,
    });
    const { onHandled } = await render(checkIn);
    await press("Redirect: Fix the login page");
    await press("Send redirect: Fix the login page");
    expect(text()).toContain("Write what the agent should do instead.");
    expect(calls.log).toEqual([]);
    await act(async () =>
      renderer!.root
        .find(
          (node) =>
            node.type === "input" &&
            node.props["aria-label"] === "What should the agent do instead?",
        )
        .props.onChange({ target: { value: "Ship the fix first" } }),
    );
    await press("Send redirect: Fix the login page");
    expect(calls.log).toEqual([
      {
        command: "agentCheckInsReview",
        value: {
          environmentId,
          input: { id: "c1", action: "redirect", note: "Ship the fix first" },
        },
      },
    ]);
    expect(onHandled).toHaveBeenCalledWith("Redirected");
  });

  it("stops a helper through its own conversation, never the one it helps", async () => {
    await render(
      taskItem({
        key: "helper:parent:task",
        source: "helper",
        threadId: "parent",
        helper: { parentThreadId: "parent", taskId: "task", childThreadId: "child" },
      }),
    );
    await press("Stop Fix the login page");
    expect(calls.log).toEqual([
      { command: "interruptTurn", value: { environmentId, input: { threadId: "child" } } },
    ]);
  });

  it("has no Stop for a helper without a conversation of its own", async () => {
    await render(
      taskItem({
        key: "helper:parent:task",
        source: "helper",
        threadId: "parent",
        helper: { parentThreadId: "parent", taskId: "task", childThreadId: null },
      }),
    );
    expect(buttons("Stop Fix the login page")).toHaveLength(0);
    expect(text()).toContain("Stops with the conversation it helps");
  });

  it("marks finished work complete, and says so when saving fails", async () => {
    const ready = taskItem({
      section: "ready",
      completion: { kind: "thread", id: "t1", completedAt: null },
    });
    calls.fail = true;
    const { onHandled } = await render(ready);
    await press("Mark Complete: Fix the login page");
    expect(calls.log).toEqual([
      {
        command: "agentTasksComplete",
        value: { environmentId, input: { kind: "thread", id: "t1" } },
      },
    ]);
    expect(text()).toContain("Could not save that. Try again.");
    expect(onHandled).not.toHaveBeenCalled();
  });

  it("shows what you did instead of its buttons", async () => {
    const onNotNow = vi.fn();
    await render(approval(), { result: "Approved", onNotNow });
    expect(text()).toContain("Approved");
    expect(text()).not.toContain("Approval waiting");
    expect(renderer!.root.findAllByType("button")).toHaveLength(0);
  });

  it("offers Not Now and Bring Back on needs-you cards without colliding with spend Deny", async () => {
    const onNotNow = vi.fn();
    const { onHandled } = await render(
      taskItem({
        section: "needs-you",
        need: "approval",
        access: {
          kind: "spend",
          requestId: "spend-1",
          service: "Stripe",
          url: null,
          amountUsd: 15,
          reason: "Test charge",
        },
      }),
      { onNotNow },
    );

    expect(buttons("Approve $15.00: Fix the login page")).toHaveLength(1);
    await press("Not now: Fix the login page");
    expect(onNotNow).toHaveBeenCalledOnce();
    expect(calls.log).toEqual([]);

    await press("Deny: Fix the login page");
    expect(calls.log).toEqual([
      {
        command: "agentApprovalsAnswer",
        value: {
          environmentId,
          input: { _tag: "spend", id: "spend-1", decision: "deny" },
        },
      },
    ]);
    expect(onHandled).toHaveBeenCalledWith("Denied");

    const onBringBack = vi.fn();
    await render(approval(), { onBringBack });
    await press("Bring back: Fix the login page");
    expect(onBringBack).toHaveBeenCalledOnce();

    const signIn = await render(
      taskItem({
        section: "needs-you",
        need: "approval",
        access: {
          kind: "sign-in",
          requestId: "signin-1",
          service: "GitHub",
          url: "https://github.com/login",
          amountUsd: null,
          reason: "Authenticate CLI",
        },
      }),
    );
    expect(buttons("Dismiss: Fix the login page")).toHaveLength(1);
    await press("Done: Fix the login page");
    expect(signIn.onHandled).toHaveBeenCalledWith("Done");
  });

  it("renders inline thread title and latest assistant preview while keeping Open accessible", async () => {
    calls.threadShell = {
      title: "Migrate OAuth callback handler",
      source: {
        latestVisibleMessage: {
          role: "assistant",
          text: "Prepared the migration diff and waiting to run the test suite.",
        },
      },
    };
    const { onOpen } = await render(
      taskItem({
        title: "Run tests on auth branch",
        detail: "Command: pnpm test",
        threadId: "t-context",
      }),
    );
    expect(text()).toContain("Migrate OAuth callback handler");
    expect(text()).toContain("Prepared the migration diff and waiting to run the test suite.");
    await press("Open Run tests on auth branch");
    expect(onOpen).toHaveBeenCalledWith(environmentId, "t-context");
  });

  it("omits duplicate thread title and assistant preview when already shown on the card", async () => {
    calls.threadShell = {
      title: "Fix the login page",
      source: {
        latestVisibleMessage: {
          role: "assistant",
          text: "Waiting for approval to run tests",
        },
      },
    };
    await render(
      taskItem({
        title: "Fix the login page",
        detail: "Waiting for approval to run tests",
        threadId: "t-dedupe",
      }),
    );
    const fullText = text();
    expect(fullText.split("Fix the login page")).toHaveLength(2);
    expect(fullText.split("Waiting for approval to run tests")).toHaveLength(2);
  });

  it("renders the pull request middle-dot separator instead of a literal escape sequence", async () => {
    await render(
      taskItem({
        pullRequest: {
          number: 421,
          title: "Cross-device sidebar & Needs You parity",
          url: "https://github.com/savagedigitalsolutions/codewrench/pull/421",
          state: "open",
          updatedAt: "2026-10-24T10:00:00.000Z",
        },
      }),
    );
    expect(text()).toContain("PR # 421 · Cross-device sidebar & Needs You parity");
    expect(text()).not.toContain("\\u00b7");
  });
});
