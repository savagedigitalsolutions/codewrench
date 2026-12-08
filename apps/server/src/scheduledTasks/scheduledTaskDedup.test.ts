import { ProjectId, ScheduledTaskId, ThreadId, type ScheduledTask } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { findDuplicateScheduledTask, normalizeScheduledTaskText } from "./scheduledTaskDedup.ts";

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: ScheduledTaskId.make("scheduled-task:1"),
    title: "Daily PR check",
    prompt: "Check open pull requests",
    enabled: true,
    schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3, 5] },
    projectId: ProjectId.make("project-1"),
    threadId: null,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex" as never, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "agent",
    creationSource: "mcp",
    createdAt: "2026-10-01T09:00:00.000Z",
    updatedAt: "2026-10-01T09:00:00.000Z",
    nextRunAt: "2026-10-02T09:00:00.000Z",
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
    ...overrides,
  };
}

describe("scheduledTaskDedup", () => {
  it("normalizes whitespace and case in prompts", () => {
    expect(normalizeScheduledTaskText("  Check   open\nPULL requests\t")).toBe(
      "check open pull requests",
    );
  });

  it("matches equivalent schedules and normalized prompts in the same project and thread", () => {
    const existing = makeTask();
    const matched = findDuplicateScheduledTask([existing], {
      projectId: ProjectId.make("project-1"),
      threadId: null,
      // Unsorted weekdays and single-digit hour represent the exact same schedule.
      schedule: { type: "fixed_time", timeOfDay: "9:00", weekdays: [5, 1, 3] },
      prompt: "  check  OPEN\npull requests ",
    });
    expect(matched?.id).toBe(existing.id);
  });

  it("does not merge tasks with different project, bound thread, schedule, or prompt", () => {
    const existing = makeTask({ threadId: ThreadId.make("thread-a") });
    expect(
      findDuplicateScheduledTask([existing], {
        projectId: ProjectId.make("project-2"),
        threadId: ThreadId.make("thread-a"),
        schedule: existing.schedule,
        prompt: existing.prompt,
      }),
    ).toBeNull();
    expect(
      findDuplicateScheduledTask([existing], {
        projectId: existing.projectId,
        threadId: ThreadId.make("thread-b"),
        schedule: existing.schedule,
        prompt: existing.prompt,
      }),
    ).toBeNull();
    expect(
      findDuplicateScheduledTask([existing], {
        projectId: existing.projectId,
        threadId: null,
        schedule: existing.schedule,
        prompt: existing.prompt,
      }),
    ).toBeNull();
    expect(
      findDuplicateScheduledTask([existing], {
        projectId: existing.projectId,
        threadId: existing.threadId,
        schedule: { type: "interval", everyMs: 3_600_000 },
        prompt: existing.prompt,
      }),
    ).toBeNull();
    expect(
      findDuplicateScheduledTask([existing], {
        projectId: existing.projectId,
        threadId: existing.threadId,
        schedule: existing.schedule,
        prompt: "Check CI failures",
      }),
    ).toBeNull();
  });

  it("prefers an enabled match and then the oldest row when multiple matches exist", () => {
    const pausedOld = makeTask({
      id: ScheduledTaskId.make("scheduled-task:paused-old"),
      enabled: false,
      createdAt: "2026-09-01T00:00:00.000Z",
    });
    const enabledNew = makeTask({
      id: ScheduledTaskId.make("scheduled-task:enabled-new"),
      enabled: true,
      createdAt: "2026-10-10T00:00:00.000Z",
    });
    const enabledOlder = makeTask({
      id: ScheduledTaskId.make("scheduled-task:enabled-older"),
      enabled: true,
      createdAt: "2026-10-02T00:00:00.000Z",
    });

    const matched = findDuplicateScheduledTask([pausedOld, enabledNew, enabledOlder], {
      projectId: enabledOlder.projectId,
      threadId: null,
      schedule: enabledOlder.schedule,
      prompt: enabledOlder.prompt,
    });
    expect(matched?.id).toBe(enabledOlder.id);
  });
});
