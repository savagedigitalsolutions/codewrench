import {
  MessageId,
  promptTooLongRecoveryMessageId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  unsupportedHistoryRecoveryMessageId,
  wakeRetryMessageId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "@effect/vitest";

import {
  findSupersededQueuedRuns,
  resolveContinuationOriginOrdinal,
} from "./SupersededQueuedRuns.ts";

const THREAD_ID = ThreadId.make("director-planner:team:abc:claude-2");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("claude-2");
const PROVIDER_THREAD_ID = ProviderThreadId.make("pt-1");
const NOW = DateTime.makeUnsafe("2026-12-15T12:00:00.000Z");

const makeRun = (
  ordinal: number,
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run => ({
  id: RunId.make(`run:thread:${encodeURIComponent(THREAD_ID)}:ordinal:${ordinal}`),
  threadId: THREAD_ID,
  ordinal,
  providerInstanceId: PROVIDER_INSTANCE_ID,
  modelSelection: {
    instanceId: PROVIDER_INSTANCE_ID,
    model: "claude-opus-4-6",
  },
  providerThreadId: PROVIDER_THREAD_ID,
  userMessageId: MessageId.make(`msg-${ordinal}`),
  rootNodeId: null,
  activeAttemptId: null,
  status: "completed",
  queuePosition: null,
  requestedAt: NOW,
  startedAt: NOW,
  completedAt: NOW,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

describe("SupersededQueuedRuns", () => {
  it("flags lower-ordinal queued runs superseded by a newer fresh run", () => {
    const runs = [
      makeRun(158, { status: "failed" }),
      makeRun(159, {
        status: "queued",
        queuePosition: 1,
        queueHeld: true,
        startedAt: null,
        completedAt: null,
      }),
      makeRun(160, { status: "failed" }),
      makeRun(161, {
        status: "queued",
        queuePosition: 1,
        queueHeld: true,
        startedAt: null,
        completedAt: null,
      }),
      makeRun(162, { status: "failed" }),
    ];

    expect(findSupersededQueuedRuns(runs).map((run) => run.ordinal)).toEqual([159, 161]);
  });

  it("preserves held queued runs when there is no higher-ordinal run", () => {
    const runs = [
      makeRun(1, { status: "interrupted" }),
      makeRun(2, {
        status: "queued",
        queuePosition: 1,
        queueHeld: true,
        startedAt: null,
        completedAt: null,
      }),
    ];

    expect(findSupersededQueuedRuns(runs)).toEqual([]);
  });

  it("preserves held queued runs when higher-ordinal runs only continue an older run", () => {
    const run1 = makeRun(1, { status: "failed" });
    const queued = makeRun(2, {
      status: "queued",
      queuePosition: 1,
      queueHeld: true,
      startedAt: null,
      completedAt: null,
    });
    const manualContinue = makeRun(3, {
      status: "starting",
      continuationOfRunId: run1.id,
      completedAt: null,
    });
    const legacyResume = makeRun(4, {
      status: "completed",
      userMessageId: MessageId.make(`limit-resume:${THREAD_ID}:${run1.id}:req-1`),
    });
    const restart1 = makeRun(5, {
      status: "cancelled",
      restartContinuationOfRunId: run1.id,
    });
    const restart2 = makeRun(6, {
      status: "failed",
      restartContinuationOfRunId: restart1.id,
    });

    const runs = [run1, queued, manualContinue, legacyResume, restart1, restart2];
    const runById = new Map(runs.map((run) => [run.id, run]));

    expect(resolveContinuationOriginOrdinal(manualContinue, runById)).toBe(1);
    expect(resolveContinuationOriginOrdinal(legacyResume, runById)).toBe(1);
    expect(resolveContinuationOriginOrdinal(restart2, runById)).toBe(1);
    expect(findSupersededQueuedRuns(runs)).toEqual([]);
  });

  it("preserves queued runs when a multi-hop continuation's intermediate ancestor is not loaded", () => {
    // Recovery projections load the latest run (ordinal 4) and latest non-continuation run
    // (ordinal 1), omitting intermediate cancelled continuation ordinal 3.
    const run1 = makeRun(1, { status: "cancelled" });
    const queued = makeRun(2, {
      status: "queued",
      queuePosition: 1,
      queueHeld: false,
      startedAt: null,
      completedAt: null,
    });
    const unloadedRestart3Id = RunId.make(`run:thread:${encodeURIComponent(THREAD_ID)}:ordinal:3`);
    const restart4 = makeRun(4, {
      status: "running",
      restartContinuationOfRunId: unloadedRestart3Id,
      completedAt: null,
    });

    expect(findSupersededQueuedRuns([run1, queued, restart4])).toEqual([]);
  });

  it("flags a lower-ordinal queued run when a newer fresh run precedes a legacy limit-move", () => {
    // Mirrors production director-planner:...:claude-2 where ordinal 32 was queued/held,
    // ordinal 39 was a later fresh run (loaded by recovery projection), and ordinal 40 was
    // a legacy limit-move continuation of ordinal 39.
    const queued = makeRun(32, {
      status: "queued",
      queuePosition: 1,
      queueHeld: true,
      startedAt: null,
      completedAt: null,
    });
    const fresh39 = makeRun(39, { status: "failed" });
    const limitMove = makeRun(40, {
      status: "completed",
      userMessageId: MessageId.make(`limit-move:${THREAD_ID}:${fresh39.id}`),
    });

    const runs = [queued, fresh39, limitMove];
    const runById = new Map(runs.map((run) => [run.id, run]));

    expect(resolveContinuationOriginOrdinal(limitMove, runById)).toBe(39);
    expect(findSupersededQueuedRuns(runs).map((run) => run.ordinal)).toEqual([32]);
  });

  it("preserves held queued runs across prompt-too-long, unsupported-history, and wake-retry recoveries", () => {
    const run1 = makeRun(1, { status: "failed" });
    const queued = makeRun(2, {
      status: "queued",
      queuePosition: 1,
      queueHeld: true,
      startedAt: null,
      completedAt: null,
    });
    const promptTooLongCompact = makeRun(3, {
      status: "completed",
      userMessageId: MessageId.make(promptTooLongRecoveryMessageId("compact", run1.id)),
    });
    const promptTooLongRetry = makeRun(4, {
      status: "completed",
      continuationOfRunId: run1.id,
      userMessageId: MessageId.make(promptTooLongRecoveryMessageId("retry", run1.id)),
    });
    const unsupportedHistory = makeRun(5, {
      status: "completed",
      userMessageId: MessageId.make(unsupportedHistoryRecoveryMessageId(run1.id)),
    });
    const wakeRetry = makeRun(6, {
      status: "completed",
      userMessageId: MessageId.make(wakeRetryMessageId(run1.id)),
    });

    const runs = [
      run1,
      queued,
      promptTooLongCompact,
      promptTooLongRetry,
      unsupportedHistory,
      wakeRetry,
    ];
    const runById = new Map(runs.map((run) => [run.id, run]));

    expect(resolveContinuationOriginOrdinal(promptTooLongCompact, runById)).toBe(1);
    expect(resolveContinuationOriginOrdinal(promptTooLongRetry, runById)).toBe(1);
    expect(resolveContinuationOriginOrdinal(unsupportedHistory, runById)).toBe(1);
    expect(resolveContinuationOriginOrdinal(wakeRetry, runById)).toBe(1);
    expect(findSupersededQueuedRuns(runs)).toEqual([]);
    // Even when run1 is not loaded in a partial recovery projection, legacy recovery IDs must
    // not falsely supersede the held queued run.
    expect(
      findSupersededQueuedRuns([queued, promptTooLongCompact, unsupportedHistory, wakeRetry]),
    ).toEqual([]);

    // When a recovery continues a newer fresh run (ordinal 3 > queued ordinal 2), the older
    // queued run IS superseded.
    const fresh3 = makeRun(3, { status: "failed" });
    const recoveryOfFresh3 = makeRun(4, {
      status: "completed",
      userMessageId: MessageId.make(unsupportedHistoryRecoveryMessageId(fresh3.id)),
    });
    expect(
      findSupersededQueuedRuns([queued, fresh3, recoveryOfFresh3]).map((r) => r.ordinal),
    ).toEqual([2]);
  });

  it("preserves held queued runs when higher-ordinal runs have preservesHeldQueue", () => {
    const run1 = makeRun(1, { status: "failed" });
    const queued = makeRun(2, {
      status: "queued",
      queuePosition: 1,
      queueHeld: true,
      startedAt: null,
      completedAt: null,
    });
    const compactRun = makeRun(3, { status: "completed", preservesHeldQueue: true });
    const notificationRun = makeRun(4, { status: "completed", preservesHeldQueue: true });

    expect(findSupersededQueuedRuns([run1, queued, compactRun, notificationRun])).toEqual([]);
  });

  it("ignores rolled_back higher-ordinal runs", () => {
    const runs = [
      makeRun(1, { status: "completed" }),
      makeRun(2, {
        status: "queued",
        queuePosition: 1,
        queueHeld: true,
        startedAt: null,
        completedAt: null,
      }),
      makeRun(3, { status: "rolled_back" }),
    ];

    expect(findSupersededQueuedRuns(runs)).toEqual([]);
  });

  it("ignores never-started cancelled queued runs while still superseding on started-then-cancelled runs", () => {
    const failed = makeRun(1, { status: "failed" });
    const heldQueued = makeRun(2, {
      status: "queued",
      queuePosition: 1,
      queueHeld: true,
      startedAt: null,
      completedAt: null,
    });
    const cancelledNeverStarted = makeRun(3, {
      status: "cancelled",
      queuePosition: null,
      queueHeld: false,
      startedAt: null,
      completedAt: NOW,
    });
    expect(findSupersededQueuedRuns([failed, heldQueued, cancelledNeverStarted])).toEqual([]);

    const cancelledAfterStart = makeRun(4, {
      status: "cancelled",
      startedAt: NOW,
      completedAt: NOW,
    });
    expect(
      findSupersededQueuedRuns([
        failed,
        heldQueued,
        cancelledNeverStarted,
        cancelledAfterStart,
      ]).map((run) => run.ordinal),
    ).toEqual([2]);
  });

  it("preserves unheld queued runs when a higher-ordinal run executes first after queued-run.reorder", () => {
    const completed1 = makeRun(1, { status: "completed" });
    const unheldReordered2 = makeRun(2, {
      status: "queued",
      queuePosition: 2,
      queueHeld: false,
      startedAt: null,
      completedAt: null,
    });
    const runningReordered3 = makeRun(3, {
      status: "running",
      queuePosition: null,
      completedAt: null,
    });
    expect(findSupersededQueuedRuns([completed1, unheldReordered2, runningReordered3])).toEqual([]);

    const completedReordered3 = makeRun(3, { status: "completed" });
    expect(findSupersededQueuedRuns([completed1, unheldReordered2, completedReordered3])).toEqual(
      [],
    );
  });
});
