import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { makeThreadFixture } from "../../test-fixtures";
import {
  isSidebarThreadShelvedAsSettled,
  resolveSidebarThreadSection,
  resolveSidebarThreadStatus,
} from "../Sidebar.logic";
import { expect, it } from "vite-plus/test";
import {
  countSidebarThreadsByFilter,
  filterSidebarThreadsByStatus,
  splitSidebarSettledGroup,
} from "./threadStatusFilter";
const done = {
  id: "done",
  latestRun: { status: "completed", completedAt: "2026-10-22T10:00:00Z" },
  lastVisitedAt: "2026-10-21T10:00:00Z",
};
it("desktop filters and counts use shared priorities below the pins", () => {
  const threads = [
    { id: "pin", pinnedAt: "2026-10-22" },
    done,
    { id: "working", runtime: { status: "running" } },
    { id: "input", hasPendingApprovals: true },
  ];
  expect(filterSidebarThreadsByStatus(threads, "all").map((t) => t.id)).toEqual([
    "pin",
    "input",
    "done",
    "working",
  ]);
  expect(countSidebarThreadsByFilter(threads)).toMatchObject({
    all: 4,
    "needs-input": 1,
    "ready-review": 1,
    running: 1,
    earlier: 1,
    unread: 1,
    pinned: 1,
  });
  expect(filterSidebarThreadsByStatus(threads, "pinned").map((t) => t.id)).toEqual(["pin"]);
});
// Owner, 2026-10-26: "When I also pin an item, it no longer moves it to the top like it used too."
it("pinning moves a thread to the top of every view and unpinning returns it to its place", () => {
  const older = { id: "older", createdAt: "2026-10-20T10:00:00Z" };
  const newer = { id: "newer", createdAt: "2026-10-21T10:00:00Z" };
  const input = { id: "input", hasPendingApprovals: true };
  const review = { ...done, id: "review" };
  const fresh = {
    ...done,
    id: "fresh",
    latestRun: { status: "completed", completedAt: "2026-10-23T10:00:00Z" },
  };
  const ids = (threads: readonly { id: string }[], filter: "all" | "earlier" | "unread") =>
    filterSidebarThreadsByStatus(threads, filter).map((t) => t.id);

  expect(ids([input, review, newer, older], "all")).toEqual(["input", "review", "newer", "older"]);
  // The sidebar passes pins first, in their arranged order; attention must not reorder them.
  const pinnedOlder = { ...older, pinnedAt: "2026-10-26T09:00:00Z" };
  const pinnedReview = { ...review, pinnedAt: "2026-10-26T08:00:00Z" };
  const pinned = [pinnedOlder, pinnedReview, input, fresh, newer];
  expect(ids(pinned, "all")).toEqual(["older", "review", "input", "fresh", "newer"]);
  expect(ids(pinned, "earlier")).toEqual(["older", "newer"]);
  expect(ids(pinned, "unread")).toEqual(["review", "fresh"]);
  // Unpinned again, each returns to its sorted place.
  expect(ids([input, review, newer, older], "all")).toEqual(["input", "review", "newer", "older"]);
});
// Owner, 2026-10-27: "i want to be able to manyally reorder the side bar items too".
it("My order keeps the user's order in every view, pins still first", () => {
  const input = { id: "input", hasPendingApprovals: true };
  const review = { ...done, id: "review" };
  const quiet = { id: "quiet", createdAt: "2026-10-20T10:00:00Z" };
  const pin = { id: "pin", pinnedAt: "2026-10-26T09:00:00Z" };
  const mine = [pin, quiet, review, input];
  const ids = (filter: "all" | "unread", order?: "attention" | "manual") =>
    filterSidebarThreadsByStatus(mine, filter, order).map((t) => t.id);
  expect(ids("all")).toEqual(["pin", "input", "review", "quiet"]);
  expect(ids("all", "manual")).toEqual(["pin", "quiet", "review", "input"]);
  expect(ids("unread", "manual")).toEqual(["review"]);
});
// Owner, 2026-11-24: "I want to sort by last update and there is no option to do that".
it("Last Updated puts the newest activity first whatever its status, pins still first", () => {
  const input = { id: "input", hasPendingApprovals: true, createdAt: "2026-10-20T08:00:00Z" };
  const replied = {
    id: "replied",
    createdAt: "2026-10-19T08:00:00Z",
    latestUserMessageAt: "2026-10-26T12:00:00Z",
  };
  const ran = {
    id: "ran",
    createdAt: "2026-10-19T09:00:00Z",
    latestRun: { status: "completed", completedAt: "2026-10-25T12:00:00Z" },
    lastVisitedAt: "2026-10-25T13:00:00Z",
  };
  const fresh = { id: "fresh", createdAt: "2026-10-24T08:00:00Z" };
  const pin = { id: "pin", pinnedAt: "2026-10-26T09:00:00Z", createdAt: "2026-10-01T08:00:00Z" };
  const threads = [input, pin, fresh, ran, replied];
  expect(filterSidebarThreadsByStatus(threads, "all", "recent").map((t) => t.id)).toEqual([
    "pin",
    "replied",
    "ran",
    "fresh",
    "input",
  ]);
  expect(filterSidebarThreadsByStatus(threads, "all").map((t) => t.id)[1]).toBe("input");
});
it("marking read removes completed work from review without settling it", () => {
  const read = { ...done, lastVisitedAt: "2026-10-22T11:00:00Z" };
  expect(filterSidebarThreadsByStatus([read], "ready-review")).toEqual([]);
  expect(filterSidebarThreadsByStatus([read], "earlier")).toEqual([read]);
  expect(read).not.toHaveProperty("settledOverride");
});

it("Working results and counts exclude closed sessions and idle completed sessions", () => {
  const threads = [
    { id: "active", runtime: { status: "running" } },
    { id: "archived", runtime: { status: "running" }, archivedAt: "2026-10-22" },
    { id: "settled", runtime: { status: "running" }, settledOverride: "settled" },
    { ...done, runtime: { status: "idle" } },
  ];
  expect(filterSidebarThreadsByStatus(threads, "running").map((t) => t.id)).toEqual(["active"]);
  expect(countSidebarThreadsByFilter(threads).running).toBe(1);
  expect(filterSidebarThreadsByStatus(threads, "done").map((t) => t.id)).toEqual(["settled"]);
});

// Exercise the same roster aggregation used by the server shell, then the
// row status and Working filter together as delegated children finish.
it.each(["pending", "running", "waiting", "completed", "failed", "cancelled", "idle"] as const)(
  "tracks a delegated child in %s without treating an idle parent as active",
  (childStatus) => {
    const pendingBackgroundTasks = derivePendingBackgroundWork({
      latestRun: { id: RunId.make("parent-run"), ordinal: 1, status: "completed" },
      providerThreads: [],
      turnItems: [
        {
          id: "delegated-review",
          type: "subagent",
          status: childStatus,
          title: "Review changes",
          childThreadId: ThreadId.make("child"),
        },
      ],
    });
    const parent = {
      ...makeThreadFixture(),
      runtime: null,
      pendingBackgroundTasks,
    };
    const active = ["pending", "running", "waiting"].includes(childStatus);
    expect(pendingBackgroundTasks).toHaveLength(active ? 1 : 0);
    expect(resolveSidebarThreadStatus(parent)).toBe(active ? "waiting" : "ready");
    expect(filterSidebarThreadsByStatus([parent], "running")).toHaveLength(active ? 1 : 0);
    expect(countSidebarThreadsByFilter([parent]).running).toBe(active ? 1 : 0);
    expect(
      filterSidebarThreadsByStatus(
        [
          { ...parent, archivedAt: "2026-10-23" },
          { ...parent, settledOverride: "settled" },
        ],
        "running",
      ),
    ).toEqual([]);
  },
);

it.each(["preparing", "queued", "starting", "running", "waiting", "idle", "completed"] as const)(
  "keeps the foreground %s indicator consistent with Working results",
  (status) => {
    const thread = makeThreadFixture({
      runtime: {
        status,
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-10-23T10:00:00Z",
      },
    });
    const active = status !== "idle" && status !== "completed";
    expect(resolveSidebarThreadStatus(thread)).toBe(active ? "working" : "ready");
    expect(countSidebarThreadsByFilter([thread]).running).toBe(active ? 1 : 0);
  },
);

it("shows queued work before the runtime starts, then clears it when the queue drains", () => {
  const thread = { ...makeThreadFixture(), runtime: null, hasQueuedMessages: true };
  expect(resolveSidebarThreadStatus(thread)).toBe("working");
  expect(countSidebarThreadsByFilter([thread]).running).toBe(1);
  const drained = { ...thread, hasQueuedMessages: false };
  expect(resolveSidebarThreadStatus(drained)).toBe("ready");
  expect(countSidebarThreadsByFilter([drained]).running).toBe(0);
});

it("All keeps live work in the list and folds the settled shelf into its own group", () => {
  const base = makeThreadFixture();
  const make = (id: string, overrides: Partial<typeof base> = {}) => ({
    ...base,
    id: ThreadId.make(id),
    runtime: null,
    ...overrides,
  });
  const settled = { settledOverride: "settled" as const };
  const threads = [
    make("live", { latestRun: { ...base.latestRun!, completedAt: "2026-10-23T10:00:00Z" } }),
    make("settled", settled),
    // A pin beats settlement: the row stays where the user put it, with its pin.
    make("pinned-settled", { ...settled, pinnedAt: "2026-10-22T00:00:00Z" }),
    // Settled mid-run stays in view until the run ends.
    make("running-settled", {
      ...settled,
      runtime: makeThreadFixture({
        runtime: {
          ...makeThreadFixture().runtime!,
          status: "running",
          activeRunId: RunId.make("run-1"),
        },
      }).runtime,
    }),
  ];
  // The sidebar's shelf rule (no snooze in this fixture set).
  const settledKeys = new Set(
    threads
      .filter(
        (thread) =>
          resolveSidebarThreadSection({
            snoozed: false,
            settled: isSidebarThreadShelvedAsSettled(thread),
            pinned: thread.pinnedAt != null,
          }) === "settled",
      )
      .map((thread) => thread.id),
  );
  expect([...settledKeys]).toEqual(["settled"]);
  const split = (filter: "all" | "done", isSearching = false) =>
    splitSidebarSettledGroup({
      threads: filterSidebarThreadsByStatus(threads, filter),
      filter,
      isSearching,
      settledKeys,
      keyOf: (thread) => thread.id,
    });

  const all = split("all");
  expect(all.groupsSettled).toBe(true);
  expect(all.list.map((thread) => thread.id)).not.toContain("settled");
  expect(all.list.map((thread) => thread.id)).toEqual(
    expect.arrayContaining(["live", "pinned-settled", "running-settled"]),
  );
  // Search and the Settled chip show settled threads inline, expanded.
  expect(split("all", true).groupsSettled).toBe(false);
  expect(split("all", true).list.map((thread) => thread.id)).toContain("settled");
  expect(split("done").groupsSettled).toBe(false);
  expect(split("done").list.map((thread) => thread.id)).toContain("settled");
});
it("Hide automation keeps scheduled, Director, and agent-spawned threads out until one needs you", () => {
  const threads = [
    { id: "mine" },
    { id: "cron", source: { origin: "scheduled" } },
    { id: "cron-asks", source: { origin: "scheduled" }, hasPendingUserInput: true },
    { id: "director-worker:1" },
    { id: "agent-launched", source: { createdBy: "agent", creationSource: "mcp" } },
    {
      id: "agent-asks",
      source: { createdBy: "agent", creationSource: "mcp" },
      hasPendingApprovals: true,
    },
    { id: "legacy-import", source: { createdBy: "system", creationSource: "server" } },
  ];
  const ids = (list: readonly { id: string }[]) => list.map((t) => t.id).toSorted();
  expect(ids(filterSidebarThreadsByStatus(threads, "all", "attention", true))).toEqual([
    "agent-asks",
    "cron-asks",
    "legacy-import",
    "mine",
  ]);
  expect(ids(filterSidebarThreadsByStatus(threads, "all"))).toHaveLength(7);
  expect(ids(filterSidebarThreadsByStatus(threads, "automation", "attention", true))).toEqual([
    "agent-asks",
    "agent-launched",
    "cron",
    "cron-asks",
    "director-worker:1",
  ]);
  expect(countSidebarThreadsByFilter(threads).automation).toBe(5);
  expect(countSidebarThreadsByFilter(threads, true)).toMatchObject({
    all: 4,
    automation: 5,
    "needs-me": 2,
    "needs-input": 2,
  });
});
