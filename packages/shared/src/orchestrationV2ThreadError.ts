import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/** Only a failed root turn of the current run owns the thread's failure state. */
export function latestRootProviderFailure(
  run: OrchestrationV2Run | null,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): OrchestrationV2ProviderFailure | null {
  if (run?.status !== "failed") return null;
  let latest: Extract<OrchestrationV2TurnItem, { type: "error" }> | null = null;
  for (const item of turnItems) {
    if (
      item.type !== "error" ||
      item.status !== "failed" ||
      item.runId !== run.id ||
      item.nodeId !== run.rootNodeId
    )
      continue;
    if (
      latest === null ||
      DateTime.toEpochMillis(item.updatedAt) > DateTime.toEpochMillis(latest.updatedAt) ||
      (DateTime.toEpochMillis(item.updatedAt) === DateTime.toEpochMillis(latest.updatedAt) &&
        (item.ordinal > latest.ordinal || (item.ordinal === latest.ordinal && item.id > latest.id)))
    ) {
      latest = item;
    }
  }
  return latest?.failure ?? null;
}

/** A distinct session failure supersedes the turn's classification. */
export function threadErrorSummary(
  failure: OrchestrationV2ProviderFailure | null,
  sessionError: string | null,
) {
  const currentFailure =
    sessionError !== null && sessionError !== failure?.message ? null : failure;
  return {
    usageLimitResetAt:
      currentFailure?.class === "usage_limit" ? (currentFailure.resetAt ?? null) : null,
    lastError: sessionError ?? failure?.message ?? null,
    lastErrorClass:
      sessionError !== null && sessionError !== failure?.message ? null : (failure?.class ?? null),
  };
}

export function latestExecutedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | null {
  let latest: OrchestrationV2Run | null = null;
  for (const run of runs) {
    if (run.status === "queued") continue;
    if (run.status === "cancelled" && run.startedAt === null) continue;
    if (latest === null || run.ordinal > latest.ordinal) latest = run;
  }
  return latest;
}

/**
 * The latest run that actually started, when it stopped because the
 * subscription limit was reached. Queued messages after that run must stay
 * queued instead of being sent into the same limit.
 */
export function usageLimitBlockedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  sessionError: string | null,
  /** When given, a limit whose reported reset time has passed no longer blocks. */
  nowMs?: number,
): OrchestrationV2Run | null {
  const executed = latestExecutedRun(runs);
  if (executed?.status !== "failed") return null;
  const summary = threadErrorSummary(latestRootProviderFailure(executed, turnItems), sessionError);
  if (summary.lastErrorClass !== "usage_limit") return null;
  if (nowMs !== undefined && usageLimitResetPassed(summary.usageLimitResetAt, nowMs)) return null;
  return executed;
}

/** Whether a reported limit reset time is known and no later than `nowMs`. */
export function usageLimitResetPassed(resetAt: string | null, nowMs: number): boolean {
  if (resetAt === null) return false;
  const resetMs = Date.parse(resetAt);
  return Number.isFinite(resetMs) && resetMs <= nowMs;
}

/**
 * That limited run, when newer runs were queued or cancelled before starting.
 * Callers that treat the highest-ordinal run as the thread outcome would
 * otherwise hide the limit.
 */
export function usageLimitRunPresentedAsLatest(
  runs: ReadonlyArray<OrchestrationV2Run>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  sessionError: string | null,
): OrchestrationV2Run | null {
  const blocked = usageLimitBlockedRun(runs, turnItems, sessionError);
  return blocked !== null && runs.some((run) => run.ordinal > blocked.ordinal) ? blocked : null;
}

/**
 * The newest run that is not waiting in a held queue, or null when only held
 * runs exist. A held queue waits for the user, so its runs never stand for the
 * thread's outcome. The SQL thread shell selects the same run.
 */
export function latestUnheldRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | null {
  let latest: OrchestrationV2Run | null = null;
  for (const run of runs) {
    if (run.status === "queued" && run.queueHeld === true) continue;
    if (latest === null || run.ordinal > latest.ordinal) latest = run;
  }
  return latest;
}

/** Only persisted run metadata may identify a failure; the composer can already have changed. */
export function failedRunProviderLabel(
  run: Pick<OrchestrationV2Run, "providerInstanceId" | "modelSelection"> | null | undefined,
): string | null {
  return run ? `${run.providerInstanceId} · ${run.modelSelection.model}` : null;
}

export function usageLimitFailureTitle(providerLabel: string | null | undefined): string {
  return providerLabel ? `Usage limit reached — ${providerLabel}` : "Usage limit reached";
}

/** A run someone may pick back up: stopped, failed, or cancelled by a server restart. */
export function canContinueRun(
  run: Pick<OrchestrationV2Run, "status" | "stoppedByRestart">,
): boolean {
  return (
    run.status === "interrupted" ||
    run.status === "failed" ||
    (run.status === "cancelled" && run.stoppedByRestart === true)
  );
}

/**
 * The run "Continue" picks up: the latest run that actually started, when a person or a restart
 * stopped it or it failed for any reason. The server accepts the same set.
 */
export function resumableRun(runs: ReadonlyArray<OrchestrationV2Run>): OrchestrationV2Run | null {
  const run = latestExecutedRun(runs);
  return run !== null && canContinueRun(run) ? run : null;
}

/** Marks a first run that failed because the worktree it asked for could not be created. */
export const WORKTREE_NOT_CREATED_CODE = "worktree_not_created";

/**
 * Whether the thread asked for its own worktree and never got one. Nothing may start here by
 * itself, through Continue or from the queue: it would run in the project's main checkout, which
 * the person chose to keep out of it.
 */
export function worktreeWasNotCreated(projection: {
  readonly thread: { readonly worktreePath: string | null };
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): boolean {
  return (
    projection.thread.worktreePath === null &&
    latestRootProviderFailure(latestExecutedRun(projection.runs), projection.turnItems)?.code ===
      WORKTREE_NOT_CREATED_CODE
  );
}

export const WORKTREE_NOT_CREATED_TITLE = "The worktree was not created";

const SIGNED_OUT_PATTERN =
  /\b(?:not (?:logged|signed) in|log ?in again|sign ?in again|please (?:log|sign) ?in|unauthori[sz]ed|unauthenticated|401|invalid (?:api key|credentials|token)|(?:token|credentials?|session) (?:has )?expired|authentication (?:failed|required))\b/i;

/**
 * Why a run failed, in plain words, and whether signing the provider back in fixes it. The raw
 * error stays available beside this; the class comes from the provider adapter.
 */
export function threadFailureReason(
  errorClass: OrchestrationV2ProviderFailure["class"] | null | undefined,
  message: string,
): { readonly title: string; readonly signIn: boolean } {
  if (errorClass === "usage_limit") return { title: "Out of usage on this account", signIn: false };
  if (SIGNED_OUT_PATTERN.test(message))
    return { title: "The provider is signed out", signIn: true };
  switch (errorClass) {
    case "permission_error":
      return { title: "The provider refused this request", signIn: false };
    case "transport_error":
      return { title: "Could not reach the provider", signIn: false };
    case "provider_error":
      return { title: "The provider had a problem", signIn: false };
    case "validation_error":
      return { title: "The provider rejected the request", signIn: false };
    default:
      return { title: "The run stopped with an error", signIn: false };
  }
}
