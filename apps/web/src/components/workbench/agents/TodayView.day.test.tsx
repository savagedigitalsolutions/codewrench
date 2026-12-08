// @vitest-environment jsdom
import { DirectorItemId, ThreadId, type AgentTaskItem } from "@t3tools/contracts";
import { makeBoard, makeItem } from "@t3tools/shared/director2Fixtures";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { TodayView } from "./TodayView";
import { buttonNamed, todayProps } from "./director2.testUtils";
import { useWorkbenchStore } from "../workbenchStore";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
it("shows the five newest finishes, expands to today's six and opens finished work", () => {
  // "Today" starts at the viewer's local midnight, whatever time zone the test runs in.
  const midnight = new Date(Date.parse("2026-10-30T10:00:00Z"));
  midnight.setHours(0, 0, 0, 0);
  const iso = (ms: number) => new Date(ms).toISOString();
  const done = Array.from({ length: 6 }, (_, i) =>
    makeItem({
      id: DirectorItemId.make("done-" + i),
      title: "Finished " + i,
      state: "done",
      threadId: ThreadId.make("thread-" + i),
      updatedAt: iso(midnight.getTime() + (i + 1) * 1000),
    }),
  );
  const props = todayProps(
    makeBoard({
      items: [
        ...done,
        // One minute before midnight: inside the last 24 hours, but not today.
        makeItem({
          state: "done",
          title: "Yesterday",
          updatedAt: iso(midnight.getTime() - 60_000),
        }),
      ],
    }),
  );
  act(() => root.render(<TodayView {...props} />));
  const section = [...container.querySelectorAll("section.calm-section")].find(
    (candidate) => candidate.querySelector("h2")?.textContent === "Finished Today",
  )!;
  expect(section.querySelectorAll("li")).toHaveLength(5);
  expect(section.querySelector("li")?.textContent).toContain("Finished 5");
  act(() => buttonNamed(container, "Show All 6")!.click());
  expect(section.querySelectorAll("li")).toHaveLength(6);
  expect(section.textContent).not.toContain("Yesterday");
  act(() => buttonNamed(container, "Finished 1")!.click());
  expect(props.onOpen).toHaveBeenCalledWith(
    { environmentId: props.environmentId, threadId: "thread-1" },
    "agent-desk",
  );
  act(() => buttonNamed(container, "Show Less")!.click());
  expect(section.querySelectorAll("li")).toHaveLength(5);
});

it("opens a waiting decision from its row and detail sheet", async () => {
  const threadId = ThreadId.make("director-worker:wake:weekly");
  const props = todayProps(
    makeBoard({ items: [makeItem({ state: "needs_owner", title: "Publish", threadId })] }),
  );
  act(() => root.render(<TodayView {...props} />));
  act(() => buttonNamed(container, "Open Thread")!.click());
  expect(props.onOpen).toHaveBeenCalledWith(
    { environmentId: props.environmentId, threadId },
    "agent-desk",
  );
  await act(async () =>
    container.querySelector<HTMLButtonElement>(".calm-decision-trigger")!.click(),
  );
  const sheet = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(buttonNamed(sheet, "Watch")).toBeUndefined();
  act(() => buttonNamed(sheet, "Open Thread")!.click());
  expect(props.onOpen).toHaveBeenCalledTimes(2);
});

it("keeps running work watchable and opens the full session list", () => {
  const props = todayProps(
    makeBoard({
      items: [
        makeItem({
          state: "running",
          title: "Review the Quote",
          costUsd: 13,
          startedAt: "2026-10-30T09:48:00Z",
          threadId: ThreadId.make("run-thread"),
        }),
      ],
    }),
  );
  act(() => root.render(<TodayView {...props} />));
  expect(container.textContent).toContain("1 job is running.");
  const age = container.querySelector('[data-status="working"] .calm-decision-age');
  expect(age?.textContent).toBe("Working for 12m");
  expect(age?.querySelector(".sr-only")?.textContent).toBe("Working for ");
  expect(container.textContent).not.toContain("$13");
  act(() => buttonNamed(container, "Watch")!.click());
  expect(useWorkbenchStore.getState().watchedItem).toMatchObject({ threadId: "run-thread" });
  act(() => buttonNamed(container, "All Sessions")!.click());
  expect(props.onShowSessions).toHaveBeenCalledOnce();
});

const task = (overrides: Partial<AgentTaskItem>): AgentTaskItem => ({
  key: "thread:task-1",
  section: "working",
  source: "thread",
  title: "Update the Gallery",
  agentId: "agent-desk",
  ownerLabel: null,
  need: null,
  detail: "Running the gallery tests",
  startedAt: "2026-10-30T09:40:00Z",
  updatedAt: "2026-10-30T09:55:00Z",
  threadId: "task-thread",
  ...overrides,
});

it("still lists the agents' own work while the board loads or fails", () => {
  const props = {
    ...todayProps(null),
    otherWorking: [
      task({}),
      task({ key: "thread:task-2", title: "Write the Post", pausedForLimit: true, threadId: null }),
    ],
  };
  for (const state of [{ boardLoading: true }, { boardError: "Error: board" }]) {
    act(() => root.render(<TodayView {...props} {...state} />));
    const headings = [...container.querySelectorAll("h2")].map((h) => h.textContent);
    expect(headings).toContain("Working On");
    expect(headings).toContain("Stuck and Why");
    expect(headings).not.toContain("Finished Today");
    expect(container.querySelector('[data-status="task"]')?.textContent).toContain(
      "Update the Gallery",
    );
    expect(container.textContent).not.toContain("No agent is working");
  }
  // A paused task with no conversation opens that agent's work.
  act(() => buttonNamed(container, "View Work")!.click());
  expect(props.onShowWork).toHaveBeenCalledWith("agent-desk");
  act(() => buttonNamed(container, "All Sessions")!.click());
  expect(props.onShowSessions).toHaveBeenCalledOnce();
});

it("names the model a job runs on and who asked for work no agent owns", () => {
  const props = todayProps(
    makeBoard({
      items: [
        makeItem({
          state: "running",
          title: "Review the Quote",
          startedAt: "2026-10-30T09:48:00Z",
          ranOn: {
            modelName: "Fable 5.2",
            accountName: null,
            selection: { instanceId: "claudeAgent" },
          } as never,
        }),
        makeItem({
          id: DirectorItemId.make("unowned"),
          state: "queued",
          title: "Fix the Footer",
          holdReason: "no_lane",
          laneAgentId: null,
          requestedByAgentId: "agent-desk",
        }),
      ],
    }),
  );
  act(() => root.render(<TodayView {...props} />));
  expect(container.querySelector('[data-status="working"] small')?.textContent).toContain(
    "Fable 5.2 on Claude 1",
  );
  const stuck = container.querySelector('[data-status="stuck"]')!;
  expect(stuck.textContent).toMatch(/Requested by \w/);
  act(() => buttonNamed(stuck as HTMLElement, "View Work")!.click());
  expect(props.onShowWork).toHaveBeenCalledWith("agent-desk");
});
