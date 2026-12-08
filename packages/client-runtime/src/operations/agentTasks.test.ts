import type { AgentTaskItem, AgentTasksLiveEvent } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyAgentTasksEvent,
  closeTarget,
  countTasksByAgent,
  notNowKey,
  taskCardActions,
  withoutAccessItems,
} from "./agentTasks.ts";

const item = (key: string, section: AgentTaskItem["section"], title = key): AgentTaskItem => ({
  key,
  section,
  source: "thread",
  title,
  agentId: null,
  ownerLabel: "Thread",
  need: null,
  detail: null,
  startedAt: null,
  updatedAt: null,
  threadId: key,
});

const event = (
  partial: Partial<AgentTasksLiveEvent> & Pick<AgentTasksLiveEvent, "order">,
): AgentTasksLiveEvent => ({
  reset: false,
  upserts: [],
  removed: [],
  completedTotal: 0,
  ...partial,
});

const order = (sections: Partial<AgentTasksLiveEvent["order"]>): AgentTasksLiveEvent["order"] => ({
  "needs-you": [],
  working: [],
  ready: [],
  scheduled: [],
  completed: [],
  ...sections,
});

describe("applyAgentTasksEvent", () => {
  it("builds sections from the first message and applies later changes in place", () => {
    const a = item("a", "working");
    const b = item("b", "ready");
    const start = applyAgentTasksEvent(
      null,
      event({ reset: true, upserts: [a, b], order: order({ working: ["a"], ready: ["b"] }) }),
    );
    expect(start.sections.working).toEqual([a]);
    expect(start.sections.ready).toEqual([b]);

    // "a" finished: it moves to Ready; "b" is untouched and keeps its identity.
    const doneA = item("a", "ready", "a done");
    const next = applyAgentTasksEvent(
      start,
      event({ upserts: [doneA], order: order({ ready: ["a", "b"] }), completedTotal: 3 }),
    );
    expect(next.sections.working).toEqual([]);
    expect(next.sections.ready).toEqual([doneA, b]);
    expect(next.sections.ready[1]).toBe(b);
    expect(next.completedTotal).toBe(3);
    // The earlier state is not changed by the fold.
    expect(start.sections.working).toEqual([a]);

    const removed = applyAgentTasksEvent(
      next,
      event({ removed: ["b"], order: order({ ready: ["a"] }) }),
    );
    expect(removed.items.has("b")).toBe(false);

    // A reconnect starts over from the full list.
    const reset = applyAgentTasksEvent(
      removed,
      event({ reset: true, upserts: [b], order: order({ ready: ["b"] }) }),
    );
    expect([...reset.items.keys()]).toEqual(["b"]);
  });
});

describe("taskCardActions", () => {
  it("offers Stop in Needs you only for a running thread that keeps starting itself", () => {
    const flagged = { ...item("thread:loop", "needs-you"), need: "uncertain" as const };
    expect(taskCardActions({ ...flagged, threadId: "loop", runaway: true })).toContain("stop");
    expect(taskCardActions({ ...flagged, threadId: "loop" })).not.toContain("stop");
  });
});

describe("closeTarget", () => {
  const needs = (overrides: Partial<AgentTaskItem>): AgentTaskItem => ({
    ...item("thread:t1", "needs-you", "Deploy"),
    ...overrides,
  });

  it("cancels a thread's question or approval in place", () => {
    const request = {
      id: "request-1" as NonNullable<AgentTaskItem["request"]>["id"],
      kind: "user_input",
      createdAt: "2026-11-10T08:00:00.000Z",
      respondable: false,
      detail: null,
    };
    expect(closeTarget(needs({ need: "input", threadId: "t1", request }))).toEqual({
      kind: "request",
      threadId: "t1",
      requestId: "request-1",
    });
  });

  it("dismisses a sign-in, spend or secret through its own route", () => {
    const access = {
      kind: "sign-in" as const,
      requestId: "sign-in-1",
      service: "Vercel",
      url: null,
      amountUsd: null,
      reason: null,
    };
    expect(closeTarget(needs({ need: "input", access }))).toEqual({
      kind: "access",
      access: "sign-in",
      requestId: "sign-in-1",
    });
  });

  it("puts anything else away, like Not Now", () => {
    const checkIn = needs({ need: "check-in", source: "check-in", checkInId: "c1" });
    expect(closeTarget(checkIn)).toEqual({ kind: "put-away", key: notNowKey(checkIn) });
  });

  it("offers Close on every Needs You card", () => {
    expect(taskCardActions(needs({ need: "check-in" }))).toContain("close");
    expect(taskCardActions(needs({ need: "failed" }))).toContain("close");
  });
});

describe("countTasksByAgent", () => {
  const owned = (key: string, section: AgentTaskItem["section"], agentId: string) => ({
    ...item(key, section),
    agentId,
    need: section === "needs-you" ? ("input" as const) : null,
  });

  it("counts what needs the owner and what is working, less what was put off", () => {
    const putOff = owned("thread:b", "needs-you", "agent-1");
    const counts = countTasksByAgent(
      {
        "needs-you": [owned("thread:a", "needs-you", "agent-1"), putOff],
        working: [owned("thread:c", "working", "agent-1"), owned("thread:d", "working", "agent-2")],
      },
      new Set([notNowKey(putOff)]),
    );
    expect(counts.get("agent-1")).toEqual({ needs: 1, working: 1 });
    expect(counts.get("agent-2")).toEqual({ needs: 0, working: 1 });
  });

  it("is empty before the list arrives", () => {
    expect(countTasksByAgent(null, new Set()).size).toBe(0);
  });

  it("drops access rows, which the approval cards already show", () => {
    const signIn = {
      ...owned("access:s1", "needs-you", "agent-1"),
      access: {
        kind: "sign-in" as const,
        requestId: "s1",
        service: null,
        url: null,
        amountUsd: null,
        reason: null,
      },
    };
    expect(withoutAccessItems([signIn, owned("thread:a", "needs-you", "agent-1")])).toHaveLength(1);
  });
});
