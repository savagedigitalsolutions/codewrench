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
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as WakeGuard from "../scheduledTasks/WakeAttemptGuard.ts";
import { makeKeyedSerialExecutor } from "./KeyedSerialExecutor.ts";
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
 * System Auditor wakes are guarded by `WakeAttemptGuard` and may only start as
 * the scheduled fire itself. A restart continuation has no verifiable wake
 * attempt, so `ProviderTurnStartService` always refuses it and counts that
 * refusal as a failed slot (three in a row auto-disable the auditor).
 *
 * Delegates directly to `WakeGuard.requiresWakeProof` so goal-only auditor
 * bindings in SQLite are caught identically to turn start, and missing SQL or
 * lookup errors fail closed.
 */
export const isProvenWakeOnlyThread = (
  threadId: string,
  options?: {
    readonly sql?: SqlClient.SqlClient | undefined;
    readonly messageId?: string | undefined;
    readonly taskId?: string | undefined;
  },
) =>
  Effect.gen(function* () {
    const sql =
      options !== undefined && "sql" in options
        ? options.sql
        : Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
    return yield* WakeGuard.requiresWakeProof(
      sql,
      threadId,
      options?.messageId ?? "",
      options?.taskId,
    );
  });

/**
 * The run a restart continuation resumes, if any: an unfinished root run, or a
 * settled one whose own provider thread lost background work in the restart
 * (`cancelledWorkProviderThreadIds`, which recovery records on that thread).
 *
 * Callers evaluate and persist any restart gate/hold notice on this candidate
 * before excluding wake-only threads via `isProvenWakeOnlyThread`.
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

/** Default pacing delay between resumed runs on server startup to avoid post-OOM thundering herds. */
export const RESTART_CONTINUATION_STAGGER_MS = 1_500;

export type RestartContinuationDispatchOutcome =
  | "dispatched"
  | "already_dispatched"
  | "declined"
  | "stopped"
  | "gated";

export type ContinueRestartedRunOutcome = RestartContinuationDispatchOutcome | "queued_started";

export interface RestartResumeCandidates {
  readonly restartStopped: ReadonlyArray<ThreadId>;
  readonly queued: ReadonlyArray<ThreadId>;
  readonly behindContinuation?: ReadonlyArray<ThreadId>;
}

export interface RestartResumePacerShape {
  /**
   * Attempts to run one restart-resumed dispatch inside the current stagger
   * window. When another resumed start recently opened a window, returns
   * `{ status: "defer", delayMs }` immediately without sleeping so effect
   * worker slots stay free to run other effects.
   *
   * Only advances the stagger window when `didStart(value)` is true, so
   * already-dispatched or declined no-ops never consume a stagger slot.
   */
  readonly tryRunPaced: <A, E, R>(
    run: Effect.Effect<A, E, R>,
    didStart: (value: A) => boolean,
  ) => Effect.Effect<
    | { readonly status: "ran"; readonly value: A }
    | { readonly status: "defer"; readonly delayMs: number },
    E,
    R
  >;
  /**
   * Sleeps until the next stagger window opens, then runs one restart-resumed
   * dispatch. No-ops (`didStart(value) === false`) do not advance the window.
   */
  readonly runPaced: <A, E, R>(
    run: Effect.Effect<A, E, R>,
    didStart: (value: A) => boolean,
  ) => Effect.Effect<A, E, R>;
}

const noopRestartResumePacer: RestartResumePacerShape = {
  tryRunPaced: (run) => Effect.map(run, (value) => ({ status: "ran", value }) as const),
  runPaced: (run) => run,
};

/**
 * Shared startup pacing coordinator across both recovery-scheduled outbox
 * continuations (`provider-runtime.continue`) and `resumeAfterRestart` loops.
 *
 * Defaults to a no-op pacer so unit tests run immediately; the production layer
 * provides `restartResumePacerLayer()`.
 */
export class RestartResumePacer extends Context.Reference<RestartResumePacerShape>(
  "t3/orchestration-v2/RestartResumePacer",
  {
    defaultValue: () => noopRestartResumePacer,
  },
) {}

const makeRestartResumePacer = (staggerMs: number): Effect.Effect<RestartResumePacerShape> =>
  Effect.gen(function* () {
    const normalizedStaggerMs = Math.max(0, Math.floor(staggerMs));
    if (normalizedStaggerMs === 0) {
      return noopRestartResumePacer;
    }
    const lock = yield* Semaphore.make(1);
    const nextAllowedAtRef = yield* Ref.make<number | null>(null);

    const tryRunPaced: RestartResumePacerShape["tryRunPaced"] = (run, didStart) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          const nextAllowedAt = yield* Ref.get(nextAllowedAtRef);
          const remaining = nextAllowedAt === null ? 0 : nextAllowedAt - now;
          if (remaining > 0) {
            return { status: "defer", delayMs: remaining } as const;
          }
          const value = yield* run;
          if (didStart(value)) {
            const completedAt = DateTime.toEpochMillis(yield* DateTime.now);
            yield* Ref.set(nextAllowedAtRef, completedAt + normalizedStaggerMs);
          }
          return { status: "ran", value } as const;
        }),
      );

    const runPaced: RestartResumePacerShape["runPaced"] = (run, didStart) =>
      Effect.gen(function* () {
        while (true) {
          const outcome = yield* tryRunPaced(run, didStart);
          if (outcome.status === "ran") return outcome.value;
          yield* Effect.sleep(Duration.millis(outcome.delayMs));
        }
      });

    return { tryRunPaced, runPaced } satisfies RestartResumePacerShape;
  });

export const restartResumePacerLayer = (staggerMs = RESTART_CONTINUATION_STAGGER_MS) =>
  Layer.effect(RestartResumePacer, makeRestartResumePacer(staggerMs));

export const continueRestartedRun = Effect.fn("RestartContinuation.continueRestartedRun")(
  function* (input: { readonly threadId: ThreadId; readonly sourceRunId: RunId }) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const outcome = yield* dispatchRestartContinuation(input);
    // A declined continuation must not strand messages queued behind it. A
    // gated or person-stopped one waits on the person, and so does its queue.
    if (outcome === "declined") {
      const startedQueued = yield* threads.startQueuedRuns(input.threadId);
      return startedQueued ? ("queued_started" as const) : ("declined" as const);
    }
    return outcome;
  },
);

// A Director retry can become due while startup is still delivering this thread's
// continuation. Serialize their final projection reads through submission, outside
// the non-reentrant orchestration command lock.
export const restartDispatches = Effect.runSync(makeKeyedSerialExecutor<ThreadId>());

const dispatchRestartContinuation = (input: {
  readonly threadId: ThreadId;
  readonly sourceRunId: RunId;
}) => restartDispatches.withLock(input.threadId, dispatchIfCurrent(input));

const dispatchIfCurrent = Effect.fn("RestartContinuation.dispatchRestartContinuation")(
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
      return "already_dispatched" as const;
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
    if (
      yield* isProvenWakeOnlyThread(input.threadId, {
        messageId: source.userMessageId ?? undefined,
      })
    )
      return "declined" as const;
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
export const resumeAfterRestart = Effect.fn("RestartContinuation.resumeAfterRestart")(function* (
  candidates: RestartResumeCandidates,
  options?: { readonly staggerMs?: number },
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const pacer =
    options?.staggerMs !== undefined
      ? yield* makeRestartResumePacer(options.staggerMs)
      : yield* RestartResumePacer;
  let continued = 0;
  let started = 0;
  const continuedThreads = new Set<ThreadId>();
  for (const threadId of candidates.restartStopped) {
    const outcome = yield* pacer.runPaced(
      Effect.gen(function* () {
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
        const source = latestStartedRun(runs);
        if (source === undefined) return "declined" as const;
        return yield* dispatchRestartContinuation({ threadId, sourceRunId: source.id });
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("orchestration-v2.restart-resume.continue-failed", {
                threadId,
                cause,
              }).pipe(Effect.as("declined" as const)),
        ),
      ),
      (result) => result === "dispatched",
    );
    if (outcome === "dispatched") {
      continued += 1;
      continuedThreads.add(threadId);
    } else if (outcome === "already_dispatched") {
      continuedThreads.add(threadId);
    }
  }
  for (const threadId of candidates.queued) {
    if (continuedThreads.has(threadId)) continue;
    const ok = yield* pacer.runPaced(
      threads.startQueuedRuns(threadId).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("orchestration-v2.restart-resume.queue-failed", {
                threadId,
                cause,
              }).pipe(Effect.as(false)),
        ),
      ),
      (startedQueued) => startedQueued,
    );
    if (ok) {
      started += 1;
    }
  }
  // Continuations recovery scheduled run from the effect outbox, not from
  // here; their queues start when they settle.
  return {
    continued,
    started,
    queuedBehindContinuation: candidates.behindContinuation?.length ?? 0,
  } as const;
});

function latestStartedRun(runs: ReadonlyArray<OrchestrationV2Run>): OrchestrationV2Run | undefined {
  return runs.reduce<OrchestrationV2Run | undefined>(
    (latest, run) =>
      run.status === "queued" || (latest !== undefined && run.ordinal <= latest.ordinal)
        ? latest
        : run,
    undefined,
  );
}
