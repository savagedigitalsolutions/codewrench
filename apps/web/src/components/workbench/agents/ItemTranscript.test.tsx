// @vitest-environment jsdom
import {
  EnvironmentId,
  MessageId,
  RunId,
  RuntimeRequestId,
  NodeId,
  ThreadId,
  type DirectorBoard,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { makeBoard, makeItem } from "@t3tools/shared/director2Fixtures";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadProjectionFixture } from "../../../test-fixtures";
import { useWorkbenchStore } from "../workbenchStore";
import { buttonNamed, profile, typeInto } from "./director2.testUtils";
import { ItemTranscript } from "./ItemTranscript";

const state = vi.hoisted(() => ({
  projection: null as OrchestrationV2ThreadProjection | null,
  board: null as DirectorBoard | null,
  send: vi.fn(),
  stop: vi.fn(),
  handoff: vi.fn(),
  refresh: vi.fn(),
  agents: [] as Array<{ profile: ReturnType<typeof profile>; archivedAt: string | null }>,
  pendingAccess: false,
}));
vi.mock("../../../state/threads", () => ({
  threadEnvironment: { interruptTurn: "stop" },
  useEnvironmentThread: () => ({
    data: state.projection ? Option.some(state.projection) : Option.none(),
    error: Option.none(),
    status: "live",
  }),
}));
vi.mock("../../../state/entities", () => ({
  useThreadShell: () => ({ source: { pendingAccessRequest: state.pendingAccess ? {} : null } }),
}));
vi.mock("../../../state/server", () => ({
  serverEnvironment: { agentList: () => ({}), directorCommand: "handoff" },
}));
vi.mock("../../../state/query", () => ({ useEnvironmentQuery: () => ({ data: state.agents }) }));
vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "stop" ? state.stop : state.handoff),
}));
vi.mock("../useWorkbenchStartTurn", () => ({ useWorkbenchStartTurn: () => state.send }));
vi.mock("./useDirector2", () => ({
  useDirectorBoard: () => ({ data: state.board, refresh: state.refresh }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    onClick,
    params,
    ...props
  }: ComponentProps<"a"> & { params: { environmentId: string; threadId: string }; to: string }) => (
    <a
      {...props}
      href={`/${params.environmentId}/${params.threadId}`}
      onClick={(event) => {
        event.preventDefault();
        onClick?.(event);
      }}
    >
      {children}
    </a>
  ),
}));

const target = {
  environmentId: EnvironmentId.make("home"),
  threadId: ThreadId.make("thread-test"),
};
let container: HTMLDivElement;
let root: Root;
const render = () => act(() => root.render(<ItemTranscript target={target} />));
const note = () => container.querySelector("textarea")!;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.projection = makeThreadProjectionFixture();
  const thread = state.projection.thread;
  state.projection = {
    ...state.projection,
    runs: [
      {
        id: RunId.make("run"),
        threadId: thread.id,
        ordinal: 1,
        providerInstanceId: thread.providerInstanceId,
        modelSelection: thread.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("user"),
        rootNodeId: null,
        activeAttemptId: null,
        status: "running",
        requestedAt: thread.createdAt,
        startedAt: thread.createdAt,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
  };
  state.board = makeBoard();
  state.agents = [];
  state.pendingAccess = false;
  for (const command of [state.send, state.stop, state.handoff])
    command.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  state.refresh.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useWorkbenchStore.getState().setMode("thread");
  vi.unstubAllGlobals();
});

it("sends a note through the composer with the session's existing settings", async () => {
  render();
  typeInto(note(), "  Please check the reply first.  ");
  await act(async () => buttonNamed(container, "Send Note")!.click());
  expect(state.send).toHaveBeenCalledWith({
    environmentId: target.environmentId,
    input: {
      threadId: target.threadId,
      modelSelection: state.projection!.thread.modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      dispatchMode: "steer",
      message: {
        messageId: expect.any(String),
        role: "user",
        text: "Please check the reply first.",
        attachments: [],
      },
    },
  });
  expect(note().value).toBe("");
  expect(container.textContent).toContain("Note Sent");
});

it("shows legible recent activity and timestamps above steering, with full technical text collapsed", () => {
  const projection = state.projection!;
  const texts = [
    "I checked the reply and found two things to fix.\nMore detail for the transcript.",
    "git diff --stat",
    "ENOENT /private/work",
  ];
  state.projection = {
    ...projection,
    messages: texts.map((text, index) => ({
      id: MessageId.make(`activity-${index}`),
      threadId: target.threadId,
      runId: null,
      nodeId: null,
      role: index === 1 ? "user" : "assistant",
      text,
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: projection.thread.createdAt,
      updatedAt: projection.thread.updatedAt,
    })),
  };
  render();
  const activity = container.querySelector<HTMLElement>("[aria-label='Live Activity']")!;
  expect(activity.textContent).toContain("I checked the reply and found two things to fix.");
  expect(activity.textContent).toContain("You Sent a Message");
  expect(activity.textContent).toContain("Agent Shared an Update");
  expect(activity.textContent).not.toContain("git diff");
  expect(activity.textContent).not.toContain("ENOENT");
  expect(activity.querySelectorAll("time")).toHaveLength(3);
  expect(activity.querySelector("time")!.dateTime).toBe("2026-01-01T00:00:00.000Z");
  expect(
    activity.compareDocumentPosition(container.querySelector("form")!) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  const technical = container.querySelector("details")!;
  expect(technical.open).toBe(false);
  expect(technical.textContent).toContain("More detail for the transcript.");
  expect(technical.textContent).toContain("git diff --stat");
});

it("retains a refused note and keeps raw failure text in a closed technical disclosure", async () => {
  state.send.mockResolvedValue({
    _tag: "Failure",
    cause: Cause.fail(new Error("ENOENT /private/work")),
  });
  render();
  typeInto(note(), "Keep this draft");
  await act(async () => buttonNamed(container, "Send Note")!.click());
  expect(note().value).toBe("Keep this draft");
  expect(container.textContent).toContain("Your note could not be sent.");
  expect(container.querySelector("details")?.open).toBe(false);
  expect(container.querySelector("details")?.textContent).toContain("ENOENT");
});

it.each(["native", "question", "access"])(
  "does not send notes around a %s restriction",
  async (restriction) => {
    const projection = state.projection!;
    if (restriction === "native") {
      state.projection = {
        ...projection,
        thread: {
          ...projection.thread,
          creationSource: "provider",
          lineage: {
            ...projection.thread.lineage,
            relationshipToParent: "subagent",
            parentThreadId: ThreadId.make("parent"),
          },
        },
      };
    } else if (restriction === "access") state.pendingAccess = true;
    else
      state.projection = {
        ...projection,
        runtimeRequests: [
          {
            id: RuntimeRequestId.make("request"),
            nodeId: NodeId.make("node"),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: projection.thread.createdAt,
            resolvedAt: null,
          },
        ],
      };
    render();
    expect(note().disabled).toBe(true);
    await act(async () =>
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(state.send).not.toHaveBeenCalled();
  },
);

it("stops the watched run and opens its full transcript in Threads", async () => {
  useWorkbenchStore.getState().setMode("agent");
  render();
  await act(async () => buttonNamed(container, "Stop")!.click());
  expect(state.stop).toHaveBeenCalledWith({
    environmentId: target.environmentId,
    input: { threadId: target.threadId },
  });
  const link = container.querySelector<HTMLAnchorElement>("a")!;
  expect(link.textContent).toBe("Full Transcript");
  expect(link.getAttribute("href")).toBe("/home/thread-test");
  act(() => link.click());
  expect(useWorkbenchStore.getState().mode).toBe("thread");
});

it("offers eligible handoffs, keeps refusals visible, and never moves running board work", async () => {
  state.projection = { ...state.projection!, runs: [] };
  state.board = makeBoard({
    items: [makeItem({ threadId: target.threadId, state: "needs_owner", laneAgentId: "sales" })],
    lanes: [
      {
        agentId: "engineering",
        paused: false,
        maxConcurrent: 1,
        dailyCapUsd: null,
        computerId: null,
        spentTodayUsd: 0,
        updatedAt: "2026-11-22T00:00:00Z",
      },
    ],
  });
  state.agents = [{ profile: profile("engineering", "Engineering"), archivedAt: null }];
  state.handoff.mockResolvedValue({
    _tag: "Failure",
    cause: Cause.fail(new Error("Protected work")),
  });
  render();
  act(() => buttonNamed(container, "Give to Another Agent")!.click());
  await act(async () => buttonNamed(container, "Give to Engineering")!.click());
  expect(state.handoff).toHaveBeenCalledWith({
    environmentId: target.environmentId,
    input: { _tag: "item.reassign", itemId: "item-1", laneAgentId: "engineering" },
  });
  expect(container.textContent).toContain("This work could not be handed off.");
  expect(buttonNamed(container, "Give to Engineering")).toBeDefined();
  expect(state.refresh).not.toHaveBeenCalled();
  state.board = {
    ...state.board,
    items: [makeItem({ threadId: target.threadId, state: "running" })],
  };
  render();
  expect(buttonNamed(container, "Give to Another Agent")).toBeUndefined();
});

it("clears the draft when the watched session changes", () => {
  render();
  typeInto(note(), "For this session only");
  const next = { ...target, threadId: ThreadId.make("next") };
  act(() => root.render(<ItemTranscript target={next} />));
  expect(note().value).toBe("");
});
