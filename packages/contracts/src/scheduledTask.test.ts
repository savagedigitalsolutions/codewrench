import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { IsoDateTime } from "./baseSchemas.ts";
import {
  DEPARTMENT_CAPACITY_WAIT,
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  ScheduledTaskSchedule,
  ScheduledTaskUpsertSchedule,
  describeScheduledTaskRunNow,
  isScheduledTaskWaitingForCapacity,
  type ScheduledTask,
} from "./scheduledTask.ts";
import * as ScheduledTaskContracts from "./scheduledTask.ts";

const decodeSchedule = Schema.decodeUnknownSync(ScheduledTaskSchedule);
const decodeUpsertSchedule = Schema.decodeUnknownSync(ScheduledTaskUpsertSchedule);

describe("ScheduledTaskSchedule", () => {
  it("keeps legacy sub-minute persisted schedules readable", () => {
    expect(
      decodeSchedule({
        type: "interval",
        everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS - 1,
      }),
    ).toEqual({
      type: "interval",
      everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS - 1,
    });
  });

  it("still rejects corrupt non-positive persisted intervals", () => {
    expect(() => decodeSchedule({ type: "interval", everyMs: 0 })).toThrow();
  });
});

describe("ScheduledTaskUpsertSchedule", () => {
  it("accepts interval schedules at the one-minute minimum", () => {
    expect(
      decodeUpsertSchedule({
        type: "interval",
        everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS,
      }),
    ).toEqual({
      type: "interval",
      everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS,
    });
  });

  it("rejects interval schedules more frequent than once per minute", () => {
    expect(() =>
      decodeUpsertSchedule({
        type: "interval",
        everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS - 1,
      }),
    ).toThrow();
  });
});

describe("isCapacityWaitReason", () => {
  it("matches department capacity and usage-reading waits while excluding Finance local model waits", () => {
    const isCapacityWaitReason = (
      ScheduledTaskContracts as unknown as {
        isCapacityWaitReason?: (reason: string | null | undefined) => boolean;
      }
    ).isCapacityWaitReason;
    expect(typeof isCapacityWaitReason).toBe("function");
    expect(isCapacityWaitReason?.(DEPARTMENT_CAPACITY_WAIT)).toBe(true);
    expect(isCapacityWaitReason?.("Waiting for a usage reading from Claude 2.")).toBe(true);
    expect(isCapacityWaitReason?.("Finance requires an available, verified local model.")).toBe(
      false,
    );
    expect(isCapacityWaitReason?.("Ordinary transient error")).toBe(false);
    expect(isCapacityWaitReason?.(null)).toBe(false);

    expect(
      isScheduledTaskWaitingForCapacity({
        lastRunStatus: "waiting",
        execution: {
          failureClass: "validation_error",
          quotaProviderId: null,
          nextEligibleAt: null,
          reason: "Waiting for a usage reading from Claude 2.",
        } as ScheduledTask["execution"],
      }),
    ).toBe(true);

    expect(
      isScheduledTaskWaitingForCapacity({
        lastRunStatus: "waiting",
        execution: {
          failureClass: "validation_error",
          quotaProviderId: null,
          nextEligibleAt: null,
          reason: "Finance requires an available, verified local model.",
        } as ScheduledTask["execution"],
      }),
    ).toBe(false);
  });
});

describe("describeScheduledTaskRunNow", () => {
  const nowWinter = Date.parse("2026-12-21T15:00:00.000Z"); // Dec 21, 10:00 AM EST

  it("reports waiting for capacity with Eastern Time when reset time is known", () => {
    const sameDay = describeScheduledTaskRunNow(
      {
        lastRunStatus: "waiting",
        execution: {
          failureClass: "usage_limit",
          quotaProviderId: "codex",
          nextEligibleAt: IsoDateTime.make("2026-12-21T19:00:00.000Z"),
          reason: "Usage limit",
        } as ScheduledTask["execution"],
      },
      nowWinter,
    );
    expect(sameDay).toEqual({
      waitingForCapacity: true,
      waitingUntil: IsoDateTime.make("2026-12-21T19:00:00.000Z"),
      message:
        "Waiting for capacity until 2:00 PM EST. The run will start automatically once capacity is available.",
    });

    const nextDay = describeScheduledTaskRunNow(
      {
        lastRunStatus: "waiting",
        execution: {
          failureClass: "usage_limit",
          quotaProviderId: "codex",
          nextEligibleAt: IsoDateTime.make("2026-12-22T14:30:00.000Z"),
          reason: "Usage limit",
        } as ScheduledTask["execution"],
      },
      nowWinter,
    );
    expect(nextDay.waitingForCapacity).toBe(true);
    expect(nextDay.message).toContain("Waiting for capacity until Dec 22, 9:30 AM EST.");

    const summerEdt = describeScheduledTaskRunNow(
      {
        lastRunStatus: "waiting",
        execution: {
          failureClass: "usage_limit",
          quotaProviderId: "codex",
          nextEligibleAt: IsoDateTime.make("2026-07-15T18:00:00.000Z"),
          reason: "Usage limit",
        } as ScheduledTask["execution"],
      },
      Date.parse("2026-07-15T15:00:00.000Z"),
    );
    expect(summerEdt.message).toContain("2:00 PM EDT");
  });

  it("reports waiting for capacity with unknown reset time when parked on department capacity", () => {
    const parked = describeScheduledTaskRunNow(
      {
        lastRunStatus: "waiting",
        execution: {
          failureClass: "validation_error",
          quotaProviderId: null,
          nextEligibleAt: null,
          reason: DEPARTMENT_CAPACITY_WAIT,
        } as ScheduledTask["execution"],
      },
      nowWinter,
    );
    expect(parked).toEqual({
      waitingForCapacity: true,
      waitingUntil: null,
      message:
        "Waiting for capacity (reset time unknown). The run will start automatically once capacity is available.",
    });
  });

  it("describes Finance local model waits plainly without marking them as alerts capacity waits", () => {
    const localWait = describeScheduledTaskRunNow(
      {
        lastRunStatus: "waiting",
        execution: {
          failureClass: "validation_error",
          quotaProviderId: null,
          nextEligibleAt: null,
          reason: "Finance requires an available, verified local model.",
        } as ScheduledTask["execution"],
      },
      nowWinter,
    );
    expect(localWait.waitingForCapacity).toBe(false);
    expect(localWait.message).toContain("local model");
    expect(localWait.message).not.toContain("Waiting to retry");
  });

  it("reports failed, skipped, and blocked manual runs plainly instead of saying Started", () => {
    const failed = describeScheduledTaskRunNow(
      {
        lastRunStatus: "failed",
        lastRunError: "Provider crashed",
        execution: undefined,
      } as Pick<ScheduledTask, "lastRunStatus" | "lastRunError" | "execution">,
      nowWinter,
    );
    expect(failed.waitingForCapacity).toBe(false);
    expect(failed.message).toContain("failed");
    expect(failed.message).toContain("Provider crashed");
    expect(failed.message).not.toContain("Started");

    const skipped = describeScheduledTaskRunNow(
      {
        lastRunStatus: "skipped",
        lastRunError: null,
        execution: {
          reason: "Precheck found no new items",
        } as ScheduledTask["execution"],
      } as Pick<ScheduledTask, "lastRunStatus" | "lastRunError" | "execution">,
      nowWinter,
    );
    expect(skipped.waitingForCapacity).toBe(false);
    expect(skipped.message).toContain("skipped");
    expect(skipped.message).toContain("Precheck found no new items");
    expect(skipped.message).not.toContain("Started");

    const blocked = describeScheduledTaskRunNow(
      {
        lastRunStatus: "blocked",
        lastRunError: null,
        execution: {
          reason: "Approval required",
        } as ScheduledTask["execution"],
      } as Pick<ScheduledTask, "lastRunStatus" | "lastRunError" | "execution">,
      nowWinter,
    );
    expect(blocked.waitingForCapacity).toBe(false);
    expect(blocked.message).toContain("blocked");
    expect(blocked.message).not.toContain("Started");
  });

  it("reports started plainly when the task is free to run", () => {
    expect(
      describeScheduledTaskRunNow({ lastRunStatus: "running", execution: undefined }, nowWinter),
    ).toEqual({
      waitingForCapacity: false,
      waitingUntil: null,
      message: "Started. The result shows here when it finishes.",
    });
  });
});
