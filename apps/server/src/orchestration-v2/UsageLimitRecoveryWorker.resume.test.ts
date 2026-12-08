import {
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import type * as ProjectionStore from "./ProjectionStore.ts";
import { limitQueueReleaseCommand, limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";

const STOPPED_AT = Date.parse("2026-11-10T10:00:00.000Z");
const RESET_AT = "2026-11-10T15:00:00.000Z";
const RESET_MS = Date.parse(RESET_AT);

const limited = (
  overrides: Partial<ProjectionStore.ProjectionLimitRecoveryCandidate> = {},
): ProjectionStore.ProjectionLimitRecoveryCandidate => ({
  id: ThreadId.make("thread-1"),
  status: "failed",
  lastErrorClass: "usage_limit",
  latestRunId: RunId.make("run-7"),
  usageLimitResetAt: RESET_AT,
  archivedAt: null,
  settledOverride: null,
  pendingRuntimeRequest: null,
  latestRunCompletedAt: DateTime.makeUnsafe(STOPPED_AT),
  updatedAt: DateTime.makeUnsafe(STOPPED_AT),
  limitRecovery: null,
  snoozedUntil: null,
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-big" },
  ...overrides,
});

const armed = (runId = "run-7", resetAt = RESET_AT) =>
  limited({
    latestRunId: RunId.make(runId),
    usageLimitResetAt: resetAt,
    limitRecovery: { runId: RunId.make(runId), resetAt, autoResume: true },
  });

it("arms a limited thread first, and only resumes once the reset has passed", () => {
  expect(limitRecoveryCommand(limited(), true, STOPPED_AT)).toMatchObject({
    type: "thread.metadata.update",
    limitRecovery: { runId: "run-7", resetAt: RESET_AT, autoResume: true },
  });
  expect(limitRecoveryCommand(armed(), true, RESET_MS - 1)).toBeNull();
  expect(limitRecoveryCommand(armed(), true, RESET_MS)).toMatchObject({
    type: "message.dispatch",
    usageLimitContinuationOfRunId: "run-7",
  });
});

it("resumes once per reset: a repeated sweep sends the same command again", () => {
  const first = limitRecoveryCommand(armed(), true, RESET_MS);
  const later = limitRecoveryCommand(armed(), true, RESET_MS + 60_000);
  expect(first?.commandId).toBe(later?.commandId);
  expect(first?.commandId).toBe(`limit-resume:thread-1:run-7:${RESET_MS}:legacy`);
});

it("leaves a thread alone when nobody armed it and auto-resume is off", () => {
  expect(limitRecoveryCommand(limited(), false, STOPPED_AT)).toBeNull();
});

it("does not loop when the resumed run hits the same limit again", () => {
  // The resumed run failed after the old reset: that reset cannot start another retry.
  const failedAgain = limited({
    latestRunId: RunId.make("run-8"),
    latestRunCompletedAt: DateTime.makeUnsafe(RESET_MS + 30_000),
    updatedAt: DateTime.makeUnsafe(RESET_MS + 30_000),
  });
  expect(limitRecoveryCommand(failedAgain, true, RESET_MS + 60_000)).toBeNull();

  // With a new reset it is a new wait, armed again and not resumed before that time.
  const nextReset = "2026-11-10T20:00:30.000Z";
  const waiting = { ...failedAgain, usageLimitResetAt: nextReset };
  expect(limitRecoveryCommand(waiting, true, RESET_MS + 60_000)).toMatchObject({
    type: "thread.metadata.update",
    limitRecovery: { runId: "run-8", resetAt: nextReset },
  });
  expect(limitRecoveryCommand(armed("run-8", nextReset), true, RESET_MS + 60_000)).toBeNull();
});

it("resumes an armed thread before resetAt when quotaClearedEarly is true", () => {
  expect(limitRecoveryCommand(armed(), true, RESET_MS - 1, false, true)).toMatchObject({
    type: "message.dispatch",
    usageLimitContinuationOfRunId: "run-7",
  });

  // Limit-recovery auto-snooze (snoozedUntil === resetAt) also wakes early.
  const autoSnoozed = limited({
    limitRecovery: {
      runId: RunId.make("run-7"),
      resetAt: RESET_AT,
      autoResume: true,
      snooze: true,
    },
    snoozedUntil: DateTime.makeUnsafe(RESET_MS),
  });
  expect(limitRecoveryCommand(autoSnoozed, true, RESET_MS - 1, true, true)).toMatchObject({
    type: "message.dispatch",
    usageLimitContinuationOfRunId: "run-7",
  });

  // A manual snooze to a different time is still respected.
  const manualSnoozed = limited({
    limitRecovery: {
      runId: RunId.make("run-7"),
      resetAt: RESET_AT,
      autoResume: true,
      snooze: true,
    },
    snoozedUntil: DateTime.makeUnsafe(RESET_MS + 60_000),
  });
  expect(limitRecoveryCommand(manualSnoozed, true, RESET_MS - 1, true, true)).toBeNull();
});

it("releases queued runs before resetAt when quotaClearedEarly is true", () => {
  const projection = {
    thread: {
      id: ThreadId.make("thread-queue-1"),
      archivedAt: null,
      deletedAt: null,
      providerInstanceId: ProviderInstanceId.make("claude-2"),
      limitRecovery: null,
    },
    runs: [
      {
        id: RunId.make("run-7"),
        status: "failed",
        ordinal: 1,
        rootNodeId: "node-1",
        completedAt: DateTime.makeUnsafe(STOPPED_AT),
      },
      {
        id: RunId.make("run-8"),
        status: "queued",
        ordinal: 2,
        rootNodeId: "node-2",
        completedAt: null,
      },
    ],
    turnItems: [
      {
        id: "item-1",
        runId: RunId.make("run-7"),
        nodeId: "node-1",
        type: "error",
        status: "failed",
        ordinal: 1,
        updatedAt: DateTime.makeUnsafe(STOPPED_AT),
        failure: {
          class: "usage_limit",
          message: "You've hit your limit",
          code: null,
          retryable: true,
          resetAt: RESET_AT,
        },
      },
    ],
    providerSessions: [],
  } as unknown as Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "turnItems" | "providerSessions"
  >;

  expect(limitQueueReleaseCommand(projection, RESET_MS - 1, false)).toBeNull();
  expect(limitQueueReleaseCommand(projection, RESET_MS - 1, true)).toMatchObject({
    type: "queue.resume",
    threadId: "thread-queue-1",
  });
});
