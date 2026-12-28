import { ThreadId, type DirectorBoard } from "@t3tools/contracts";
import { makeBoard, makeItem } from "@t3tools/shared/director2Fixtures";
import { expect, it } from "vite-plus/test";
import { teamActivity, type TeamSignals } from "./teamActivity";

const now = Date.parse("2026-11-12T14:00:00Z");
const at = (minutes: number) => new Date(now + minutes * 60000).toISOString();
const agentId = "agent-desk";
const thread = {
  key: "thread:one",
  agentId,
  source: "thread" as const,
  title: "Review the Form",
  threadId: "one",
};
const scheduled = (nextRunAt: string | null, state: "on" | "running" | "paused" = "on") => ({
  ...thread,
  source: "schedule" as const,
  title: "Weekly Review",
  schedule: { state, nextRunAt, taskId: "task", cadence: null },
});
function activity(signals: Partial<TeamSignals> = {}, board: DirectorBoard | null = makeBoard()) {
  return teamActivity(
    board,
    {
      threads: new Map(),
      tasks: { working: [], scheduled: [] },
      counts: new Map(),
      checkIns: [],
      connected: true,
      directorCallLive: false,
      ...signals,
    },
    now,
  )(agentId, false);
}
it("uses the earliest live wake and newest valid report for this agent", () => {
  expect(
    activity({
      tasks: {
        working: [],
        scheduled: [scheduled(at(-6), "paused"), scheduled(at(35)), scheduled(at(12))],
      },
      checkIns: [
        { agentId, createdAt: at(-14) },
        { agentId: "other", createdAt: at(-1) },
        { agentId, createdAt: at(-3) },
        { agentId, createdAt: "bad" },
      ],
    }),
  ).toMatchObject({ status: "Idle", wake: "In 12 minutes", lastCheckIn: "3 minutes ago" });
});
it("does not infer lateness from missing history or an invalid wake", () => {
  expect(activity()).toMatchObject({
    status: "Idle",
    wake: "On Demand",
    lastCheckIn: "None Recent",
  });
  expect(
    activity({ tasks: { working: [], scheduled: [scheduled("invalid")] }, checkIns: null }),
  ).toMatchObject({ wake: "Unknown", lastCheckIn: "Unavailable" });
  expect(activity({ tasks: null })).toMatchObject({
    status: "Status Unavailable",
    wake: "Unavailable",
  });
  expect(activity({}, null).status).toBe("Status Unavailable");
});
it("distinguishes paused, late and currently running schedules", () => {
  const show = (state: "on" | "running" | "paused") =>
    activity({ tasks: { working: [], scheduled: [scheduled(at(-9), state)] } });
  expect(show("paused")).toMatchObject({ status: "Paused", wake: "Paused" });
  expect(show("on")).toMatchObject({ status: "Wake Overdue", wake: "Due 9 minutes ago" });
  expect(show("running")).toMatchObject({
    status: "Working",
    wake: "Unknown",
    active: [expect.objectContaining({ title: "Weekly Review" })],
  });
});
it("counts board work, threads and helpers once and preserves a simultaneous ask", () => {
  const board = makeBoard({
    items: [
      makeItem({
        state: "running",
        title: "First",
        startedAt: at(-8),
        threadId: ThreadId.make("one"),
      }),
      makeItem({ state: "verifying", title: "Second", startedAt: at(-4) }),
    ],
  });
  const result = activity(
    {
      counts: new Map([[agentId, { needs: 1 }]]),
      tasks: {
        working: [
          thread,
          { ...thread, title: "Extra", threadId: "two" },
          { ...thread, title: "Helper", source: "helper" },
        ],
        scheduled: [scheduled(at(10), "running")],
      },
    },
    board,
  );
  expect(result.active.map((job) => job.title)).toEqual([
    "First · 8m",
    "Second · Checking · 4m",
    "Extra",
    "Helper",
  ]);
  expect(result.notes).toContain("1 awaiting your input");
  expect(result.status).toBe("Working");
  expect(activity({ connected: false }, board)).toMatchObject({
    status: "Offline",
    active: [],
    wake: "Unavailable",
    lastCheckIn: "Unavailable",
  });
});
it("marks only work past twice the expected duration overdue", () => {
  const running = (age: number) =>
    activity(
      {},
      makeBoard({
        items: [makeItem({ state: "running", expectedMinutes: 10, startedAt: at(-age) })],
      }),
    );
  expect(running(20).status).toBe("Working");
  expect(running(21).status).toBe("Overdue");
});
it("separates waiting on dependencies from a slot, a pause and a usage limit", () => {
  expect(
    activity({}, makeBoard({ items: [makeItem({ holdReason: "dependencies" })] })).status,
  ).toBe("Queued");
  const held = activity(
    {},
    makeBoard({
      items: [makeItem(), makeItem({ holdReason: "waiting_for_slot", title: "Upload" })],
    }),
  );
  expect(held.status).toBe("Capacity Blocked");
  expect(held.notes.join()).toContain("free slot");
  expect(activity({}, makeBoard({ paused: true, items: [makeItem()] })).status).toBe("Paused");
  expect(
    activity({ tasks: { working: [{ ...thread, pausedForLimit: true }], scheduled: [] } }),
  ).toMatchObject({ status: "Capacity Blocked", active: [] });
});

it("reads the activity run on the hidden planner, even with a newer queued request", () => {
  const planner = ThreadId.make("director-planner:agent-desk:codex");
  const show = (
    activityRunStatus: "starting" | "running" | null,
    director = true,
    primary: string | null = null,
  ) =>
    teamActivity(
      makeBoard(),
      {
        threads: new Map([
          [
            planner,
            {
              archivedAt: null,
              deletedAt: null,
              status: "queued",
              activityRunStatus,
              activityRunHoldReason: "Waiting for a free slot",
            },
          ],
        ]),
        tasks: { working: [], scheduled: [] },
        counts: new Map(),
        checkIns: [],
        connected: true,
        directorCallLive: false,
      },
      now,
    )(agentId, director, [planner], primary);
  expect(show("starting")).toMatchObject({
    status: "Capacity Blocked",
    notes: ["Director Planning · Waiting for a free slot"],
    active: [],
  });
  expect(show("running")).toMatchObject({ status: "Working", notes: [] });
  expect(show("running", true, planner).active[0]?.title).toBe("Director Conversation");
  expect(show(null).status).toBe("Queued");
  expect(show("starting", false).status).toBe("Idle");
});
