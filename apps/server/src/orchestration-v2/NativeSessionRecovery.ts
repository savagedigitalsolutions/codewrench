import {
  isUnsupportedHistoryRecoveryMessageId,
  parsePromptTooLongRecoveryMessageId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";

/** The failure code of a resume whose native session has no transcript left. */
export const NATIVE_SESSION_MISSING_CODE = "native_session_missing";

/** Bounds in-run recovery: the first attempt, then an earlier session, then a fresh one. */
export const MAX_NATIVE_SESSION_ATTEMPTS = 3;

/** The turn item recording that a run found this native session gone. */
export const nativeSessionLostSignal = (nativeId: string) => `native-session-lost:${nativeId}`;

export const SESSION_RESTORED_NOTICE =
  "The provider's saved session was gone or could not continue, so the agent continued from the thread history.";

export const MID_TURN_SESSION_RESTORED_NOTICE =
  "The provider's saved session could not continue mid-turn, so the agent continued in a fresh session from the thread history.";

export const MID_TURN_RECOVERY_CONTEXT_NOTE =
  "Note: The provider's saved session reset mid-turn after an earlier attempt of this turn had already run tools or produced partial output. Check existing workspace and external state before repeating actions that may already have taken effect, then finish the request.";

/**
 * Earlier native sessions of this provider thread that resuming would lose nothing by, newest
 * first. Each newer session must never have reached the model, so the run still has everything it
 * did. A session left on purpose (too long to shorten, rejected history) would only fail again, and
 * one with history delivery still uncertain cannot be trusted, so the walk stops at both.
 */
export function earlierNativeSessionCandidates(input: {
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "attempts" | "providerTurns" | "contextHandoffs"
  >;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly run: OrchestrationV2Run;
  readonly lostNativeIds: ReadonlySet<string>;
}): ReadonlyArray<{ readonly nativeId: string; readonly lastRunOrdinal: number }> {
  const { projection, providerThread, run } = input;
  const runs = new Map(projection.runs.map((candidate) => [candidate.id, candidate]));
  const sessions = new Map<string, { lastRunOrdinal: number; ranModel: boolean; left: boolean }>();
  for (const attempt of projection.attempts) {
    const source = runs.get(attempt.runId);
    if (
      attempt.nativeThreadId === undefined ||
      attempt.providerThreadId !== providerThread.id ||
      source === undefined ||
      source.ordinal > run.ordinal
    )
      continue;
    const session = sessions.get(attempt.nativeThreadId) ?? {
      lastRunOrdinal: 0,
      ranModel: false,
      left: false,
    };
    session.lastRunOrdinal = Math.max(session.lastRunOrdinal, source.ordinal);
    session.ranModel ||= projection.providerTurns.some(
      (turn) => turn.runAttemptId === attempt.id && turn.tokenUsage != null,
    );
    session.left ||=
      isUnsupportedHistoryRecoveryMessageId(source.userMessageId) ||
      parsePromptTooLongRecoveryMessageId(source.userMessageId)?.step === "fresh";
    sessions.set(attempt.nativeThreadId, session);
  }
  const candidates: Array<{ nativeId: string; lastRunOrdinal: number }> = [];
  const newestFirst = [...sessions].toSorted(
    ([, left], [, right]) => right.lastRunOrdinal - left.lastRunOrdinal,
  );
  for (const [nativeId, session] of newestFirst) {
    const uncertain = projection.contextHandoffs.some(
      (handoff) =>
        handoff.delivery?.nativeThreadId === nativeId && handoff.delivery.status === "pending",
    );
    if (uncertain) break;
    if (
      nativeId !== providerThread.nativeThreadRef?.nativeId &&
      !input.lostNativeIds.has(nativeId)
    ) {
      candidates.push({ nativeId, lastRunOrdinal: session.lastRunOrdinal });
    }
    if (session.ranModel || session.left) break;
  }
  return candidates;
}
