import { isUnstartedScheduleStop } from "../scheduledTasks/unstartedScheduleRun.ts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  MessageId,
  RESTART_CONTINUATION_MESSAGE_ID_PREFIX,
  type OrchestrationV2Run,
  type ProviderThreadId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ProjectionRuntimeRecoveryState } from "./ProjectionStore.ts";
import {
  RESTART_CONTINUATION_NOTE,
  restartGateReason,
  restartHeld,
  restartStopKind,
} from "./RestartStop.ts";

import * as ServerSettings from "../serverSettings.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import {
  isRestartNoteSource,
  restartCancelledBackgroundWorkNote,
} from "./RestartBackgroundNote.ts";

/**
 * The run a restart continuation resumes, if any: an unfinished root run, or a
 * settled one whose own provider thread lost background work in the restart
 * (`cancelledWorkProviderThreadIds`, which recovery records on that thread).
 */
export function restartContinuationRun(
  projection: Pick<
    ProjectionRuntimeRecoveryState,
    "thread" | "runs" | "providerThreads" | "providerSessions" | "providerTurns"
  >,
  cancelledWorkProviderThreadIds: ReadonlySet<ProviderThreadId> = new Set(),
): OrchestrationV2Run | undefined {
  if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) return;
  // Queued messages wait behind the interrupted run and have not started
  // provider work, so they never hide it. They start after the continuation.
  const run = projection.runs.reduce<OrchestrationV2Run | undefined>(
    (latest, candidate) =>
      candidate.status === "queued" || (latest && candidate.ordinal <= latest.ordinal)
        ? latest
        : candidate,
    undefined,
  );
  if (!run) return;
  const preparedContinuation =
    run.status === "starting" && run.restartContinuationOfRunId !== undefined;
  // Background work outlived this settled turn; the provider has no live turn.
  const settledWithCancelledWork =
    (run.status === "completed" || run.status === "waiting") &&
    run.providerThreadId !== null &&
    cancelledWorkProviderThreadIds.has(run.providerThreadId);
  if (run.status !== "running" && !preparedContinuation && !settledWithCancelledWork) return;
  const liveTurnRequired = !preparedContinuation && !settledWithCancelledWork;
  if (projection.thread.providerInstanceId !== run.providerInstanceId) return;
  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === run.providerThreadId,
  );
  if (
    !providerThread ||
    providerThread.appThreadId !== projection.thread.id ||
    providerThread.ownerNodeId !== null ||
    providerThread.providerInstanceId !== run.providerInstanceId ||
    providerThread.nativeThreadRef?.nativeId == null ||
    providerThread.nativeThreadRef.strength !== "strong" ||
    providerThread.nativeThreadRef.driver !== providerThread.driver ||
    (liveTurnRequired && providerThread.status !== "active") ||
    providerThread.status === "closed" ||
    providerThread.status === "archived"
  )
    return;
  const session = projection.providerSessions.find(
    (candidate) => candidate.id === providerThread.providerSessionId,
  );
  // A settled thread's session may already be stopped and out of the recovery
  // read; the continuation reopens it from the provider thread's native ref.
  // Most adapters keep a live session "ready" through its turns, so only a
  // stopped or failed session rules out a live turn.
  if (
    session === undefined
      ? !settledWithCancelledWork
      : session.providerInstanceId !== run.providerInstanceId ||
        session.driver !== providerThread.driver ||
        (liveTurnRequired && (session.status === "stopped" || session.status === "error"))
  )
    return;
  if (
    liveTurnRequired &&
    !projection.providerTurns.some(
      (turn) =>
        turn.providerThreadId === providerThread.id &&
        turn.runAttemptId === run.activeAttemptId &&
        turn.status === "running",
    )
  )
    return;
  return run;
}

/**
 * How long a release owner's restart stop stays resumable. A stop whose restart
 * never came is not picked up by some later, unrelated restart.
 */
const RESTART_STOP_RESUME_WINDOW_MS = 3 * 60 * 60 * 1000;

export const continueRestartedRun = Effect.fn("RestartContinuation.continueRestartedRun")(
  function* (input: { readonly threadId: ThreadId; readonly sourceRunId: RunId }) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const outcome = yield* dispatchRestartContinuation(input);
    // A declined continuation must not strand messages queued behind it. A
    // gated or person-stopped one waits on the person, and so does its queue.
    if (outcome === "declined") yield* threads.startQueuedRuns(input.threadId);
  },
);

const dispatchRestartContinuation = Effect.fn("RestartContinuation.dispatchRestartContinuation")(
  function* (input: { readonly threadId: ThreadId; readonly sourceRunId: RunId }) {
    const settings = yield* ServerSettings.ServerSettingsService;
    const enabled = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!enabled) return "declined" as const;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const messageId = MessageId.make(
      `${RESTART_CONTINUATION_MESSAGE_ID_PREFIX}${input.sourceRunId}`,
    );
    const projection = yield* threads.getThreadRecords(
      input.threadId,
      ["messages", "runs", "providerTurns", "turnItems", "nodes", "runtimeRequests"],
      {
        messageIds: [messageId],
        nodeRunIds: [input.sourceRunId],
        turnItemRunIds: [input.sourceRunId],
        turnItemTypes: ["run_interrupt_request", "system_notice"],
      },
    );
    if (
      !resolveProjectSettings(enabled, projection.thread.projectId).settings
        .continueThreadsAfterServerUpdate
    )
      return "declined" as const;
    if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null)
      return "declined" as const;

    if (projection.messages.some((message) => message.id === messageId))
      return "dispatched" as const;
    const source = projection.runs.find((run) => run.id === input.sourceRunId);
    if (!source) return "declined" as const;
    // A person's stop is final. A release owner's stop for this restart is not.
    const stop = restartStopKind(source.id, projection.turnItems);
    // A person's stop is final, and so is what it left queued.
    if (stop === "person") return "stopped" as const;
    if (
      restartHeld(source.id, projection.turnItems) ||
      restartGateReason(source.id, projection) !== null
    )
      return "gated" as const;
    const now = yield* DateTime.now;
    const stoppedForRestart =
      source.status === "interrupted" &&
      stop === "server_restart" &&
      source.completedAt !== null &&
      DateTime.toEpochMillis(now) - DateTime.toEpochMillis(source.completedAt) <=
        RESTART_STOP_RESUME_WINDOW_MS;
    // A settled source prompts with the note of the background work it lost.
    const noteSource = isRestartNoteSource(source, projection.providerTurns);
    if (source.status !== "cancelled" && !stoppedForRestart && !noteSource)
      return "declined" as const;
    // A user submission after reconciliation takes precedence over an automatic
    // prompt. Messages queued behind the interrupted run run after this one.
    if (projection.runs.some((run) => run.status !== "queued" && run.ordinal > source.ordinal))
      return "declined" as const;
    if (projection.thread.providerInstanceId !== source.providerInstanceId)
      return "declined" as const;
    // The schedule owns a bounded retry for a stopped turn with no provider activity.
    // Sending a restart continuation as well would execute the same slot twice.
    if (!noteSource && source.userMessageId?.startsWith("scheduled-task-message:")) {
      const records = yield* threads.getThreadRecords(input.threadId, ["messages", "turnItems"], {
        messageRunIds: [source.id],
        turnItemRunIds: [source.id],
      });
      if (
        !records.messages.some((m) => m.role === "assistant") &&
        isUnstartedScheduleStop(
          source.status,
          records.turnItems.map((item) => ({
            type: item.type,
            id: item.id,
            forServerRestart:
              item.type === "run_interrupt_request" && item.forServerRestart === true,
          })),
        )
      )
        return "declined" as const;
    }
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`command:restart-continuation:${input.sourceRunId}`),
      threadId: input.threadId,
      messageId,
      text: noteSource
        ? restartCancelledBackgroundWorkNote(source.restartCancelledBackgroundWork ?? [])
        : RESTART_CONTINUATION_NOTE,
      attachments: [],
      modelSelection: source.modelSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
      restartContinuationOfRunId: input.sourceRunId,
    });
    return "dispatched" as const;
  },
);

/**
 * Startup, after the effect worker runs: continue runs a release owner stopped
 * for this restart, then start messages left queued. Threads whose cut run has
 * a pending continuation are left out of `queued`; their queue follows that run.
 */
export const resumeAfterRestart = Effect.fn("RestartContinuation.resumeAfterRestart")(
  function* (candidates: {
    readonly restartStopped: ReadonlyArray<ThreadId>;
    readonly queued: ReadonlyArray<ThreadId>;
    readonly behindContinuation?: ReadonlyArray<ThreadId>;
  }) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    let continued = 0;
    let started = 0;
    const continuedThreads = new Set<ThreadId>();
    for (const threadId of candidates.restartStopped) {
      const ok = yield* Effect.gen(function* () {
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
        const source = latestStartedRun(runs);
        if (source === undefined) return false;
        return (
          (yield* dispatchRestartContinuation({ threadId, sourceRunId: source.id })) ===
          "dispatched"
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.restart-resume.continue-failed", {
            threadId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      if (ok) {
        continued += 1;
        continuedThreads.add(threadId);
      }
    }
    for (const threadId of candidates.queued) {
      if (continuedThreads.has(threadId)) continue;
      const ok = yield* threads.startQueuedRuns(threadId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.restart-resume.queue-failed", {
            threadId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      if (ok) started += 1;
    }
    // Continuations recovery scheduled run from the effect outbox, not from
    // here; their queues start when they settle.
    return {
      continued,
      started,
      queuedBehindContinuation: candidates.behindContinuation?.length ?? 0,
    } as const;
  },
);

function latestStartedRun(runs: ReadonlyArray<OrchestrationV2Run>): OrchestrationV2Run | undefined {
  return runs.reduce<OrchestrationV2Run | undefined>(
    (latest, run) =>
      run.status === "queued" || (latest !== undefined && run.ordinal <= latest.ordinal)
        ? latest
        : run,
    undefined,
  );
}
