import { describe, expect, it } from "vite-plus/test";

import { agentThreadOwners, type TaskThread } from "./agentTasks.logic";
import {
  collectAgentUpdates,
  groupAgentUpdates,
  mergeAgentUpdates,
  resolveMainAgent,
  type AgentUpdate,
} from "./agentUpdates.logic";

const ENV = "env-1";

function thread(
  id: string,
  options: { parent?: string; text?: string; at?: string; role?: string; title?: string } = {},
): TaskThread {
  return {
    environmentId: ENV,
    id,
    title: options.title ?? `Task ${id}`,
    archivedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    interactionMode: "default",
    latestRun: null,
    runtime: null,
    pendingBackgroundTasks: [],
    updatedAt: "2026-10-24T08:00:00.000Z",
    lineage: {
      parentThreadId: options.parent ?? null,
      relationshipToParent: options.parent ? "subagent" : null,
      rootThreadId: options.parent ?? id,
    },
    pullRequests: [],
    latestMessage:
      options.text === undefined
        ? null
        : {
            id: `msg-${id}`,
            role: options.role ?? "assistant",
            text: options.text,
            at: options.at ?? "2026-10-24T08:00:00.000Z",
          },
  } as unknown as TaskThread;
}

const agents = [
  { id: "main", name: "Main", primaryThreadId: "agent:main" },
  { id: "seo", name: "SEO", primaryThreadId: "agent:seo" },
];
const owners = agentThreadOwners(agents);

const update = (id: string, task: string, at: string): AgentUpdate => ({
  id,
  taskThreadId: task,
  taskTitle: `Task ${task}`,
  environmentId: ENV,
  threadId: task,
  text: id,
  at,
});

describe("collectAgentUpdates", () => {
  it("reports agent replies and every helper under its task, not Main's own", () => {
    const updates = collectAgentUpdates({
      environmentId: ENV,
      owners,
      directorAgentId: null,
      mainThreadId: "agent:main",
      threads: [
        thread("agent:main", { text: "I am Main. Already in the chat." }),
        thread("agent:seo", {
          text: "Rankings checked. Three pages dropped. I fixed two.",
          at: "2026-10-24T08:02:00.000Z",
        }),
        thread("helper", {
          parent: "agent:seo",
          text: "Delivery outcomes reported.",
          at: "2026-10-24T08:01:00.000Z",
        }),
        thread("main-helper", { parent: "agent:main", text: "Helper for Main finished." }),
        thread("ordinary", { text: "Not an agent." }),
        thread("ordinary-helper", {
          parent: "ordinary",
          text: "Rank check done. Two pages moved.",
          at: "2026-10-24T08:03:00.000Z",
        }),
        thread("asked", { parent: "agent:seo", text: "Question?", role: "user" }),
      ],
    });
    expect(updates.map((u) => [u.threadId, u.taskThreadId, u.text])).toEqual([
      ["main-helper", "agent:main", "Helper for Main finished."],
      ["helper", "agent:seo", "Delivery outcomes reported."],
      ["agent:seo", "agent:seo", "Rankings checked. Three pages dropped."],
      // Any helper reporting back counts, under the thread that started it.
      ["ordinary-helper", "ordinary", "Rank check done. Two pages moved."],
    ]);
    expect(updates[1]?.taskTitle).toBe("Task agent:seo");
  });
});

describe("groupAgentUpdates", () => {
  it("groups consecutive updates from the same task under one chip", () => {
    const groups = groupAgentUpdates([
      update("a", "t1", "1"),
      update("b", "t1", "2"),
      update("c", "t2", "3"),
      update("d", "t1", "4"),
    ]);
    expect(groups.map((g) => [g.taskThreadId, g.updates.map((u) => u.id)])).toEqual([
      ["t1", ["a", "b"]],
      ["t2", ["c"]],
      ["t1", ["d"]],
    ]);
  });
});

describe("mergeAgentUpdates", () => {
  it("keeps earlier replies, drops repeats and caps the list", () => {
    const merged = mergeAgentUpdates(
      [update("a", "t1", "1"), update("b", "t1", "2")],
      [update("b", "t1", "2"), update("c", "t1", "3")],
      2,
    );
    expect(merged.map((u) => u.id)).toEqual(["b", "c"]);
  });
});

describe("resolveMainAgent", () => {
  it("asks which agent is Main when none is chosen, and never picks one", () => {
    expect(resolveMainAgent({ directorAgentId: null, failed: false, agents })).toEqual({
      kind: "choose",
      reason: "unset",
    });
  });
  it("asks again when the chosen agent is gone", () => {
    expect(resolveMainAgent({ directorAgentId: "deleted", failed: false, agents })).toEqual({
      kind: "choose",
      reason: "missing",
    });
  });
  it("waits for the Director settings, or says they are unavailable", () => {
    expect(resolveMainAgent({ directorAgentId: undefined, failed: false, agents }).kind).toBe(
      "loading",
    );
    expect(resolveMainAgent({ directorAgentId: undefined, failed: true, agents }).kind).toBe(
      "unavailable",
    );
  });
  it("uses the Director's agent", () => {
    expect(resolveMainAgent({ directorAgentId: "seo", failed: false, agents })).toEqual({
      kind: "ready",
      agent: agents[1],
    });
  });
});
