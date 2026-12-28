import {
  parsePromptTooLongRecoveryMessageId,
  parseUnsupportedHistoryRecoveryMessageId,
  parseWakeRetryMessageId,
  RunId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";

const LEGACY_CONTINUATION_PREFIXES = [
  "limit-resume:",
  "limit-move:",
  "message:prompt-too-long-recovery:",
  "message:unsupported-history-recovery:",
  "message:wake-retry:",
] as const;

function isLegacyContinuationMessageId(messageId: string): boolean {
  return LEGACY_CONTINUATION_PREFIXES.some((prefix) => messageId.startsWith(prefix));
}

function parseStructuredRecoverySourceId(messageId: string): RunId | null {
  const promptTooLong = parsePromptTooLongRecoveryMessageId(messageId);
  if (promptTooLong !== null) {
    return RunId.make(promptTooLong.rootRunId);
  }
  const unsupportedHistory = parseUnsupportedHistoryRecoveryMessageId(messageId);
  if (unsupportedHistory !== null) {
    return RunId.make(unsupportedHistory);
  }
  const wakeRetry = parseWakeRetryMessageId(messageId);
  if (wakeRetry !== null) {
    return RunId.make(wakeRetry);
  }
  return null;
}

function directContinuationSourceId(
  run: OrchestrationV2Run,
  runById: ReadonlyMap<RunId, OrchestrationV2Run>,
): RunId | null {
  if (run.restartContinuationOfRunId !== undefined) {
    return run.restartContinuationOfRunId;
  }
  if (run.continuationOfRunId !== undefined) {
    return run.continuationOfRunId;
  }
  const recoverySourceId = parseStructuredRecoverySourceId(run.userMessageId);
  if (recoverySourceId !== null) {
    return recoverySourceId;
  }
  if (!isLegacyContinuationMessageId(run.userMessageId)) {
    return null;
  }
  // Legacy usage-limit recovery runs encode `<prefix><threadId>:<sourceRunId>[:<requestId>]`.
  for (const candidate of runById.values()) {
    if (candidate.id === run.id || candidate.ordinal >= run.ordinal) continue;
    if (
      run.userMessageId.endsWith(`:${candidate.id}`) ||
      run.userMessageId.includes(`:${candidate.id}:`)
    ) {
      return candidate.id;
    }
  }
  return null;
}

/**
 * Returns the ordinal of the root run being continued if `run` is a restart,
 * usage-limit, or manual continuation; otherwise returns `null` (indicating a
 * fresh run that supersedes any lower-ordinal held queued runs on the thread).
 *
 * When a continuation's ancestor chain is incomplete in the loaded projection
 * (for example, after multiple server restarts where intermediate cancelled
 * continuations were not loaded), returns `0` conservatively so a continuation
 * chain can never falsely supersede a held queued run.
 */
export function resolveContinuationOriginOrdinal(
  run: OrchestrationV2Run,
  runById: ReadonlyMap<RunId, OrchestrationV2Run>,
): number | null {
  const directSourceId = directContinuationSourceId(run, runById);
  if (directSourceId === null) {
    return isLegacyContinuationMessageId(run.userMessageId) ? 0 : null;
  }

  const visited = new Set<RunId>([run.id]);
  let currentSourceId: RunId | null = directSourceId;

  for (let depth = 0; depth < 32 && currentSourceId !== null; depth += 1) {
    if (visited.has(currentSourceId)) {
      return 0;
    }
    visited.add(currentSourceId);
    const sourceRun = runById.get(currentSourceId);
    if (sourceRun === undefined) {
      return 0;
    }
    const nextSourceId = directContinuationSourceId(sourceRun, runById);
    if (nextSourceId === null) {
      return isLegacyContinuationMessageId(sourceRun.userMessageId) ? 0 : sourceRun.ordinal;
    }
    currentSourceId = nextSourceId;
  }

  return 0;
}

/**
 * Finds held queued runs (`status === "queued" && queueHeld === true`) on a
 * thread that have already been superseded by a higher-ordinal executed,
 * non-queued, non-rolled-back run on the same thread.
 *
 * Unheld queued runs are intentionally excluded to match live dispatch
 * (`Orchestrator.ts`): they drain normally via `resumeAfterRestart` and may
 * legitimately carry a lower ordinal than an already-started run after
 * `queued-run.reorder`. Never-started cancelled runs (`status === "cancelled"
 * && startedAt === null`, written by `queued-run.cancel` and
 * `queued-message.promote-to-steer`) are also excluded from superseding
 * candidates.
 *
 * Continuations (restart, usage-limit resume/move, or manual Continue) of a run
 * older than the queued run do NOT supersede the queued run, preserving held
 * queues waiting for the resumed run to settle. A continuation of a run newer
 * than the queued run (or any fresh higher-ordinal run) DOES supersede it.
 */
export function findSupersededQueuedRuns(
  runs: ReadonlyArray<OrchestrationV2Run>,
): ReadonlyArray<OrchestrationV2Run> {
  const queuedRuns = runs.filter((run) => run.status === "queued" && run.queueHeld === true);
  if (queuedRuns.length === 0) return [];

  const runById = new Map<RunId, OrchestrationV2Run>(runs.map((run) => [run.id, run]));
  const supersedingCandidates = runs
    .filter(
      (run) =>
        run.status !== "queued" &&
        run.status !== "rolled_back" &&
        !(run.status === "cancelled" && run.startedAt === null) &&
        run.preservesHeldQueue !== true,
    )
    .map((run) => ({
      ordinal: run.ordinal,
      continuationOriginOrdinal: resolveContinuationOriginOrdinal(run, runById),
    }));

  if (supersedingCandidates.length === 0) return [];

  return queuedRuns
    .filter((queuedRun) =>
      supersedingCandidates.some(
        (later) =>
          later.ordinal > queuedRun.ordinal &&
          (later.continuationOriginOrdinal === null ||
            later.continuationOriginOrdinal > queuedRun.ordinal),
      ),
    )
    .toSorted((left, right) => left.ordinal - right.ordinal);
}
