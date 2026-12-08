import type { AgentTaskItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { plainTaskProblem, stopCause, stopSummary, triageNeeds } from "./needsTriage";

const NOW = Date.parse("2026-11-01T12:00:00Z");
const item = (over: Partial<AgentTaskItem>): AgentTaskItem =>
  ({
    key: `thread:${over.title}`,
    section: "needs-you",
    source: "thread",
    title: "A task",
    agentId: null,
    ownerLabel: null,
    need: "input",
    detail: null,
    startedAt: null,
    updatedAt: "2026-11-01T11:00:00Z",
    threadId: "t",
    ...over,
  }) as AgentTaskItem;

describe("triageNeeds", () => {
  it("keeps fresh questions up top, and moves stopped runs and old questions out of the way", () => {
    const triage = triageNeeds(
      [
        item({ title: "fresh", need: "plan" }),
        item({ title: "failed", need: "failed" }),
        item({ title: "uncertain", need: "uncertain" }),
        item({ title: "stale", updatedAt: "2026-10-10T00:00:00Z" }),
      ],
      NOW,
    );
    expect(triage.decide.map((i) => i.title)).toEqual(["fresh"]);
    expect(triage.stopped.map((i) => i.title)).toEqual(["failed", "uncertain"]);
    expect(triage.older.map((i) => i.title)).toEqual(["stale"]);
  });

  it("moves a question to Older after the setting's days", () => {
    const fourDaysOld = new Date(NOW - 4 * 24 * 60 * 60 * 1000).toISOString();
    expect(triageNeeds([item({ updatedAt: fourDaysOld })], NOW).decide).toHaveLength(1);
    expect(triageNeeds([item({ updatedAt: fourDaysOld })], NOW, 3).older).toHaveLength(1);
  });

  it("keeps a question with no date where it can be seen", () => {
    expect(triageNeeds([item({ updatedAt: null })], NOW).decide).toHaveLength(1);
  });
});

describe("the cause of a stopped run", () => {
  it("reads provider errors", () => {
    expect(stopCause("The ChatGPT user has reached their Subscription Sharing usage limit.")).toBe(
      "usage-limit",
    );
    expect(stopCause("exceeded retry limit, last status: 429 Too Many Requests")).toBe(
      "usage-limit",
    );
    expect(stopCause("Selected model is at capacity.")).toBe("capacity");
    expect(stopCause("API Error: 400 This API key is not scoped to a workspace")).toBe("account");
    expect(stopCause("segfault")).toBe("other");
    expect(stopCause(null)).toBe("other");
  });

  it("leaves an unknown error as it came", () => {
    expect(plainTaskProblem("segfault")).toBe("segfault");
    expect(plainTaskProblem("Selected model is at capacity.")).toContain("Retry when it has room");
  });

  it("sums causes, largest first", () => {
    expect(
      stopSummary([
        item({ detail: "at capacity" }),
        item({ detail: "usage limit" }),
        item({ detail: "usage limit" }),
      ]),
    ).toBe("2 hit a usage limit, 1 found the model at capacity");
  });
});
