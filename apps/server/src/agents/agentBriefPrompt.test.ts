import { AGENT_BRIEF_TASK_ID, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  AGENT_BRIEF_PROMPT,
  briefInputs,
  briefSchedule,
  composeBriefPrompt,
  headlineTaskOf,
  headlineTasks,
  type BriefFacts,
} from "./agentBriefPrompt.ts";

const NOW = Date.parse("2026-10-24T08:00:00.000Z");
const at = (iso: string) => DateTime.makeUnsafe(iso);

const shellFixture = (
  overrides: Partial<Record<keyof OrchestrationV2ThreadShell, unknown>> = {},
): OrchestrationV2ThreadShell =>
  ({
    id: "thread-1",
    projectId: "project-1",
    title: "SEO plan",
    archivedAt: null,
    deletedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" },
    settledOverride: null,
    snoozedUntil: null,
    latestRunId: "run-1",
    latestRunCompletedAt: at("2026-10-24T07:00:00.000Z"),
    activeRunId: null,
    interactionMode: "default",
    hasActionableProposedPlan: false,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    lastError: null,
    updatedAt: at("2026-10-24T07:00:00.000Z"),
    ...overrides,
  }) as OrchestrationV2ThreadShell;

const facts = (
  shells: ReadonlyArray<OrchestrationV2ThreadShell>,
  extra: Partial<BriefFacts> = {},
): BriefFacts => ({
  shells,
  includeSchedule: () => true,
  agentThreadIds: new Set(),
  checkIns: [],
  uncertainRuns: [],
  ...extra,
});

describe("briefSchedule", () => {
  it("runs at the chosen time on the chosen days, every day for none or all seven", () => {
    const base = {
      enabled: true,
      timeOfDay: "08:00",
      weekdays: [5, 1, 3],
      notifyNeedsYou: true,
      notifyDone: false,
      notifyFailed: true,
      alertIntervalMinutes: 30,
      goalCheckIn: { type: "fixed_time" as const, timeOfDay: "09:00" },
    };
    expect(briefSchedule(base)).toEqual({
      type: "fixed_time",
      timeOfDay: "08:00",
      weekdays: [1, 3, 5],
    });
    expect(briefSchedule({ ...base, weekdays: [] })).toEqual({
      type: "fixed_time",
      timeOfDay: "08:00",
    });
    expect(briefSchedule({ ...base, weekdays: [0, 1, 2, 3, 4, 5, 6] })).toEqual({
      type: "fixed_time",
      timeOfDay: "08:00",
    });
  });
});

describe("headlineTaskOf", () => {
  it("leaves out helpers, Director workers and archived threads", () => {
    expect(
      headlineTaskOf(
        shellFixture({
          lineage: { parentThreadId: "p", relationshipToParent: "subagent", rootThreadId: "p" },
        }),
        NOW,
      ),
    ).toBeNull();
    expect(headlineTaskOf(shellFixture({ id: "director-worker:abc" }), NOW)).toBeNull();
    expect(
      headlineTaskOf(shellFixture({ archivedAt: at("2026-10-23T00:00:00Z") }), NOW),
    ).toBeNull();
  });

  it("names a question by its request, so a second one counts as new, even when settled", () => {
    const task = headlineTaskOf(
      shellFixture({
        settledOverride: "settled",
        activeRunId: "run-2",
        pendingRuntimeRequest: {
          id: "req-9",
          kind: "user_input",
          createdAt: at("2026-10-24T07:59:00Z"),
        },
      }),
      NOW,
    );
    expect(task?.need).toEqual({ kind: "needs-you", key: "thread-1:request:req-9" });
  });

  it("counts a failure for a week unless it was put away, and a finished run as done", () => {
    expect(headlineTaskOf(shellFixture({ status: "failed" }), NOW)?.need).toEqual({
      kind: "failed",
      key: "thread-1:failed:run-1",
    });
    expect(
      headlineTaskOf(
        shellFixture({ status: "failed", latestRunCompletedAt: at("2026-10-10T00:00:00Z") }),
        NOW,
      )?.need,
    ).toBeNull();
    expect(
      headlineTaskOf(shellFixture({ status: "failed", settledOverride: "settled" }), NOW)?.need,
    ).toBeNull();
    expect(headlineTaskOf(shellFixture(), NOW)?.finishedRunKey).toBe("run-1");
    expect(headlineTaskOf(shellFixture({ activeRunId: "run-2" }), NOW)).toMatchObject({
      working: true,
      finishedRunKey: null,
    });
  });
});

describe("headlineTasks", () => {
  it("counts like Tasks: an agent's settled thread still counts, check-ins and uncertain runs too", () => {
    const settledFailure = shellFixture({
      id: "agent-thread",
      status: "failed",
      settledOverride: "settled",
    });
    expect(headlineTasks(facts([settledFailure]), NOW).map((task) => task.need)).toEqual([null]);
    expect(
      headlineTasks(
        facts([settledFailure], {
          agentThreadIds: new Set(["agent-thread"]),
          checkIns: [{ id: "c1", title: "Goal", detail: null }],
          uncertainRuns: [{ id: "d1", title: "Director run" }],
        }),
        NOW,
      ).map((task) => task.need?.key),
    ).toEqual(["agent-thread:failed:run-1", "check-in:c1", "director:d1"]);
  });
});

describe("briefInputs and composeBriefPrompt", () => {
  const reply = (text: string) => ({
    id: "m",
    role: "assistant",
    text,
    updatedAt: at("2026-10-24T07:00:00Z"),
  });

  it("gathers what needs you, what failed, what finished, what runs and what is scheduled today", () => {
    const inputs = briefInputs({
      facts: facts(
        [
          shellFixture({
            id: "a",
            title: "Chicago location",
            activeRunId: "run-a",
            pendingRuntimeRequest: {
              id: "r",
              kind: "permission",
              createdAt: at("2026-10-24T07:30Z"),
            },
            latestVisibleMessage: reply("The health permit needs your OK and $640."),
          }),
          shellFixture({
            id: "b",
            title: "Deck",
            status: "failed",
            lastError: "Provider quota hit",
          }),
          shellFixture({
            id: "c",
            title: "Rank check",
            latestVisibleMessage: reply("25 of 26 pages are indexed."),
          }),
          shellFixture({
            id: "d",
            title: "Old work",
            latestRunCompletedAt: at("2026-10-22T07:00:00Z"),
          }),
          shellFixture({ id: "e", title: "Inbox sweep", activeRunId: "run-e", status: "running" }),
        ],
        {
          checkIns: [
            { id: "c1", title: "Keep the inbox clear", detail: "Approve the reply to Dana?" },
          ],
          uncertainRuns: [{ id: "d1", title: "Director run" }],
        },
      ),
      tasks: [
        {
          id: "t1",
          title: "Weekly SEO report",
          enabled: true,
          nextRunAt: "2026-10-24T15:00:00.000Z",
        },
        { id: "t2", title: "Tomorrow", enabled: true, nextRunAt: "2026-10-25T09:00:00.000Z" },
        {
          id: AGENT_BRIEF_TASK_ID,
          title: "Morning brief",
          enabled: true,
          nextRunAt: "2026-10-24T20:00:00.000Z",
        },
        { id: "t3", title: "Paused", enabled: false, nextRunAt: "2026-10-24T10:00:00.000Z" },
      ] as never,
      sinceMs: Date.parse("2026-10-23T08:00:00.000Z"),
      nowMs: NOW,
      endOfDayMs: Date.parse("2026-10-24T23:59:59.999Z"),
      timeZone: "UTC",
    });
    expect(inputs.headline).toBe("1 thing in progress and 4 that need you");
    expect(inputs.needsYou).toEqual([
      { title: "Chicago location", detail: "The health permit needs your OK and $640." },
      { title: "Keep the inbox clear", detail: "Approve the reply to Dana?" },
      {
        title: "Director run",
        detail: "Its outcome is uncertain. Check it before it runs again.",
      },
    ]);
    expect(inputs.failed).toEqual([{ title: "Deck", detail: "Provider quota hit" }]);
    expect(inputs.finished.map((line) => line.title)).toEqual(["Rank check"]);
    expect(inputs.working.map((line) => line.title)).toEqual(["Inbox sweep"]);
    expect(inputs.scheduledToday).toEqual([{ title: "Weekly SEO report", detail: "3:00 PM" }]);

    const prompt = composeBriefPrompt(AGENT_BRIEF_PROMPT, inputs);
    expect(prompt.startsWith(AGENT_BRIEF_PROMPT)).toBe(true);
    expect(prompt).toContain('"Task: what happened. What is ready. What needs you."');
    expect(prompt).toContain("Right now: 1 thing in progress and 4 that need you.");
    expect(prompt).toContain(
      "Needs me:\n- Chicago location: The health permit needs your OK and $640.",
    );
    expect(prompt).toContain(
      "Finished since the last brief:\n- Rank check: 25 of 26 pages are indexed.",
    );
    expect(prompt).toContain("Scheduled for later today:\n- Weekly SEO report: 3:00 PM");
  });

  it("says none for an empty section and caps a long one", () => {
    const shells = Array.from({ length: 20 }, (_, index) =>
      shellFixture({ id: `t${index}`, title: `Task ${index}`, activeRunId: `run-${index}` }),
    );
    const prompt = composeBriefPrompt(
      AGENT_BRIEF_PROMPT,
      briefInputs({ facts: facts(shells), tasks: [], sinceMs: null, nowMs: NOW, endOfDayMs: NOW }),
    );
    expect(prompt).toContain("Needs me: none.");
    expect(prompt).toContain("- and 5 more");
  });
});
