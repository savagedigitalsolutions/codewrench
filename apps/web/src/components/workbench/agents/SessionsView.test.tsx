// @vitest-environment jsdom
import { EnvironmentId, ThreadId, type DirectorSessionRow } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useWorkbenchStore } from "../workbenchStore";
import { buttonNamed, profile } from "./director2.testUtils";
import { SessionsView } from "./SessionsView";

const transport = vi.hoisted(() => ({
  send: vi.fn(),
  refresh: vi.fn(),
  rows: [] as DirectorSessionRow[],
  scope: "all",
  changed: vi.fn<() => void>(),
}));
vi.mock("../../../state/shell", () => ({ environmentSnapshotAtom: (id: string) => id }));
vi.mock("../../../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: () => ({ threads: transport.rows }),
    subscribe: (_id: string, cb: () => void) => {
      transport.changed.mockImplementation(cb);
      return () => transport.changed.mockReset();
    },
  },
}));
vi.mock("../../../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  createEnvironmentRpcQueryAtomFamily: () => (target: unknown) => target,
  createEnvironmentRpcCommand: () => ({}),
}));
vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: (target: { input: { scope: string } } | null) => {
    transport.scope = target?.input.scope ?? "all";
    return {
      data: target
        ? {
            sessions: transport.rows.filter(
              (row) => transport.scope !== "agents" || row.startedBy === "agent",
            ),
          }
        : null,
      isPending: false,
      error: null,
      refresh: transport.refresh,
    };
  },
}));
vi.mock("../../../state/use-atom-command", () => ({ useAtomCommand: () => transport.send }));
vi.mock("../../../state/threads", () => ({ threadEnvironment: { interruptTurn: {} } }));
vi.mock("../../../state/preview", () => ({ previewEnvironment: {} }));
vi.mock("../../../state/terminalSessions", () => ({ useThreadRunningTerminalIds: () => [] }));

const environmentId = EnvironmentId.make("home");
const profiles = new Map([
  ["sales", profile("sales", "Sales")],
  ["engineering", profile("engineering", "Engineering")],
]);
const onOpen = vi.fn();
const onAnswerBoardItem = vi.fn<(itemId: string) => boolean>();
let root: Root;
let container: HTMLDivElement;
function session(
  threadId: string,
  group: DirectorSessionRow["group"],
  startedBy: DirectorSessionRow["startedBy"] = "agent",
  agentId: string | null = "sales",
): DirectorSessionRow {
  return {
    threadId: ThreadId.make(threadId),
    title: threadId,
    group,
    startedBy,
    agentId,
    itemId: null,
    lastActivity: "2026-11-22T01:00:00Z",
    pendingRequests: [],
    modelLabel: "Fable 5.2",
  };
}
function render(
  companyIds: ReadonlySet<string> | null = null,
  env: EnvironmentId | null = environmentId,
  withBoardAnswer = false,
) {
  act(() =>
    root.render(
      <SessionsView
        environmentId={env}
        profiles={profiles}
        companyIds={companyIds}
        onOpen={onOpen}
        {...(withBoardAnswer ? { onAnswerBoardItem } : {})}
      />,
    ),
  );
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  transport.rows = [
    session("Finished Work", "finished"),
    session("Live Work", "running"),
    session("An Answer", "waiting"),
    session("Stopped Work", "stopped", "you", null),
    session("Personal Work", "running", "you", null),
    session("Engineering Work", "running", "agent", "engineering"),
  ];
  transport.send.mockReset().mockResolvedValue({ _tag: "Success", value: { ok: true } });
  transport.refresh.mockClear();
  onOpen.mockClear();
  onAnswerBoardItem.mockReset().mockReturnValue(false);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useWorkbenchStore.getState().setAgentPeek(null);
  vi.unstubAllGlobals();
});

it("puts decisions before ongoing and stopped work and opens questions and live watches", () => {
  render();
  expect([...container.querySelectorAll("h2")].map((heading) => heading.textContent)).toEqual([
    "Waiting on You",
    "Running",
    "Stopped Mid-Work",
    "Recently Finished",
  ]);
  expect(
    [...container.querySelectorAll(".calm-section-head .calm-count")].map(
      (count) => count.textContent,
    ),
  ).toEqual(["1", "3", "1", "1"]);
  act(() => buttonNamed(container, "Answer")!.click());
  expect(onOpen).toHaveBeenCalledWith({ environmentId, threadId: "An Answer" }, "sales");
  act(() => buttonNamed(container, "Watch")!.click());
  expect(useWorkbenchStore.getState().watchedItem).toEqual({
    environmentId,
    threadId: "Live Work",
  });
});

it("filters by starter and company without leaking personal or unknown owners", () => {
  render();
  act(() => buttonNamed(container, "Started by You")!.click());
  expect(container.querySelectorAll(".calm-row")).toHaveLength(2);
  expect(container.textContent).toContain("Stopped Work");
  expect(container.textContent).not.toContain("Engineering Work");
  act(() => buttonNamed(container, "Started by Agents")!.click());
  expect(transport.scope).toBe("agents");
  expect(container.querySelectorAll(".calm-row")).toHaveLength(4);
  render(new Set(["sales"]));
  expect(container.querySelectorAll(".calm-row")).toHaveLength(3);
  act(() => buttonNamed(container, "All")!.click());
  expect(container.querySelectorAll(".calm-row")).toHaveLength(3);
  render(new Set());
  expect(container.textContent).toContain("No sessions match these filters.");
});

it.each([true, false, undefined])(
  "tries a board-only answer sheet with callback result %s",
  (handled) => {
    transport.rows = [{ ...session("Board Question", "waiting"), itemId: "board-item" }];
    onAnswerBoardItem.mockReturnValue(handled ?? false);
    render(null, environmentId, handled !== undefined);
    act(() => buttonNamed(container, "Answer")!.click());
    if (handled === undefined) expect(onAnswerBoardItem).not.toHaveBeenCalled();
    else expect(onAnswerBoardItem).toHaveBeenCalledWith("board-item");
    if (handled) expect(onOpen).not.toHaveBeenCalled();
    else
      expect(onOpen).toHaveBeenCalledWith({ environmentId, threadId: "Board Question" }, "sales");
  },
);

it.each([null, "board-item"])(
  "opens the thread for runtime or non-board questions (%s)",
  (itemId) => {
    transport.rows = [
      {
        ...session("Thread Question", "waiting"),
        itemId,
        pendingRequests: itemId ? ["runtime-question"] : [],
      },
    ];
    onAnswerBoardItem.mockReturnValue(true);
    render(null, environmentId, true);
    act(() => buttonNamed(container, "Answer")!.click());
    expect(onAnswerBoardItem).not.toHaveBeenCalled();
    expect(onOpen).toHaveBeenCalledWith({ environmentId, threadId: "Thread Question" }, "sales");
  },
);

it("resumes stopped work and refreshes after success", async () => {
  render();
  await act(async () => buttonNamed(container, "Resume")!.click());
  expect(transport.send).toHaveBeenCalledWith({
    environmentId,
    input: { threadId: "Stopped Work", action: "resume" },
  });
  expect(transport.refresh).toHaveBeenCalledOnce();
});

it("archives a stopped row and removes it when the list refreshes", async () => {
  transport.refresh.mockImplementationOnce(() => {
    transport.rows = transport.rows.filter((row) => row.threadId !== "Stopped Work");
  });
  render();
  expect(container.textContent).toContain("Stopped Work");
  await act(async () => buttonNamed(container, "Archive")!.click());
  expect(transport.send).toHaveBeenCalledWith({
    environmentId,
    input: { threadId: "Stopped Work", action: "archive" },
  });
  expect(transport.refresh).toHaveBeenCalledOnce();
  expect(container.textContent).not.toContain("Stopped Work");
  expect(container.textContent).toContain("Finished Work");
});

it("archives only visible finished sessions and preserves partial refusals", async () => {
  transport.rows = [
    session("Accepted Work", "finished"),
    session("Protected Work", "finished"),
    session("Hidden Company", "finished", "agent", "engineering"),
    session("Personal Work", "finished", "you", null),
  ];
  transport.send
    .mockResolvedValueOnce({ _tag: "Success", value: { ok: true } })
    .mockResolvedValueOnce({ _tag: "Failure", cause: Cause.fail(new Error("Protected session")) });
  render(new Set(["sales"]));
  await act(async () => buttonNamed(container, "Archive All")!.click());
  expect(transport.send.mock.calls.map(([target]) => target.input)).toEqual([
    { threadId: "Accepted Work", action: "archive" },
    { threadId: "Protected Work", action: "archive" },
  ]);
  expect(container.textContent).toContain(
    "Archive Requested for 1 Session. 1 Session Could Not Be Archived.",
  );
  expect(container.textContent).toContain("Protected Work");
  expect(container.querySelectorAll(".calm-row .calm-actions button")).toHaveLength(2);
  expect(transport.refresh).toHaveBeenCalledOnce();
});

it("archives only sessions started by you when that filter is selected", async () => {
  transport.rows = [
    session("Agent Work", "finished"),
    session("Your Work", "finished", "you", null),
  ];
  render();
  act(() => buttonNamed(container, "Started by You")!.click());
  await act(async () => buttonNamed(container, "Archive All")!.click());
  expect(transport.send).toHaveBeenCalledOnce();
  expect(transport.send).toHaveBeenCalledWith({
    environmentId,
    input: { threadId: "Your Work", action: "archive" },
  });
});

it("reports a fully refused archive without claiming any session changed", async () => {
  transport.send.mockResolvedValue({
    _tag: "Failure",
    cause: Cause.fail(new Error("Protected session")),
  });
  render();
  await act(async () => buttonNamed(container, "Archive All")!.click());
  expect(container.textContent).toContain(
    "Archive Requested for 0 Sessions. 1 Session Could Not Be Archived.",
  );
  expect(container.textContent).toContain("Finished Work");
  expect(transport.refresh).not.toHaveBeenCalled();
});

it("keeps refused work visible and hides technical output inside a closed disclosure", async () => {
  transport.send.mockResolvedValue({
    _tag: "Failure",
    cause: Cause.fail({ reason: "invalid_state", detail: "A decision still needs your answer." }),
  });
  render();
  await act(async () => buttonNamed(container, "Resume")!.click());
  expect(container.textContent).toContain("A decision still needs your answer.");
  expect(container.textContent).toContain("Stopped Work");
  expect(transport.refresh).not.toHaveBeenCalled();
  expect(transport.send).toHaveBeenCalledOnce();
  expect(container.querySelector("details")?.open).toBe(false);
});

it("blocks duplicate actions until the first response arrives", async () => {
  let finish!: (value: unknown) => void;
  transport.send.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  render();
  act(() => {
    buttonNamed(container, "Resume")!.click();
    buttonNamed(container, "Resume")!.click();
  });
  expect(transport.send).toHaveBeenCalledOnce();
  expect(buttonNamed(container, "Resume")!.disabled).toBe(true);
  await act(async () => finish({ _tag: "Success", value: { ok: true } }));
  expect(buttonNamed(container, "Resume")!.disabled).toBe(false);
});

it("does not show another environment's data when there is no connection", () => {
  render(null, null);
  expect(container.querySelectorAll(".calm-row")).toHaveLength(0);
  expect(container.textContent).toContain("Connect an environment");
});

it("responds to thread updates only in a visible window and catches up on return", () => {
  vi.useFakeTimers();
  try {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    render();
    transport.rows = [...transport.rows];
    transport.changed();
    vi.advanceTimersByTime(200);
    expect(transport.refresh).toHaveBeenCalledOnce();
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    transport.rows = [];
    transport.changed();
    vi.advanceTimersByTime(11000);
    expect(transport.refresh).toHaveBeenCalledOnce();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(transport.refresh).toHaveBeenCalledTimes(2);
    render(null, null);
    vi.advanceTimersByTime(11000);
    expect(transport.refresh).toHaveBeenCalledTimes(2);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it("opens the running conversation directly without interrupting it", () => {
  render();
  act(() => buttonNamed(container, /^Live Work/)!.click());
  expect(onOpen).toHaveBeenCalledWith({ environmentId, threadId: "Live Work" }, "sales");
  expect(transport.send).not.toHaveBeenCalled();
});

it("bounds completed history without concealing decisions or changing archive scope", () => {
  transport.rows = [
    ...Array.from({ length: 35 }, (_, i) => session("Report " + i, "finished")),
    session("Review This", "waiting"),
  ];
  render();
  expect(container.querySelectorAll(".calm-row")).toHaveLength(13);
  expect(container.textContent).toContain("Review This");
  expect(buttonNamed(container, "Archive All 35")).toBeDefined();
  act(() => buttonNamed(container, "Show More Finished Sessions")!.click());
  expect(container.querySelectorAll(".calm-row")).toHaveLength(25);
});
