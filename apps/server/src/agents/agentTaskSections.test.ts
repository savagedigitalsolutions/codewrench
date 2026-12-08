import { describe, expect, it } from "@effect/vitest";
import type {
  AgentCheckIn,
  DirectorRun,
  OrchestrationV2ThreadShell,
  ScheduledTask,
  WorkspaceAgent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { calmInbox } from "@t3tools/shared/calmInbox";
import { makeBoard, makeItem } from "@t3tools/shared/director2Fixtures";

import {
  EARLIER_ASKS_MAX,
  READY_WINDOW_MS,
  buildAgentTaskSections,
  nextAgentTasksEvent,
  type AgentTaskSources,
} from "./agentTaskSections.ts";

const NOW = Date.parse("2026-10-24T09:00:00.000Z");
const at = (iso: string) => DateTime.makeUnsafe(iso);

type Overrides = Partial<Record<keyof OrchestrationV2ThreadShell, unknown>> & {
  readonly parent?: string;
  readonly message?: string;
  readonly request?: "command" | "user_input";
};

function shell(id: string, overrides: Overrides = {}): OrchestrationV2ThreadShell {
  const { parent, message, request, ...rest } = overrides;
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: "project",
    title: `Title ${id}`,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: {
      parentThreadId: parent ?? null,
      relationshipToParent: parent ? "subagent" : null,
      rootThreadId: parent ?? id,
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: `run-${id}`,
    latestRunRequestedAt: at("2026-10-24T08:00:00.000Z"),
    latestRunStartedAt: at("2026-10-24T08:00:01.000Z"),
    latestRunCompletedAt: at("2026-10-24T08:04:00.000Z"),
    activeRunId: null,
    status: "completed",
    pendingRuntimeRequest: request
      ? { id: `request-${id}`, kind: request, createdAt: at("2026-10-24T08:03:00.000Z") }
      : null,
    latestVisibleMessage: message
      ? {
          id: `msg-${id}`,
          role: "assistant",
          text: message,
          updatedAt: at("2026-10-24T08:04:00.000Z"),
        }
      : null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: at("2026-10-24T07:00:00.000Z"),
    updatedAt: at("2026-10-24T08:05:00.000Z"),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...rest,
  } as unknown as OrchestrationV2ThreadShell;
}

const agent = (id: string, primaryThreadId: string, extra: Partial<WorkspaceAgent> = {}) =>
  ({
    profile: { id, name: id.toUpperCase() },
    primaryThreadId,
    threadIds: [],
    goals: [],
    archivedAt: null,
    ...extra,
  }) as unknown as WorkspaceAgent;

const AGENTS = [agent("seo", "agent:seo", { threadIds: ["side"] }), agent("ops", "agent:ops")];

const build = (input: Partial<AgentTaskSources>) =>
  buildAgentTaskSections({
    threads: [],
    agents: AGENTS,
    directorAgentId: null,
    checkIns: [],
    directorRuns: [],
    scheduledTasks: [],
    completions: new Map(),
    nowMs: NOW,
    ...input,
  }).sections;

const sectionOf = (sections: ReturnType<typeof build>, key: string) =>
  (Object.keys(sections) as Array<keyof typeof sections>).find((section) =>
    sections[section].some((task) => task.key === key),
  );

describe("buildAgentTaskSections", () => {
  it("puts each thread state in its section, with PR B's rules", () => {
    const sections = build({
      assignments: [{ threadId: "filed", agentId: "ops" }],
      threads: [
        shell("agent:seo", { request: "command" }),
        shell("side", { request: "user_input" }),
        shell("agent:ops", { interactionMode: "plan", hasActionableProposedPlan: true }),
        shell("filed", { status: "failed", lastError: "Provider crashed. Retry later." }),
        shell("helper", {
          parent: "agent:seo",
          status: "running",
          activeRunId: "run-helper",
          activityRunStatus: "running",
          activityRunStartedAt: at("2026-10-24T08:00:01.000Z"),
        }),
        shell("done", { parent: "side", message: "All finished. Nothing else to do." }),
        shell("finished", { message: "All finished. Nothing else to do." }),
        shell("ordinary", { request: "command" }),
        shell("settled-failed", { status: "failed", settledOverride: "settled" }),
        shell("settled-asks", { request: "user_input", settledOverride: "settled" }),
        shell("snoozed", { status: "failed", snoozedUntil: at("2026-10-25T00:00:00.000Z") }),
        shell("old-failure", { status: "failed", updatedAt: at("2026-10-01T00:00:00.000Z") }),
        shell("old-agent-failure", {
          parent: "agent:seo",
          status: "failed",
          updatedAt: at("2026-10-01T00:00:00.000Z"),
        }),
        shell("limited", { status: "failed", lastErrorClass: "usage_limit" }),
        shell("never-ran", { latestRunId: null }),
        shell("archived", { parent: "side", archivedAt: at("2026-10-01T00:00:00.000Z") }),
      ],
    });
    expect(sections["needs-you"].map((task) => [task.key, task.need])).toEqual(
      expect.arrayContaining([
        ["thread:agent:seo", "approval"],
        ["thread:side", "input"],
        ["thread:agent:ops", "plan"],
        ["thread:filed", "failed"],
      ]),
    );
    expect(sections["needs-you"].find((task) => task.key === "thread:filed")).toMatchObject({
      agentId: "ops",
      detail: "Provider crashed.",
    });
    // Until a request's details load, its card cannot answer it in place.
    expect(sections["needs-you"].find((task) => task.key === "thread:agent:seo")?.request).toEqual({
      id: "request-agent:seo",
      kind: "command",
      createdAt: "2026-10-24T08:03:00.000Z",
      respondable: false,
      detail: null,
    });
    expect(sections.working.find((task) => task.key === "thread:helper")).toMatchObject({
      agentId: "seo",
      startedAt: "2026-10-24T08:00:01.000Z",
    });
    expect(sections.working.find((task) => task.key === "thread:limited")).toMatchObject({
      pausedForLimit: true,
      startedAt: null,
    });
    expect(sections.ready.find((task) => task.key === "thread:finished")).toMatchObject({
      detail: "All finished.",
      completion: { kind: "thread", id: "finished", completedAt: null },
    });
    // A helper that finished reported back to its conversation; it is not a task of its own.
    expect(sectionOf(sections, "thread:done")).toBeUndefined();
    for (const section of Object.keys(sections) as Array<keyof typeof sections>)
      for (const task of sections[section]) expect(task.section).toBe(section);
    expect(sections["needs-you"].find((task) => task.key === "thread:ordinary")).toMatchObject({
      agentId: null,
      ownerLabel: "Thread",
    });
    expect(sectionOf(sections, "thread:settled-failed")).toBeUndefined();
    expect(sectionOf(sections, "thread:settled-asks")).toBe("needs-you");
    expect(sectionOf(sections, "thread:snoozed")).toBeUndefined();
    expect(sectionOf(sections, "thread:old-failure")).toBeUndefined();
    expect(sectionOf(sections, "thread:old-agent-failure")).toBe("needs-you");
    expect(sectionOf(sections, "thread:never-ran")).toBeUndefined();
    expect(sectionOf(sections, "thread:archived")).toBeUndefined();
  });

  it("brings a thread that keeps starting itself to Needs you, marked runaway while it runs", () => {
    const running = { status: "running", activityRunStatus: "running", activeRunId: "run-x" };
    const sections = build({
      threads: [
        shell("loop", { ...running, message: "Checking again." }),
        shell("loop-idle", { message: "Done for now." }),
        shell("loop-settled", { settledOverride: "settled" }),
        shell("busy", running),
      ],
      runaways: new Map([
        ["loop", 11],
        ["loop-idle", 12],
        ["loop-settled", 14],
      ]),
    });
    const loop = sections["needs-you"].find((task) => task.key === "thread:loop");
    expect(loop).toMatchObject({
      need: "uncertain",
      detail: "Started itself 11 times in 6 hours",
      runaway: true,
    });
    const idle = sections["needs-you"].find((task) => task.key === "thread:loop-idle");
    expect(idle?.need).toBe("uncertain");
    expect(idle?.runaway).toBeUndefined();
    expect(sectionOf(sections, "thread:loop-settled")).toBeUndefined();
    expect(sectionOf(sections, "thread:busy")).toBe("working");
  });

  it("lists sign-in, spend and secret requests as Needs you, answered by their own id", () => {
    const common = {
      agentId: "agent-x",
      agentLabel: "Ops bot",
      createdAt: "2026-10-24T08:30:00.000Z",
    };
    const sections = build({
      threads: [shell("agent:seo")],
      approvals: [
        {
          _tag: "sign_in",
          id: "signin-1",
          ...common,
          threadId: "agent:seo",
          url: "https://search.google.com/search-console",
          host: "search.google.com",
          tabId: null,
          wall: "two_factor",
        },
        {
          _tag: "spend",
          id: "spend-1",
          ...common,
          threadId: "side-thread",
          amount: "640.00",
          currency: "USD",
          payee: "Backlink Co",
          purpose: "Two guest posts",
          link: null,
          expiresAt: "2026-10-25T08:30:00.000Z",
        },
        {
          _tag: "secret_use",
          id: "secret-1",
          ...common,
          threadId: "side-thread",
          secretId: "s",
          secretName: "MISSIVE_API_KEY",
          purpose: null,
          expiresAt: "2026-10-25T08:30:00.000Z",
        },
      ] as never,
    });
    const access = sections["needs-you"].filter((task) => task.access !== undefined);
    const byKey = new Map(access.map((task) => [task.key, task]));
    const signIn = byKey.get("access:sign-in:signin-1");
    expect(signIn).toMatchObject({
      need: "input",
      title: "Sign in to search.google.com",
      agentId: "seo",
      threadId: "agent:seo",
      access: { kind: "sign-in", requestId: "signin-1", reason: "Two-step code" },
    });
    expect(byKey.get("access:spend:spend-1")).toMatchObject({
      ownerLabel: "Ops bot",
      access: { kind: "spend", requestId: "spend-1", amountUsd: 640, service: "Backlink Co" },
    });
    expect(byKey.get("access:secret:secret-1")?.access).toMatchObject({
      kind: "secret",
      service: "MISSIVE_API_KEY",
    });
  });

  it("asks someone to continue a run a restart stopped, unless it was put away", () => {
    const sections = build({
      threads: [
        shell("cut", { status: "cancelled", stoppedByRestart: true, message: "Halfway there." }),
        shell("cancelled", { status: "cancelled", message: "Stopped on request." }),
        shell("cut-settled", {
          status: "cancelled",
          stoppedByRestart: true,
          settledOverride: "settled",
        }),
      ],
    });
    const cut = sections["needs-you"].find((task) => task.key === "thread:cut");
    expect(cut?.need).toBe("failed");
    expect(cut?.detail).toBe("Stopped by a restart");
    expect(sectionOf(sections, "thread:cancelled")).toBe("ready");
    expect(sectionOf(sections, "thread:cut-settled")).toBe(undefined);
  });

  it("shows a helper that has no conversation yet once, with what Stop needs", () => {
    const sections = build({
      threads: [
        shell("agent:seo", {
          status: "completed",
          pendingBackgroundTasks: [
            { taskId: "t1", kind: "subagent", description: "Delivery outcomes" },
            { taskId: "t2", kind: "subagent", description: "Has a thread", childThreadId: "child" },
            { taskId: "t3", kind: "command", description: "npm test" },
            { taskId: "t4", kind: "subagent", childThreadId: "archived-child" },
          ],
        }),
        shell("child", { parent: "agent:seo", status: "running", activityRunStatus: "running" }),
        shell("archived-child", {
          parent: "agent:seo",
          archivedAt: at("2026-10-20T00:00:00.000Z"),
        }),
      ],
    });
    const working = sections.working.map((task) => task.key);
    expect(working).toContain("helper:agent:seo:t1");
    expect(working).toContain("thread:child");
    expect(working).not.toContain("helper:agent:seo:t2");
    expect(working).not.toContain("helper:agent:seo:t3");
    expect(working).not.toContain("helper:agent:seo:t4");
    expect(sections.working.find((task) => task.key === "thread:agent:seo")?.detail).toBe(
      "Waiting on 4 helpers",
    );
    expect(sections.working.find((task) => task.key === "helper:agent:seo:t1")).toMatchObject({
      title: "Delivery outcomes",
      helper: { parentThreadId: "agent:seo", taskId: "t1", childThreadId: null },
    });
  });

  it("asks for the owner's OK on finished work until it is marked complete", () => {
    const old = DateTime.formatIso(DateTime.makeUnsafe(NOW - READY_WINDOW_MS - 60_000));
    const threads = [
      shell("fresh", { message: "Shipped. PR is up." }),
      shell("marked"),
      shell("reran", { latestRunCompletedAt: at("2026-10-24T08:30:00.000Z") }),
      shell("reopened"),
      shell("old", { latestRunCompletedAt: at(old), updatedAt: at(old) }),
    ];
    const sections = build({
      threads,
      completions: new Map([
        ["thread:marked", { completedAt: "2026-10-24T08:10:00.000Z", reopenedAt: null }],
        // New work finished after the OK, so it needs a new one.
        ["thread:reran", { completedAt: "2026-10-24T08:10:00.000Z", reopenedAt: null }],
        [
          "thread:reopened",
          { completedAt: "2026-10-24T08:10:00.000Z", reopenedAt: "2026-10-24T08:20:00.000Z" },
        ],
      ]),
    });
    expect(sectionOf(sections, "thread:fresh")).toBe("ready");
    expect(sectionOf(sections, "thread:marked")).toBe("completed");
    expect(sections.completed.find((task) => task.key === "thread:marked")?.completion).toEqual({
      kind: "thread",
      id: "marked",
      completedAt: "2026-10-24T08:10:00.000Z",
    });
    expect(sectionOf(sections, "thread:reran")).toBe("ready");
    expect(sectionOf(sections, "thread:reopened")).toBe("ready");
    // Work finished long ago counts as done by itself.
    expect(sectionOf(sections, "thread:old")).toBe("completed");
  });

  it("names the newest open pull request on finished work", () => {
    const link = (number: number, state: string, updatedAt: string, isDraft = false) => ({
      host: "github.com",
      repository: "example/codewrench",
      number,
      url: `https://github.com/example/codewrench/pull/${number}`,
      source: "branch",
      linkedAt: "2026-10-24T07:00:00.000Z",
      snapshot: { title: `PR ${number}`, state, isDraft, updatedAt },
    });
    const sections = build({
      threads: [
        shell("with-prs", {
          pullRequests: [
            link(1, "open", "2026-10-24T07:30:00.000Z"),
            link(2, "open", "2026-10-24T07:50:00.000Z"),
            link(3, "merged", "2026-10-24T08:00:00.000Z"),
            link(4, "open", "2026-10-24T08:01:00.000Z", true),
          ],
        }),
      ],
    });
    expect(sections.ready[0]?.pullRequest).toEqual({
      number: 2,
      url: "https://github.com/example/codewrench/pull/2",
      title: "PR 2",
      state: "open",
      updatedAt: "2026-10-24T07:50:00.000Z",
    });
  });

  it("adds check-ins, Director runs and schedules", () => {
    const goalAgent = agent("seo", "agent:seo", {
      goals: [
        {
          id: "g1",
          title: "Weekly rankings",
          status: "active",
          schedule: { type: "interval", everyMs: 86_400_000 },
          scheduledTaskId: "agent-goal:g1",
        },
        { id: "g2", title: "Old goal", status: "done", schedule: { type: "interval", everyMs: 1 } },
      ] as unknown as WorkspaceAgent["goals"],
    });
    const task = (id: string, extra: Partial<Record<keyof ScheduledTask, unknown>> = {}) =>
      ({
        id,
        title: `Task ${id}`,
        prompt: "Do it",
        schedule: { type: "fixed_time", timeOfDay: "09:00" },
        threadId: null,
        enabled: true,
        createdBy: "user",
        lastRunStatus: "never",
        lastRunAt: null,
        lastRunError: null,
        nextRunAt: "2026-10-25T13:00:00.000Z",
        ...extra,
      }) as unknown as ScheduledTask;
    const sections = build({
      agents: [goalAgent, agent("ops", "agent:ops")],
      directorAgentId: "ops",
      threads: [shell("director-worker:abc", { request: "command" })],
      checkIns: [
        {
          id: "c1",
          agentId: "seo",
          goalId: "g1",
          threadId: "goal-run",
          createdAt: "2026-10-24T07:00:00.000Z",
          summary: "Ranked pages. Three dropped.",
          needsFromOwner: "Approve the new titles.",
          status: "pending",
        },
        {
          id: "c2",
          agentId: "seo",
          goalId: "g1",
          threadId: "agent:seo",
          createdAt: "2026-10-24T07:00:00.000Z",
          summary: "Done",
          needsFromOwner: null,
          status: "approved",
        },
      ] as unknown as ReadonlyArray<AgentCheckIn>,
      directorRuns: [
        {
          id: "r1",
          taskId: "t-inbox",
          status: "dispatched",
          createdAt: "2026-10-24T08:00:00.000Z",
        },
        { id: "r2", taskId: "t-inbox", status: "uncertain", createdAt: "2026-10-24T06:00:00.000Z" },
        {
          id: "r3",
          taskId: "t-inbox",
          status: "completed",
          createdAt: "2026-10-24T06:30:00.000Z",
          report: { summary: "Two replies sent. One waits on you." },
        },
      ].map((run) => ({
        workerThreadId: "director-worker:abc",
        ...run,
      })) as unknown as ReadonlyArray<DirectorRun>,
      scheduledTasks: [
        task("agent-goal:g1", { nextRunAt: "2026-10-25T09:00:00.000Z" }),
        task("t-inbox", { title: "Inbox sweep", threadId: "agent:ops" }),
        task("t-paused", { enabled: false, runThreadId: "last-run" }),
      ],
    });
    expect(sections["needs-you"].find((item) => item.key === "check-in:c1")).toMatchObject({
      title: "Weekly rankings",
      detail: "Approve the new titles.",
      checkInId: "c1",
      threadId: "goal-run",
    });
    expect(sectionOf(sections, "check-in:c2")).toBeUndefined();
    expect(sections.working.find((item) => item.key === "director:r1")).toMatchObject({
      title: "Inbox sweep",
      agentId: "ops",
      startedAt: "2026-10-24T08:00:00.000Z",
    });
    expect(sections["needs-you"].find((item) => item.key === "director:r2")?.need).toBe(
      "uncertain",
    );
    expect(sections.ready.find((item) => item.key === "director:r3")).toMatchObject({
      detail: "Two replies sent.",
      completion: { kind: "director", id: "r3", completedAt: null },
    });
    expect(sectionOf(sections, "thread:director-worker:abc")).toBeUndefined();
    expect(sections.scheduled.find((item) => item.key === "schedule:task:t-paused")?.threadId).toBe(
      "last-run",
    );
    // The goal's own task folds into the goal; on before paused, soonest first; done goals drop.
    expect(
      sections.scheduled.map((item) => [item.key, item.agentId, item.schedule?.state]),
    ).toEqual([
      ["schedule:goal:seo:g1", "seo", "on"],
      ["schedule:task:t-inbox", "ops", "on"],
      ["schedule:task:t-paused", null, "paused"],
    ]);
  });

  it("excludes FYI check-ins without needsFromOwner and deduplicates pending asks per goal to the newest", () => {
    const goalAgent = agent("seo", "agent:seo", {
      goals: [
        {
          id: "g1",
          title: "Daily triage",
          status: "active",
          schedule: { type: "fixed_time", timeOfDay: "09:00" },
        },
      ] as unknown as WorkspaceAgent["goals"],
    });
    const sections = build({
      agents: [goalAgent],
      checkIns: [
        {
          id: "c-fyi-null",
          agentId: "seo",
          goalId: "g1",
          threadId: "run-1",
          createdAt: "2026-10-24T08:50:00.000Z",
          summary: "Swept 12 emails; zero needed action.",
          needsFromOwner: null,
          status: "pending",
        },
        {
          id: "c-fyi-blank",
          agentId: "seo",
          goalId: "g1",
          threadId: "run-2",
          createdAt: "2026-10-24T08:55:00.000Z",
          summary: "All quiet.",
          needsFromOwner: "   ",
          status: "pending",
        },
        {
          id: "c-older-ask",
          agentId: "seo",
          goalId: "g1",
          threadId: "run-3",
          createdAt: "2026-10-24T07:00:00.000Z",
          summary: "Found pricing question.",
          needsFromOwner: "Confirm 2027 holiday surcharge?",
          status: "pending",
        },
        {
          id: "c-newer-ask",
          agentId: "seo",
          goalId: "g1",
          threadId: "run-4",
          createdAt: "2026-10-24T08:30:00.000Z",
          summary: "Updated pricing question.",
          needsFromOwner: "Approve $250 holiday surcharge for NYE?",
          status: "pending",
        },
      ] as unknown as ReadonlyArray<AgentCheckIn>,
    });

    expect(sections["needs-you"].map((item) => item.key)).toEqual(["check-in:c-newer-ask"]);
    expect(sections["needs-you"][0]?.detail).toBe("Approve $250 holiday surcharge for NYE?");
    // The older ask is not lost: it rides on the newest card, still pending.
    expect(sections["needs-you"][0]?.earlierAsks).toEqual([
      {
        checkInId: "c-older-ask",
        detail: "Confirm 2027 holiday surcharge?",
        createdAt: "2026-10-24T07:00:00.000Z",
      },
    ]);
  });

  it("names the board items a check-in's ask points at, and keeps goals apart", () => {
    const goalAgent = agent("ops", "agent:ops", {
      goals: [
        { id: "g1", title: "Accounts", status: "active", schedule: null },
        { id: "g2", title: "Runners", status: "active", schedule: null },
      ] as unknown as WorkspaceAgent["goals"],
    });
    const sections = build({
      agents: [goalAgent],
      checkIns: [
        {
          id: "c-renew",
          agentId: "ops",
          goalId: "g1",
          threadId: "run-1",
          createdAt: "2026-10-24T08:00:00.000Z",
          summary: "Sign-in expires soon.",
          needsFromOwner:
            "Please renew the Claude 2 sign-in before December 5. Board item item_741D524F tracks the renewal.",
          status: "pending",
        },
        {
          id: "c-two",
          agentId: "ops",
          goalId: "g2",
          threadId: "run-2",
          createdAt: "2026-10-24T08:10:00.000Z",
          summary: "Two items.",
          needsFromOwner:
            "Two questions wait: item_44a65f29 and item_4a44b1e9-1675-4028-94ed-d070cc468f6e (again item_44a65f29).",
          status: "pending",
        },
      ] as unknown as ReadonlyArray<AgentCheckIn>,
    });
    const byKey = new Map(sections["needs-you"].map((item) => [item.key, item]));
    expect(byKey.get("check-in:c-renew")?.itemRefs).toEqual(["item_741d524f"]);
    expect(byKey.get("check-in:c-renew")?.earlierAsks).toBeUndefined();
    expect(byKey.get("check-in:c-two")?.itemRefs).toEqual(["item_44a65f29", "item_4a44b1e9"]);
    // The whole ask rides along only when it names exactly one item.
    expect(byKey.get("check-in:c-renew")?.askText).toBe(
      "Please renew the Claude 2 sign-in before December 5. Board item item_741D524F tracks the renewal.",
    );
    expect(byKey.get("check-in:c-two")?.askText).toBeUndefined();
  });

  it("sends at most ten earlier asks per goal, with how many there are", () => {
    const goalAgent = agent("seo", "agent:seo", {
      goals: [
        { id: "g1", title: "Daily triage", status: "active", schedule: null },
      ] as unknown as WorkspaceAgent["goals"],
    });
    const checkIns = Array.from({ length: 13 }, (_, index) => ({
      id: `c-${index}`,
      agentId: "seo",
      goalId: "g1",
      threadId: `run-${index}`,
      createdAt: `2026-10-24T08:${String(10 + index).padStart(2, "0")}:00.000Z`,
      summary: "Ask.",
      needsFromOwner: `Ask number ${index}?`,
      status: "pending",
    }));
    const [card] = build({
      agents: [goalAgent],
      checkIns: checkIns as unknown as ReadonlyArray<AgentCheckIn>,
    })["needs-you"];
    expect(card?.key).toBe("check-in:c-12");
    expect(card?.earlierAsks).toHaveLength(EARLIER_ASKS_MAX);
    expect(card?.earlierAsks?.[0]?.checkInId).toBe("c-11");
    expect(card?.earlierAsksTotal).toBe(12);
  });

  it("folds a check-in into its board item only when the whole ask is about that item", () => {
    const goalAgent = agent("ops", "agent:ops", {
      goals: [
        { id: "g1", title: "Accounts", status: "active", schedule: null },
        { id: "g2", title: "Schedules", status: "active", schedule: null },
      ] as unknown as WorkspaceAgent["goals"],
    });
    const ask = (id: string, goalId: string, needsFromOwner: string) => ({
      id,
      agentId: "ops",
      goalId,
      threadId: `run-${id}`,
      createdAt: "2026-10-24T08:00:00.000Z",
      summary: "Sign-in expires soon.",
      needsFromOwner,
      status: "pending",
    });
    const tasks = build({
      agents: [goalAgent],
      checkIns: [
        ask(
          "c-pointer",
          "g1",
          "Please renew the Claude 2 sign-in in CodeWrench before December 5. Board item item_741d524f tracks the renewal.",
        ),
        // The card shows the first sentence only; the second asks for something else.
        ask(
          "c-more",
          "g2",
          "Board item item_741d524f tracks the Claude 2 renewal. Six schedules also need switching back on.",
        ),
      ] as unknown as ReadonlyArray<AgentCheckIn>,
    })["needs-you"];
    expect(tasks.find((task) => task.key === "check-in:c-more")?.detail).toBe(
      "Board item item_741d524f tracks the Claude 2 renewal.",
    );
    const renewal = makeItem({
      id: "item_741d524f" as ReturnType<typeof makeItem>["id"],
      state: "needs_owner",
      title: "Renew the Claude 2 Sign-In",
      question: "Please renew the Claude 2 sign-in in CodeWrench before December 5.",
    });
    const { decisions } = calmInbox({
      board: makeBoard({ items: [renewal] }),
      nowMs: NOW,
      notNow: [],
      aside: new Set(),
      approvals: [],
      tasks,
      voice: [],
      foldCheckIns: true,
    });
    const onItem = decisions.find((decision) => decision.key === renewal.id);
    expect(onItem?.kind === "question" && onItem.checkIns?.map((task) => task.key)).toEqual([
      "check-in:c-pointer",
    ]);
    expect(decisions.map((decision) => decision.key)).toContain("task:check-in:c-more");
  });
});

describe("nextAgentTasksEvent", () => {
  it("sends everything first, then only what changed, and nothing when nothing did", () => {
    const first = build({ threads: [shell("a", { request: "command" }), shell("b")] });
    const start = nextAgentTasksEvent(null, { sections: first });
    expect(start?.event.reset).toBe(true);
    expect(start?.event.upserts.map((item) => item.key).toSorted()).toEqual([
      "thread:a",
      "thread:b",
    ]);
    // The same build again is nothing new, so a streaming token resends nothing.
    expect(nextAgentTasksEvent(start!.sent, { sections: first })).toBeNull();

    const second = build({ threads: [shell("a"), shell("c", { request: "user_input" })] });
    const change = nextAgentTasksEvent(start!.sent, { sections: second });
    expect(change?.event.reset).toBe(false);
    expect(change?.event.upserts.map((item) => item.key).toSorted()).toEqual([
      "thread:a",
      "thread:c",
    ]);
    expect(change?.event.removed).toEqual(["thread:b"]);
    expect(change?.event.order["needs-you"]).toEqual(["thread:c"]);
  });

  it("sends only the sections asked for, so a Home block reads Needs you alone", () => {
    const sections = build({ threads: [shell("a", { request: "command" }), shell("b")] });
    const all = nextAgentTasksEvent(null, { sections });
    const needsYou = nextAgentTasksEvent(null, { sections }, undefined, ["needs-you"]);
    expect(needsYou?.event.upserts.map((item) => item.key)).toEqual(["thread:a"]);
    expect(needsYou?.event.order["needs-you"]).toEqual(all?.event.order["needs-you"]);
    expect(Object.values(needsYou!.event.order).flat()).toEqual(["thread:a"]);
  });

  it("pages Completed", () => {
    const threads = Array.from({ length: 15 }, (_, index) =>
      shell(`t${index}`, {
        latestRunCompletedAt: at(`2026-09-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`),
      }),
    );
    const sections = build({ threads });
    expect(sections.completed).toHaveLength(15);
    const page = nextAgentTasksEvent(null, { sections }, 10);
    expect(page?.event.order.completed).toHaveLength(10);
    expect(page?.event.completedTotal).toBe(15);
    expect(page?.event.upserts).toHaveLength(10);
  });
});
