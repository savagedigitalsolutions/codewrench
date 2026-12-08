import { describe, expect, it } from "vite-plus/test";

import type { AgentTaskItem } from "@t3tools/contracts";

import {
  agentThreadOwners,
  approveDecision,
  buildMadeItems,
  firstSentences,
  notNowKey,
  scheduledWhen,
  scopeAgentTasks,
  splitNotNow,
  stopTarget,
  taskCardActions,
  taskHeadline,
  type TaskThread,
} from "./agentTasks.logic";

const ENV = "env-1";

type Overrides = Partial<Omit<TaskThread, "runtime" | "latestRun">> & {
  runtimeStatus?: string;
  errorClass?: string;
  lastError?: string;
  runStatus?: string;
  parent?: string;
  message?: string;
};

function thread(id: string, overrides: Overrides = {}): TaskThread {
  const {
    runtimeStatus = "completed",
    errorClass,
    lastError,
    runStatus = "completed",
    parent,
    message,
    ...rest
  } = overrides;
  return {
    environmentId: ENV,
    id,
    title: `Title ${id}`,
    archivedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    interactionMode: "default",
    latestRun: {
      runId: `run-${id}`,
      status: runStatus,
      requestedAt: "2026-10-24T08:00:00.000Z",
      startedAt: "2026-10-24T08:00:01.000Z",
      completedAt: null,
      assistantMessageId: null,
    },
    runtime: {
      status: runtimeStatus,
      activeRunId: null,
      providerInstanceId: "codex",
      providerName: null,
      lastError: lastError ?? null,
      lastErrorClass: errorClass ?? null,
      updatedAt: "2026-10-24T08:00:00.000Z",
    },
    pendingBackgroundTasks: [],
    updatedAt: "2026-10-24T08:05:00.000Z",
    settledOverride: null,
    snoozedUntil: null,
    lineage: {
      parentThreadId: parent ?? null,
      relationshipToParent: parent ? "subagent" : null,
      rootThreadId: parent ?? id,
    },
    pullRequests: [],
    latestMessage: message
      ? { id: `msg-${id}`, role: "assistant", text: message, at: "2026-10-24T08:04:00.000Z" }
      : null,
    ...rest,
  } as unknown as TaskThread;
}

const agents = [
  { id: "seo", name: "SEO", primaryThreadId: "agent:seo", threadIds: ["side"] },
  { id: "ops", name: "", primaryThreadId: "agent:ops" },
];
const owners = agentThreadOwners(agents, [{ threadId: "filed", agentId: "ops" }]);

const item = (overrides: Partial<AgentTaskItem> = {}): AgentTaskItem => ({
  key: "thread:t1",
  section: "needs-you",
  source: "thread",
  title: "Deploy check",
  agentId: "seo",
  ownerLabel: null,
  need: null,
  detail: null,
  startedAt: null,
  updatedAt: "2026-10-24T08:00:00.000Z",
  threadId: "t1",
  ...overrides,
});

type Request = NonNullable<AgentTaskItem["request"]>;
const request = (overrides: Partial<Omit<Request, "id">> & { id?: string } = {}): Request =>
  ({
    id: "request-1",
    kind: "command",
    createdAt: "2026-10-24T08:00:00.000Z",
    respondable: true,
    detail: "pnpm test",
    ...overrides,
  }) as NonNullable<AgentTaskItem["request"]>;

describe("taskCardActions", () => {
  it("gives each kind of task the buttons that answer it in place", () => {
    expect(taskCardActions(item({ need: "approval", request: request() }))).toEqual([
      "approve",
      "not-now",
      "close",
      "open",
    ]);
    // An approval only the thread can answer, or one whose provider offers no plain accept.
    expect(
      taskCardActions(item({ need: "approval", request: request({ respondable: false }) })),
    ).toEqual(["not-now", "close", "open"]);
    expect(
      taskCardActions(
        item({
          need: "approval",
          request: request({ options: [{ decision: "decline", label: "No" }] }),
        }),
      ),
    ).toEqual(["not-now", "close", "open"]);
    expect(
      taskCardActions(
        item({
          need: "input",
          request: request({
            kind: "user_input",
            questions: [{ id: "q", header: "Q", question: "Which?", options: [] }],
          }),
        }),
      ),
    ).toEqual(["answer", "not-now", "close", "open"]);
    expect(taskCardActions(item({ need: "plan" }))).toEqual([
      "approve-plan",
      "not-now",
      "close",
      "open",
    ]);
    expect(
      taskCardActions(item({ need: "check-in", source: "check-in", checkInId: "c1" })),
    ).toEqual(["review-check-in", "not-now", "close", "open"]);
    expect(taskCardActions(item({ need: "failed" }))).toEqual([
      "retry",
      "not-now",
      "close",
      "open",
    ]);
    expect(taskCardActions(item({ section: "working" }))).toEqual(["stop", "open"]);
    const completion = { kind: "thread" as const, id: "t1", completedAt: null };
    expect(taskCardActions(item({ section: "ready", completion }))).toEqual([
      "mark-complete",
      "open",
    ]);
    expect(taskCardActions(item({ section: "completed", completion }))).toEqual(["reopen", "open"]);
    expect(taskCardActions(item({ section: "scheduled", threadId: null }))).toEqual([]);
  });
});

describe("stopTarget", () => {
  it("stops a helper's own conversation and never its parent's", () => {
    const helper = (childThreadId: string | null) =>
      item({
        section: "working",
        source: "helper",
        threadId: "parent",
        helper: { parentThreadId: "parent", taskId: "task", childThreadId },
      });
    expect(stopTarget(helper("child"))).toBe("child");
    expect(stopTarget(helper(null))).toBeNull();
    expect(stopTarget(item({ section: "working", source: "director", threadId: "worker" }))).toBe(
      "worker",
    );
    expect(stopTarget(item({ section: "ready" }))).toBeNull();
    // Paused for a usage limit: nothing runs, so there is nothing to stop.
    expect(stopTarget(item({ section: "working", pausedForLimit: true }))).toBeNull();
  });
});

describe("approveDecision", () => {
  it("accepts when the provider offers it or offers no list", () => {
    expect(approveDecision(request())).toBe("accept");
    expect(
      approveDecision(
        request({
          options: [
            { decision: "accept", label: "Yes" },
            { decision: "decline", label: "No" },
          ],
        }),
      ),
    ).toBe("accept");
    expect(approveDecision(request({ options: [{ decision: "cancel", label: "Stop" }] }))).toBe(
      null,
    );
  });
});

describe("splitNotNow", () => {
  it("puts off one request, and shows a new one on the same task again", () => {
    const first = item({ need: "approval", request: request({ id: "r1" }) });
    const next = item({ need: "approval", request: request({ id: "r2" }) });
    const other = item({ key: "check-in:c1", checkInId: "c1" });
    const notNow = new Set([notNowKey(first)]);
    expect(splitNotNow([first, other], notNow)).toEqual({ shown: [other], later: [first] });
    expect(splitNotNow([next], notNow)).toEqual({ shown: [next], later: [] });
  });
});

describe("scheduledWhen", () => {
  const now = new Date("2026-10-24T09:00:00.000Z");
  const scheduled = (schedule: NonNullable<AgentTaskItem["schedule"]>) =>
    item({ section: "scheduled", source: "schedule", schedule });
  it("words the next run and the cadence", () => {
    const cadence = { type: "interval", everyMs: 3_600_000 } as const;
    expect(
      scheduledWhen(
        scheduled({ taskId: "t", state: "on", nextRunAt: "2026-10-24T09:20:00.000Z", cadence }),
        now,
      ).when,
    ).toBe("In 20 minutes");
    expect(
      scheduledWhen(scheduled({ taskId: "t", state: "paused", nextRunAt: null, cadence }), now)
        .when,
    ).toBe("Paused");
    expect(
      scheduledWhen(
        scheduled({ taskId: "t", state: "on", nextRunAt: "2026-10-24T08:00:00.000Z", cadence }),
        now,
      ).when,
    ).toBe("Due now");
    expect(
      scheduledWhen(scheduled({ taskId: "t", state: "on", nextRunAt: null, cadence }), now).cadence,
    ).toBeTruthy();
  });
});

describe("scopeAgentTasks", () => {
  it("scopes to one agent", () => {
    const sections = {
      "needs-you": [
        item({ key: "a", agentId: "seo" }),
        item({ key: "b", agentId: "ops" }),
        item({ key: "c", agentId: null }),
      ],
      working: [],
      ready: [],
      scheduled: [],
      completed: [],
    };
    expect(scopeAgentTasks(sections, "ops")["needs-you"].map((task) => task.key)).toEqual(["b"]);
    expect(scopeAgentTasks(sections, null)["needs-you"]).toHaveLength(3);
  });
});

describe("taskHeadline", () => {
  const tasks = (working: number, needs: number) =>
    ({
      working: Array.from({ length: working }),
      "needs-you": Array.from({ length: needs }),
    }) as unknown as Parameters<typeof taskHeadline>[0];
  it("reads like the demo's alert", () => {
    expect(taskHeadline(tasks(5, 2))).toBe("5 things in progress and 2 that need you");
    expect(taskHeadline(tasks(1, 1))).toBe("1 thing in progress and 1 that needs you");
    expect(taskHeadline(tasks(0, 3))).toBe("Nothing in progress and 3 that need you");
    expect(taskHeadline(tasks(2, 0))).toBe("2 things in progress and nothing that needs you");
    expect(taskHeadline(tasks(0, 0))).toBe("Nothing in progress and nothing that needs you");
  });
});

describe("firstSentences", () => {
  it("keeps the first two sentences on one line", () => {
    expect(firstSentences("Opened PR #12.\n\nChecks pass. Merging next. Then deploy.")).toBe(
      "Opened PR #12. Checks pass.",
    );
    expect(firstSentences("No full stop here")).toBe("No full stop here");
    expect(firstSentences("Opened the PR. Link: https://github.com/o/r/pull/5")).toBe(
      "Opened the PR. Link: https://github.com/o/r/pull/5",
    );
    expect(firstSentences("## Summary\nI did X. Then Y. Then Z.")).toBe("Summary. I did X.");
    expect(firstSentences("Blocker: `src/page.tsx:40`) has no path. Second one! Third one.")).toBe(
      "Blocker: src/page.tsx:40) has no path. Second one!",
    );
    expect(firstSentences("**Done.** ```ts\nconst x = 1;\n```")).toBe("Done.");
    expect(firstSentences("Saved the [review report](report.md). Done. More.")).toBe(
      "Saved the review report. Done.",
    );
    expect(firstSentences("a".repeat(300)).length).toBeLessThanOrEqual(240);
  });
});

describe("agentThreadOwners", () => {
  it("prefers an agent's own list over a device filing", () => {
    const map = agentThreadOwners(agents, [
      { threadId: "side", agentId: "ops" },
      { threadId: "x", agentId: "gone" },
    ]);
    expect(map.get("side")).toBe("seo");
    expect(map.has("x")).toBe(false);
  });
});

describe("buildMadeItems", () => {
  it("lists each linked pull request once, with the agent that made it", () => {
    const link = (number: number, updatedAt: string, title = `PR ${number}`) => ({
      host: "github.com",
      repository: "acme/site",
      number,
      url: `https://github.com/acme/site/pull/${number}`,
      source: "agent",
      linkedAt: "2026-10-20T00:00:00.000Z",
      snapshot: {
        state: "open",
        title,
        headBranch: "a",
        baseBranch: "main",
        isDraft: false,
        updatedAt,
        syncedAt: updatedAt,
      },
      stack: null,
    });
    const items = buildMadeItems({
      environmentId: ENV,
      owners,
      directorAgentId: null,
      threads: [
        thread("agent:seo", {
          pullRequests: [link(1, "2026-10-21T00:00:00.000Z")] as never,
        }),
        thread("helper", {
          parent: "agent:seo",
          pullRequests: [
            link(1, "2026-10-22T00:00:00.000Z", "Newer title"),
            link(2, "2026-10-23T00:00:00.000Z"),
          ] as never,
        }),
        thread("ordinary", { pullRequests: [link(3, "2026-10-24T00:00:00.000Z")] as never }),
      ],
    });
    expect(items.map((item) => [item.label, item.title, item.agentId])).toEqual([
      ["PR #3", "PR 3", null],
      ["PR #2", "PR 2", "seo"],
      ["PR #1", "Newer title", "seo"],
    ]);
  });
});
