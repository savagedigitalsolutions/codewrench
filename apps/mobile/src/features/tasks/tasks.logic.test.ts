import { TASKS_NEED_SERVER_UPDATE } from "@t3tools/client-runtime/errors";
import { notNowKey, type AgentTasksState } from "@t3tools/client-runtime/operations/agent-tasks";
import { EnvironmentId, RuntimeRequestId, type AgentTaskItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  accessAmount,
  approvalChoices,
  approvalResult,
  mergeEnvironmentTasks,
  mobileTaskActions,
  questionsOf,
  splitTaskRowsNotNow,
  taskHint,
  taskNotNowKey,
  taskRowKey,
  taskWhen,
} from "./tasks.logic";
import { taskItem } from "./taskFixtures.test-support";

const home = EnvironmentId.make("home");
const laptop = EnvironmentId.make("laptop");

function stateOf(items: ReadonlyArray<AgentTaskItem>, completedTotal = 0): AgentTasksState {
  const pick = (section: AgentTaskItem["section"]) => items.filter((i) => i.section === section);
  return {
    items: new Map(items.map((item) => [item.key, item])),
    sections: {
      "needs-you": pick("needs-you"),
      working: pick("working"),
      ready: pick("ready"),
      scheduled: pick("scheduled"),
      completed: pick("completed"),
    },
    completedTotal,
  };
}

const request = (overrides: Partial<NonNullable<AgentTaskItem["request"]>> = {}) => ({
  id: RuntimeRequestId.make("r1"),
  kind: "command",
  createdAt: "2026-10-24T10:00:00.000Z",
  respondable: true,
  detail: "pnpm test",
  ...overrides,
});

describe("mergeEnvironmentTasks", () => {
  it("puts every machine into one list and names the machine only when there are several", () => {
    const one = mergeEnvironmentTasks([
      {
        environmentId: home,
        label: "Home server",
        state: stateOf([taskItem()]),
        error: null,
      },
    ]);
    expect(one.ready).toBe(true);
    expect(one.sections.working.map((row) => row.environmentLabel)).toEqual([null]);

    const both = mergeEnvironmentTasks([
      {
        environmentId: home,
        label: "Home server",
        state: stateOf(
          [
            taskItem({ key: "a", section: "needs-you", need: "approval" }),
            taskItem({
              key: "old",
              section: "completed",
              completion: { kind: "thread", id: "old", completedAt: "2026-10-20T10:00:00Z" },
            }),
          ],
          4,
        ),
        error: null,
      },
      {
        environmentId: laptop,
        label: "Laptop",
        state: stateOf(
          [
            taskItem({ key: "b", section: "needs-you", need: "input" }),
            taskItem({
              key: "new",
              section: "completed",
              completion: { kind: "thread", id: "new", completedAt: "2026-10-23T10:00:00Z" },
            }),
          ],
          3,
        ),
        error: null,
      },
    ]);
    expect(both.sections["needs-you"].map((row) => [row.item.key, row.environmentLabel])).toEqual([
      ["a", "Home server"],
      ["b", "Laptop"],
    ]);
    // Newest first across machines.
    expect(both.sections.completed.map((row) => row.item.key)).toEqual(["new", "old"]);
    expect(both.completedTotal).toBe(7);
  });

  it("waits for every machine, and counts a failed one as answered", () => {
    const waiting = mergeEnvironmentTasks([
      { environmentId: home, label: "Home", state: stateOf([]), error: null },
      { environmentId: laptop, label: "Laptop", state: null, error: null },
    ]);
    expect(waiting.ready).toBe(false);
    const failed = mergeEnvironmentTasks([
      { environmentId: home, label: "Home", state: stateOf([]), error: null },
      { environmentId: laptop, label: "Laptop", state: null, error: "Socket closed" },
    ]);
    expect(failed.ready).toBe(true);
    expect(failed.errors).toEqual([
      { environmentId: laptop, label: "Laptop", error: "Socket closed", unsupported: false },
    ]);
    expect(failed.loaded).toBe(true);
  });

  it("shows no sections or headline when the only server predates the Tasks list", () => {
    const old = mergeEnvironmentTasks([
      {
        environmentId: home,
        label: "Home",
        state: null,
        error: TASKS_NEED_SERVER_UPDATE,
        unsupported: true,
      },
    ]);
    expect(old.ready).toBe(true);
    expect(old.loaded).toBe(false);
    expect(old.errors).toEqual([
      { environmentId: home, label: "Home", error: TASKS_NEED_SERVER_UPDATE, unsupported: true },
    ]);
    expect(TASKS_NEED_SERVER_UPDATE).toContain("Update the CodeWrench server to use this.");
  });

  it("keys the same task on two machines apart, and a new request apart from the old", () => {
    const item = taskItem({ section: "needs-you", need: "approval", request: request() });
    const onHome = { environmentId: home, environmentLabel: null, item };
    const onLaptop = { environmentId: laptop, environmentLabel: null, item };
    expect(taskRowKey(onHome)).not.toBe(taskRowKey(onLaptop));
    const next = {
      ...onHome,
      item: { ...item, request: request({ id: RuntimeRequestId.make("r2") }) },
    };
    expect(taskRowKey(next)).not.toBe(taskRowKey(onHome));
  });
});

describe("splitTaskRowsNotNow & taskNotNowKey", () => {
  it("computes Desktop-compatible notNow keys for needs-you items and null for other sections", () => {
    const waiting = taskItem({
      key: "thread:t1",
      section: "needs-you",
      need: "approval",
      request: request({ id: RuntimeRequestId.make("r-42") }),
    });
    expect(taskNotNowKey(waiting)).toBe(notNowKey(waiting));
    expect(taskNotNowKey(waiting)).toBe("thread:t1|r-42");
    expect(taskNotNowKey(taskItem({ section: "working" }))).toBeNull();
  });

  it("splits put-off rows per environment without leaking across machines", () => {
    const sharedItem = taskItem({
      key: "thread:shared",
      section: "needs-you",
      need: "approval",
      request: request({ id: RuntimeRequestId.make("r1") }),
    });
    const secondHomeItem = taskItem({
      key: "thread:other",
      section: "needs-you",
      need: "input",
      request: request({ id: RuntimeRequestId.make("r2") }),
    });
    const rows = [
      { environmentId: home, environmentLabel: "Home", item: sharedItem },
      { environmentId: home, environmentLabel: "Home", item: secondHomeItem },
      { environmentId: laptop, environmentLabel: "Laptop", item: sharedItem },
    ];
    const notNowMap = new Map<EnvironmentId, ReadonlySet<string>>([
      [home, new Set([notNowKey(sharedItem)])],
      [laptop, new Set()],
    ]);

    const split = splitTaskRowsNotNow(rows, notNowMap);
    expect(split.later.map((row) => [row.environmentId, row.item.key])).toEqual([
      [home, "thread:shared"],
    ]);
    expect(split.shown.map((row) => [row.environmentId, row.item.key])).toEqual([
      [home, "thread:other"],
      [laptop, "thread:shared"],
    ]);
  });
});

describe("mobileTaskActions", () => {
  it("answers approvals, questions and check-ins in place", () => {
    expect(
      mobileTaskActions(taskItem({ section: "needs-you", need: "approval", request: request() })),
    ).toEqual(["approval", "open"]);
    expect(
      mobileTaskActions(
        taskItem({
          section: "needs-you",
          need: "input",
          request: request({
            kind: "user-input",
            questions: [{ id: "q", header: "Pick", question: "Which one?", options: [] }],
          }),
        }),
      ),
    ).toEqual(["answer", "open"]);
    expect(
      mobileTaskActions(
        taskItem({
          section: "needs-you",
          source: "check-in",
          need: "check-in",
          checkInId: "c1",
          threadId: null,
        }),
      ),
    ).toEqual(["review-check-in"]);
  });

  it("sends a request only its thread can answer to the thread", () => {
    const item = taskItem({
      section: "needs-you",
      need: "approval",
      request: request({ respondable: false }),
    });
    expect(mobileTaskActions(item)).toEqual(["open"]);
    expect(taskHint(item)).toBe("This one needs an answer in its thread. Open it to respond.");
  });

  it("stops only work that has a conversation of its own and is really running", () => {
    expect(mobileTaskActions(taskItem())).toEqual(["stop", "open"]);
    expect(mobileTaskActions(taskItem({ pausedForLimit: true }))).toEqual(["open"]);
    const helper = (childThreadId: string | null) =>
      taskItem({
        key: "helper:p:t",
        source: "helper",
        threadId: "parent",
        helper: { parentThreadId: "parent", taskId: "t", childThreadId },
      });
    expect(mobileTaskActions(helper("child"))).toEqual(["stop", "open"]);
    // Interrupting would stop the conversation it helps.
    expect(mobileTaskActions(helper(null))).toEqual(["open"]);
    expect(taskHint(helper(null))).toBe("Stops with the conversation it helps");
  });

  it("marks finished work complete and reopens it", () => {
    const completion = { kind: "thread" as const, id: "t1", completedAt: null };
    expect(mobileTaskActions(taskItem({ section: "ready", completion }))).toEqual([
      "mark-complete",
      "open",
    ]);
    expect(mobileTaskActions(taskItem({ section: "completed", completion }))).toEqual([
      "reopen",
      "open",
    ]);
  });

  it("leaves plans and retries to the thread", () => {
    const plan = taskItem({ section: "needs-you", need: "plan" });
    expect(mobileTaskActions(plan)).toEqual(["open"]);
    expect(taskHint(plan)).toBe("Open the thread to review the plan.");
    expect(taskHint(taskItem({ section: "needs-you", need: "failed" }))).toBe(
      "Open the thread to retry.",
    );
  });
});

describe("approvals", () => {
  it("offers the provider's own choices, else Approve and Deny", () => {
    expect(approvalChoices(request()).map((choice) => choice.label)).toEqual(["Approve", "Deny"]);
    const options = [
      { decision: "accept" as const, label: "Allow once" },
      { decision: "acceptForSession" as const, label: "Allow session" },
      { decision: "decline" as const, label: "Decline" },
    ];
    expect(approvalChoices(request({ options }))).toBe(options);
    expect(approvalResult("decline")).toBe("Denied");
    expect(approvalResult("acceptForSession")).toBe("Approved");
  });
});

describe("taskWhen", () => {
  const now = Date.parse("2026-10-24T12:00:00Z");
  it("says how long work has run, or when it last changed", () => {
    expect(taskWhen(taskItem({ startedAt: "2026-10-24T11:15:00Z" }), now)).toBe(
      "Running for 45 minutes",
    );
    expect(taskWhen(taskItem({ pausedForLimit: true }), now)).toBe(
      "Paused until the usage limit resets",
    );
    expect(taskWhen(taskItem({ section: "ready", updatedAt: "2026-10-24T09:00:00Z" }), now)).toBe(
      "3 hours ago",
    );
    expect(taskWhen(taskItem({ section: "ready" }), now)).toBeNull();
  });

  it("says when scheduled work runs next, and how often", () => {
    const scheduled = (schedule: NonNullable<AgentTaskItem["schedule"]>) =>
      taskWhen(taskItem({ section: "scheduled", schedule }), now);
    expect(
      scheduled({
        taskId: "s",
        state: "on",
        nextRunAt: "2026-10-24T14:00:00Z",
        cadence: { type: "interval", everyMs: 3_600_000 },
      }),
    ).toBe("Next run in 2 hours \u00b7 Every Hour");
    expect(
      scheduled({ taskId: "s", state: "on", nextRunAt: "2026-10-24T11:00:00Z", cadence: null }),
    ).toBe("Due now");
    expect(scheduled({ taskId: "s", state: "paused", nextRunAt: null, cadence: null })).toBe(
      "Paused",
    );
  });
});

it("gives questions the shape the thread's answer helpers take", () => {
  const item = taskItem({
    request: request({
      questions: [{ id: "q", header: "Pick", question: "Which?", options: [] }],
    }),
  });
  expect(questionsOf(item)).toEqual([
    { id: "q", header: "Pick", question: "Which?", options: [], multiSelect: false },
  ]);
});

describe("access requests", () => {
  const access = (kind: "sign-in" | "spend" | "secret", amountUsd: number | null = null) =>
    taskItem({
      section: "needs-you",
      need: "input",
      threadId: "thread-1",
      access: { kind, requestId: "req-1", service: "Stripe", url: null, amountUsd, reason: null },
    });

  it("answers sign-ins, spends, and saved-key secret approvals on the phone", () => {
    expect(mobileTaskActions(access("sign-in"))).toContain("access");
    expect(mobileTaskActions(access("spend", 12.5))).toContain("access");
    expect(mobileTaskActions(access("secret"))).toContain("access");
    expect(mobileTaskActions(access("secret"))).toContain("open");
    expect(taskHint(access("secret"))).toBeNull();
    expect(taskHint(access("spend"))).toBeNull();
  });

  it("names the amount of a spend", () => {
    expect(accessAmount(access("spend", 12.5).access!)).toBe("$12.50");
    expect(accessAmount(access("spend").access!)).toBeNull();
  });
});
