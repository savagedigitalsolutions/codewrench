import { notNowKey } from "@t3tools/client-runtime/operations/agent-tasks";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { ProviderInstanceId, RunId, ThreadId, type AgentTaskItem } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import {
  groupInboxThreads,
  inboxAction,
  inboxCoveredThreadKeys,
  inboxHelpersByThread,
  inboxNotNowKeys,
  inboxStateOf,
  inboxThreadKey,
  inboxWaitingCount,
} from "./workspaceInbox.logic";

const NOW = Date.parse("2026-12-19T12:00:00Z");
const RUN = RunId.make("run-1");
const at = (hour: number) => `2026-12-19T${String(hour).padStart(2, "0")}:00:00.000Z`;

const run = (
  status: NonNullable<EnvironmentThreadShell["latestRun"]>["status"],
  completedAt: string | null = at(9),
): EnvironmentThreadShell["latestRun"] => ({
  runId: RUN,
  status,
  requestedAt: at(8),
  startedAt: at(8),
  completedAt,
  assistantMessageId: null,
});
const runtime = (
  status: NonNullable<EnvironmentThreadShell["runtime"]>["status"],
  lastErrorClass: NonNullable<EnvironmentThreadShell["runtime"]>["lastErrorClass"] = null,
): EnvironmentThreadShell["runtime"] => ({
  status,
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: null,
  lastError: null,
  lastErrorClass,
  updatedAt: at(9),
});
const thread = (id: string, overrides: Partial<EnvironmentThreadShell> = {}) =>
  makeThreadFixture({
    id: ThreadId.make(id),
    latestRun: run("completed"),
    runtime: runtime("idle"),
    ...overrides,
  });
const failed = { latestRun: run("failed"), runtime: runtime("failed") };

function grouped(threads: ReadonlyArray<EnvironmentThreadShell>, hideAutomation = false) {
  const groups = groupInboxThreads(threads, { nowMs: NOW, hideAutomation });
  const ids = (list: ReadonlyArray<EnvironmentThreadShell>) => list.map(({ id }) => String(id));
  return {
    decide: ids(groups.decide),
    issues: ids(groups.issues),
    working: ids(groups.working),
    finished: ids(groups.finished),
    waiting: inboxWaitingCount(groups),
  };
}

it("puts each session under what it needs, and counts only what waits on the user", () => {
  const access = thread("access");
  expect(
    grouped([
      thread("approval", { hasPendingApprovals: true }),
      thread("question", { hasPendingUserInput: true, runtime: runtime("running") }),
      {
        ...access,
        source: {
          ...access.source,
          pendingAccessRequest: { kind: "spend", id: "a", createdAt: at(9) },
        },
      },
      thread("plan", { interactionMode: "plan", hasActionableProposedPlan: true }),
      thread("failed", failed),
      thread("running", { latestRun: run("running", null), runtime: runtime("running") }),
      thread("helpers", { pendingBackgroundTasks: [{ kind: "subagent", taskId: "t" }] }),
      thread("done"),
      thread("never-ran", { latestRun: null }),
    ]),
  ).toEqual({
    decide: ["access", "approval", "plan", "question"],
    issues: ["failed"],
    working: ["helpers", "running"],
    finished: ["done"],
    waiting: 5,
  });
});

it("keeps a failure the user has opened until it is settled", () => {
  const opened = { ...failed, lastVisitedAt: at(11) };
  expect(grouped([thread("failed", opened)]).issues).toEqual(["failed"]);
  expect(grouped([thread("failed", { ...opened, settledOverride: "settled" })])).toMatchObject({
    issues: [],
    finished: [],
  });
});

it("lists a session a restart cut off until it runs again", () => {
  const cut = (id: string, overrides: Partial<EnvironmentThreadShell> = {}) => {
    const base = thread(id, { latestRun: run("cancelled"), ...overrides });
    return { ...base, source: { ...base.source, stoppedByRestart: true } };
  };
  expect(
    grouped([
      cut("cut"),
      cut("running-again", { latestRun: run("running", null), runtime: runtime("running") }),
      cut("put-away", { settledOverride: "settled" }),
    ]),
  ).toMatchObject({ issues: ["cut"], working: ["running-again"], finished: [] });
});

it("asks for recovery from a usage limit only when the session will not resume by itself", () => {
  const limited = { latestRun: run("failed"), runtime: runtime("failed", "usage_limit") };
  const recovery = { runId: RUN, autoResume: true } as EnvironmentThreadShell["limitRecovery"];
  expect(
    grouped([
      thread("stuck", limited),
      thread("resumes", { ...limited, limitRecovery: recovery! }),
      thread("stale", {
        ...limited,
        limitRecovery: { ...recovery!, runId: RunId.make("older-run") },
      }),
    ]),
  ).toMatchObject({ issues: ["stale", "stuck"], working: ["resumes"] });
});

it("leaves out sessions that were put away, and helpers' own threads", () => {
  const root = ThreadId.make("root");
  expect(
    grouped([
      thread("archived", { archivedAt: at(10), hasPendingApprovals: true }),
      thread("settled", { settledOverride: "settled" }),
      thread("snoozed", { snoozedUntil: "2026-12-20T12:00:00Z", snoozedAt: at(10) }),
      thread("helper", {
        hasPendingApprovals: true,
        lineage: { rootThreadId: root, parentThreadId: root, relationshipToParent: "subagent" },
      }),
    ]),
  ).toEqual({ decide: [], issues: [], working: [], finished: [], waiting: 0 });
  expect(
    grouped([
      thread("asks", {
        snoozedUntil: "2026-12-20T12:00:00Z",
        snoozedAt: at(10),
        hasPendingUserInput: true,
      }),
    ]).decide,
  ).toEqual(["asks"]);
});

it("hides automation only while it needs nothing, opened failures included", () => {
  const automated = (id: string, overrides: Partial<EnvironmentThreadShell> = {}) => {
    const base = thread(id, overrides);
    return { ...base, source: { ...base.source, createdBy: "agent" as const } };
  };
  const threads = [
    automated("quiet"),
    automated("asks", { hasPendingUserInput: true }),
    automated("broke", { ...failed, lastVisitedAt: at(11) }),
  ];
  expect(grouped(threads, true)).toMatchObject({
    decide: ["asks"],
    issues: ["broke"],
    finished: [],
  });
  expect(grouped(threads, false)).toMatchObject({ decide: ["asks"], finished: ["quiet"] });
});

it("lists the newest activity first", () => {
  expect(
    grouped([
      thread("older", { latestUserMessageAt: at(8), latestRun: run("completed", at(8)) }),
      thread("newer", { latestUserMessageAt: at(8), latestRun: run("completed", at(11)) }),
    ]).finished,
  ).toEqual(["newer", "older"]);
});

it.each([
  ["a parent that needs recovery", failed, ["parent", "stopped"]],
  ["not a parent that only asks a question", { hasPendingUserInput: true }, ["parent"]],
])("covers a stopped helper with %s", (_label, parentState, expected) => {
  const parent = thread("parent", parentState);
  const helper = (id: string, overrides: Partial<EnvironmentThreadShell> = {}) =>
    thread(id, {
      ...failed,
      lineage: {
        parentThreadId: parent.id,
        relationshipToParent: "subagent",
        rootThreadId: parent.id,
      },
      ...overrides,
    });
  const threads = [parent, helper("stopped"), helper("asking", { hasPendingUserInput: true })];
  const covered = inboxCoveredThreadKeys(
    groupInboxThreads(threads, { nowMs: NOW, hideAutomation: false }),
    threads,
  );
  expect([...covered].map((key) => key.split("|")[1]).sort()).toEqual(expected);
});

it("lists delegated and provider-started helpers once each, while they work", () => {
  const parentId = ThreadId.make("parent");
  const lineage = {
    parentThreadId: parentId,
    relationshipToParent: "subagent",
    rootThreadId: parentId,
  } as const;
  const working = { latestRun: run("running", null), runtime: runtime("running"), lineage };
  const task = (taskId: string, childThreadId?: string) => ({
    taskId,
    kind: "subagent" as const,
    description: taskId,
    ...(childThreadId ? { childThreadId: ThreadId.make(childThreadId) } : {}),
  });
  const threads = [
    thread("parent", { pendingBackgroundTasks: [task("native"), task("twice", "delegated")] }),
    thread("delegated", working),
    thread("finished-helper", { lineage }),
  ];
  const helpers = inboxHelpersByThread(threads);
  expect([...helpers.values()].map((list) => list.map(({ id }) => id))).toEqual([
    ["delegated", "native"],
  ]);
  // Its own turn is over, but the work is not.
  expect(grouped([thread("parent"), thread("delegated", working)])).toMatchObject({
    working: ["parent"],
    finished: [],
  });
});

it("puts a session off until it asks something new, and stops counting it", () => {
  const item = (threadId: string, requestId: string, overrides: Partial<AgentTaskItem> = {}) =>
    ({
      key: `thread:${threadId}`,
      source: "thread",
      threadId,
      request: { id: requestId },
      ...overrides,
    }) as AgentTaskItem;
  const asks = thread("asks", { hasPendingApprovals: true });
  const threads = [asks, thread("broke", failed), thread("done")];
  const group = (items: ReadonlyArray<AgentTaskItem>, putOff: ReadonlySet<string>) => {
    const keys = inboxNotNowKeys([{ environmentId: asks.environmentId, items }]);
    const groups = groupInboxThreads(threads, {
      nowMs: NOW,
      hideAutomation: false,
      isPutOff: ({ environmentId, id }) =>
        keys.get(inboxThreadKey(environmentId, id))?.every((key) => putOff.has(key)) ?? false,
    });
    return {
      decide: groups.decide.map(({ id }) => String(id)),
      later: groups.later.map(({ id }) => String(id)),
      waiting: inboxWaitingCount(groups),
    };
  };
  const first = item("asks", "first");
  const putOff = new Set([notNowKey(first)]);
  expect(group([first], putOff)).toEqual({ decide: [], later: ["asks"], waiting: 1 });
  expect(group([item("asks", "second")], putOff)).toEqual({
    decide: ["asks"],
    later: [],
    waiting: 2,
  });
  // A check-in from the same session is the sidebar's to list, and does not hold the session.
  expect(group([item("asks", "x", { source: "check-in" })], putOff).decide).toEqual(["asks"]);
});

it("keeps a put-off parent covering its stopped helper", () => {
  const parent = thread("parent", failed);
  const helper = thread("helper", {
    ...failed,
    lineage: {
      parentThreadId: parent.id,
      relationshipToParent: "subagent",
      rootThreadId: parent.id,
    },
  });
  const groups = groupInboxThreads([parent, helper], {
    nowMs: NOW,
    hideAutomation: false,
    isPutOff: ({ id }) => id === parent.id,
  });
  expect(groups.later).toHaveLength(1);
  expect(inboxCoveredThreadKeys(groups, [parent, helper])).toContain(
    inboxThreadKey(helper.environmentId, helper.id),
  );
});

it("lists an agent's session only while it needs the user", () => {
  const asks = { hasPendingUserInput: true };
  const threads = [
    thread("asks", asks),
    thread("failed", failed),
    thread("not-asking", failed),
    thread("running", { latestRun: run("running", null), runtime: runtime("running") }),
    thread("done"),
    thread("director-worker:run", asks),
    thread("mine", asks),
  ];
  const groups = groupInboxThreads(threads, {
    nowMs: NOW,
    hideAutomation: false,
    isAgentOwned: ({ id }) => id !== "mine",
    isAsking: ({ id }) => id !== "not-asking",
  });
  expect(Object.values(groups).map((list) => list.map(({ id }) => String(id)))).toEqual([
    ["asks", "mine"],
    ["failed"],
    [],
    [],
    [],
  ]);
});

it("does not mark work the user stopped as finished", () => {
  expect(
    (["completed", "interrupted", "cancelled"] as const).map((status) =>
      inboxStateOf(thread(status, { latestRun: run(status) }), "finished"),
    ),
  ).toEqual(["finished", "stopped", "stopped"]);
  expect(inboxStateOf(thread("cut", { latestRun: run("cancelled") }), "issues")).toBe("issues");
});

it("keeps a session waiting for its usage limit apart from one at work", () => {
  const waiting = thread("limit", {
    latestRun: run("failed"),
    runtime: runtime("failed", "usage_limit"),
    limitRecovery: { runId: RUN, autoResume: true } as never,
  });
  expect(inboxStateOf(waiting, "working")).toBe("paused");
  expect(inboxStateOf(thread("busy", { latestRun: run("running") }), "working")).toBe("working");
});

it("says what opening each session is for", () => {
  expect(inboxAction(thread("question", { hasPendingUserInput: true }), "decide")).toBe("Answer");
  expect(inboxAction(thread("command", { hasPendingApprovals: true }), "decide")).toBe("Review");
  expect(inboxAction(thread("failed", failed), "issues")).toBe("Recover");
  expect(inboxAction(thread("done"), "finished")).toBeNull();
});
