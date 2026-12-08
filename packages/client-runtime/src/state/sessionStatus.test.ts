import { describe, expect, it } from "vite-plus/test";
import {
  describeSessionStatus,
  resolveSessionStatus,
  type SessionStatusInput,
} from "./sessionStatus.ts";
const status = (input: Partial<SessionStatusInput> = {}) =>
  resolveSessionStatus({ connectionConfirmed: true, ...input });
const child = { kind: "subagent", taskId: "child", childThreadId: "child-thread" };
describe("session status", () => {
  it("says why a run held by the cap on runs at once has not started, however long it waits", () => {
    const held = {
      status: "starting",
      holdReason: "Waiting for a free slot (12 running)",
      updatedAt: "2026-11-10T10:00:00.000Z",
    };
    const waiting = status({ runtime: held, nowMs: Date.parse("2026-11-10T11:00:00.000Z") });
    expect(waiting).toMatchObject({
      kind: "queued",
      label: "Waiting for a free slot (12 running)",
      isSpinning: false,
    });
    expect(waiting.progressUnconfirmed).toBeUndefined();
    expect(describeSessionStatus(waiting)).toBe("Waiting for a free slot (12 running)");
    // A reason left on a run that has since begun, stopped or finished is not shown.
    for (const later of ["running", "cancelled", "completed"])
      expect(status({ runtime: { ...held, status: later } }).label).not.toContain("free slot");
    // A question for the owner still comes first.
    expect(status({ runtime: held, hasPendingUserInput: true }).kind).toBe("needs-input");
  });
  it("does not call an undispatched agent working", () => {
    expect(status({ runtime: { status: "starting" } })).toMatchObject({
      kind: "queued",
      label: "Starting agent",
      isSpinning: false,
    });
    expect(status({ runtime: { status: "preparing" } })).toMatchObject({
      kind: "queued",
      label: "Preparing agent",
      isSpinning: false,
    });
  });
  it("withdraws the working claim after silence and restores it on new provider activity", () => {
    const start = "2026-11-05T08:00:00Z";
    const nowMs = Date.parse(start) + 5 * 60_000;
    expect(status({ runtime: { status: "running", updatedAt: start }, nowMs })).toMatchObject({
      kind: "waiting",
      label: "No activity for 5m · progress unconfirmed",
      isSpinning: false,
    });
    expect(
      status({ runtime: { status: "running", updatedAt: "2026-11-05T08:05:00Z" }, nowMs }),
    ).toMatchObject({
      kind: "working",
      isSpinning: true,
    });
    expect(
      status({ runtime: { status: "running", updatedAt: start }, hasPendingApprovals: true, nowMs })
        .kind,
    ).toBe("needs-input");
    expect(
      status({
        runtime: { status: "running", updatedAt: start },
        connectionConfirmed: false,
        nowMs,
      }).kind,
    ).toBe("reconnecting");
  });
  it("stops claiming silent helpers are running while preserving fresh helpers", () => {
    const nowMs = Date.parse("2026-11-05T08:10:00Z");
    const quietChild = { ...child, state: "running" as const, updatedAt: "2026-11-05T08:00:00Z" };
    expect(status({ pendingBackgroundTasks: [quietChild], nowMs })).toMatchObject({
      kind: "waiting",
      label: "1 agent status unavailable",
      isSpinning: false,
      activeAgentCount: null,
    });
    expect(
      status({
        pendingBackgroundTasks: [
          quietChild,
          {
            ...child,
            taskId: "fresh",
            childThreadId: "fresh-thread",
            updatedAt: "2026-11-05T08:10:00Z",
          },
        ],
        nowMs,
      }).isSpinning,
    ).toBe(true);
  });
  it("keeps children active after the foreground completes, including resumed/nested roster entries", () => {
    expect(
      status({
        latestRun: { status: "completed" },
        runtime: { status: "idle" },
        pendingBackgroundTasks: [child],
      }),
    ).toMatchObject({
      kind: "agents-working",
      label: "1 agent working",
      isSpinning: true,
      activeAgentCount: 1,
    });
    expect(
      status({
        latestRun: { status: "completed" },
        pendingBackgroundTasks: [
          child,
          { ...child, taskId: "resumed" },
          { ...child, taskId: "nested", childThreadId: "nested-thread" },
        ],
      }).activeAgentCount,
    ).toBe(2);
    expect(status({ latestRun: { status: "completed" }, pendingBackgroundTasks: [] }).kind).toBe(
      "idle",
    );
  });
  it("names the helpers when only they are running, never a bare Working", () => {
    expect(
      status({
        latestRun: { status: "completed" },
        runtime: { status: "idle" },
        pendingBackgroundTasks: [child, { ...child, taskId: "b", childThreadId: "b-thread" }],
      }).label,
    ).toBe("2 agents working");
    // The thread's own run still reads Working, with its helpers counted beside it.
    expect(
      status({ runtime: { status: "running" }, pendingBackgroundTasks: [child] }),
    ).toMatchObject({ kind: "working", label: "Working", activeAgentCount: 1 });
  });
  it("does not invent an agent count for unidentified provider work", () => {
    expect(
      status({ pendingBackgroundTasks: [{ taskId: "unknown", kind: "background_task" }] }),
    ).toMatchObject({
      kind: "working",
      label: "1 background task running",
      activeAgentCount: null,
      backgroundTaskCount: 1,
      isSpinning: true,
    });
  });
  it("distinguishes queued work and foreground activity", () => {
    expect(status({ runtime: { status: "queued" } })).toMatchObject({
      kind: "queued",
      isSpinning: false,
    });
    expect(status({ hasQueuedMessages: true }).kind).toBe("queued");
    expect(status({ runtime: { status: "running" }, latestRun: { status: "queued" } }).kind).toBe(
      "working",
    );
  });
  it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
    "surfaces %s above work",
    (key) => {
      expect(status({ [key]: true, runtime: { status: "running" } })).toMatchObject({
        kind: "needs-input",
        isSpinning: key === "hasPendingUserInput",
      });
      expect(status({ [key]: true, pendingBackgroundTasks: [child] }).isSpinning).toBe(true);
    },
  );
  it.each(["failed", "interrupted", "cancelled", "completed"])(
    "presents terminal %s without claiming objective completion",
    (state) => {
      expect(status({ latestRun: { status: state }, runtime: { status: "idle" } }).kind).toBe(
        state === "failed" ? "failed" : state === "completed" ? "idle" : "stopped",
      );
    },
  );
  it("overrides all cached evidence while reconnecting", () => {
    expect(
      status({
        connectionConfirmed: false,
        hasPendingApprovals: true,
        runtime: { status: "running" },
        pendingBackgroundTasks: [child],
      }),
    ).toEqual({
      kind: "reconnecting",
      label: "Reconnecting—status unavailable",
      isSpinning: false,
      activeAgentCount: null,
      needsInput: false,
      backgroundTaskCount: 0,
      foregroundOutcome: null,
    });
  });
  it("keeps confirmed activity visible even when the inbox entry is closed", () => {
    for (const closed of [
      { settledOverride: "settled" },
      { archivedAt: "2020-01-01" },
      { deletedAt: "2020-01-01" },
    ]) {
      expect(status({ ...closed, runtime: { status: "running" } }).kind).toBe("working");
      expect(
        status({
          ...closed,
          runtime: { status: "idle" },
          latestRun: { status: "completed" },
          pendingBackgroundTasks: [child],
        }).kind,
      ).toBe("agents-working");
      expect(
        status({ ...closed, runtime: { status: "idle" }, latestRun: { status: "completed" } }).kind,
      ).toBe("idle");
    }
  });
  it("uses a durable active run while runtime is idle during recovery", () => {
    for (const run of ["preparing", "starting", "running", "waiting"])
      expect(status({ runtime: { status: "idle" }, latestRun: { status: run } }).isSpinning).toBe(
        run === "running",
      );
    expect(status({ runtime: { status: "failed" }, latestRun: { status: "running" } }).kind).toBe(
      "failed",
    );
    expect(
      status({ runtime: { status: "completed" }, latestRun: { status: "running" } }).kind,
    ).toBe("idle");
  });
  it("does not spin a native blocked turn while async questions can coexist with work", () => {
    expect(
      status({
        hasPendingUserInput: true,
        hasBlockingUserInput: true,
        runtime: { status: "running" },
      }),
    ).toMatchObject({ needsInput: true, isSpinning: false });
  });

  it("keeps async questions separate from foreground execution and outcome", () => {
    expect(status({ hasPendingUserInput: true, runtime: { status: "running" } })).toMatchObject({
      needsInput: true,
      isSpinning: true,
    });
    for (const state of ["failed", "interrupted"])
      expect(status({ hasPendingUserInput: true, latestRun: { status: state } }).label).toContain(
        state === "failed" ? "Failed" : "Stopped",
      );
  });

  // 2026-10-27: execution, required input and helpers are separate signals.
  it("keeps needs-input apart from execution so a spinner and an attention mark can coexist", () => {
    const blocked = status({
      hasPendingUserInput: true,
      latestRun: { status: "completed" },
      pendingBackgroundTasks: [child],
    });
    expect(blocked).toMatchObject({ kind: "needs-input", needsInput: true, isSpinning: true });
    // Blocked on the user with nothing else running: an attention mark, no spinner.
    expect(status({ hasPendingApprovals: true, runtime: { status: "running" } })).toMatchObject({
      needsInput: true,
      isSpinning: false,
    });
    expect(status({ runtime: { status: "running" } }).needsInput).toBe(false);
  });
  it.each([
    ["failed", "Failed"],
    ["interrupted", "Stopped"],
    ["cancelled", "Stopped"],
  ] as const)("shows a %s main turn beside helpers that are still running", (run, word) => {
    expect(
      status({
        latestRun: { status: run },
        runtime: { status: "idle" },
        pendingBackgroundTasks: [child],
      }),
    ).toMatchObject({
      kind: "agents-working",
      label: `${word} · 1 agent working`,
      isSpinning: true,
      foregroundOutcome: word === "Failed" ? "failed" : "stopped",
    });
    expect(
      status({
        latestRun: { status: run },
        pendingBackgroundTasks: [{ taskId: "dl", kind: "command" }],
      }).label,
    ).toBe(`${word} · 1 background task running`);
  });
  it("counts commands as background tasks, never as agents", () => {
    const mixed = status({
      latestRun: { status: "completed" },
      pendingBackgroundTasks: [
        child,
        { taskId: "cmd-1", kind: "command" },
        { taskId: "cmd-2", kind: "command" },
      ],
    });
    expect(mixed).toMatchObject({
      activeAgentCount: 1,
      backgroundTaskCount: 2,
      label: "1 agent working · 2 background tasks",
    });
  });
});

describe("status line", () => {
  it("adds helpers the label does not already name, with the right plural", () => {
    const line = (input: Partial<SessionStatusInput>) => describeSessionStatus(status(input));
    expect(line({ hasPendingUserInput: true, pendingBackgroundTasks: [child] })).toBe(
      "Needs your input · 1 agent running",
    );
    expect(
      line({
        runtime: { status: "running" },
        pendingBackgroundTasks: [child, { taskId: "c", kind: "command" }],
      }),
    ).toBe("Working · 1 agent · 1 background task");
    expect(line({ latestRun: { status: "failed" }, pendingBackgroundTasks: [child] })).toBe(
      "Failed · 1 agent working",
    );
    expect(line({ latestRun: { status: "completed" } })).toBe("Idle");
    expect(line({ connectionConfirmed: false, pendingBackgroundTasks: [child] })).toBe(
      "Reconnecting—status unavailable",
    );
  });
});
