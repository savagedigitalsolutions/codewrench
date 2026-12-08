import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  oneLineResult,
  threadRowSecondLine,
  type ThreadRowSummaryInput,
} from "./threadRowSummary.ts";

const NOW = Date.parse("2026-11-10T10:00:00.000Z");
const ago = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - minutes * 60_000));

const row = (overrides: Partial<ThreadRowSummaryInput> = {}): ThreadRowSummaryInput =>
  ({
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    runtime: null,
    latestRun: {
      runId: "run-1",
      status: "completed",
      requestedAt: ago(30),
      startedAt: ago(30),
      completedAt: ago(5),
      assistantMessageId: null,
    },
    lastVisitedAt: ago(60),
    manualUnreadAt: null,
    pendingBackgroundTasks: [],
    latestUserMessageAt: ago(30),
    updatedAt: ago(5),
    createdAt: ago(120),
    source: {
      latestVisibleMessage: {
        id: "m",
        role: "assistant",
        text: "## Done\n- **Merged** `#202` and #203",
        updatedAt: ago(5),
      },
    },
    ...overrides,
  }) as ThreadRowSummaryInput;

describe("threadRowSecondLine", () => {
  it("says a finished run is unread until opened, timed from when it finished", () => {
    expect(threadRowSecondLine(row(), NOW)).toEqual({
      status: "Done · unread",
      age: "5m",
      result: "Done Merged #202 and #203",
    });
    expect(threadRowSecondLine(row({ lastVisitedAt: ago(1) }), NOW).status).toBe("Done");
  });

  it("puts what needs the person first, then work in progress", () => {
    expect(threadRowSecondLine(row({ hasPendingUserInput: true }), NOW).status).toBe(
      "Needs your input",
    );
    const working = row({
      runtime: {
        status: "running",
        activeRunId: "run-1",
        activityStartedAt: ago(12),
        providerInstanceId: "codex",
        providerName: null,
        lastError: null,
        updatedAt: ago(1),
      },
    } as Partial<ThreadRowSummaryInput>);
    expect(threadRowSecondLine(working, NOW)).toMatchObject({ status: "Working", age: "12m" });
  });

  it("names failures, limits and stops", () => {
    const failed = (lastErrorClass: string | null) =>
      row({
        runtime: {
          status: "failed",
          activeRunId: null,
          providerInstanceId: "codex",
          providerName: null,
          lastError: "boom",
          lastErrorClass,
          updatedAt: ago(5),
        },
      } as Partial<ThreadRowSummaryInput>);
    expect(threadRowSecondLine(failed(null), NOW).status).toBe("Failed");
    expect(threadRowSecondLine(failed("usage_limit"), NOW).status).toBe("Paused for limit");
    const stopped = row({
      latestRun: { ...row().latestRun!, status: "cancelled" },
    });
    expect(threadRowSecondLine(stopped, NOW).status).toBe("Stopped");
  });
});

describe("oneLineResult", () => {
  it("drops markdown marks and caps the line at 140 characters", () => {
    expect(oneLineResult("> quoted\n1. first\n* __bold__")).toBe("quoted first bold");
    expect(oneLineResult("   \n")).toBeNull();
    const long = oneLineResult("word ".repeat(60))!;
    expect(long.length).toBe(140);
    expect(long.endsWith("…")).toBe(true);
  });
});
