import { resolveQuietMinutes, type RunWait } from "../work-log/runWait.ts";
import {
  resolveThreadWorkingStartedAt,
  type EnvironmentThreadShell,
  type ThreadRunSummary,
  type ThreadRuntimeSummary,
} from "./models.ts";

// What a thread is doing, as every client shows it. Approval and input wait on the user; working
// is in motion, including a message queued behind the current turn; waiting is a stopped turn
// whose background or delegated work is still running, so it is not the user's turn yet; ready
// is the resting state.
export type ThreadStatus =
  | "approval"
  | "input"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";

type ThreadStatusInput = Pick<
  EnvironmentThreadShell,
  "hasPendingApprovals" | "hasPendingUserInput" | "runtime"
> & {
  pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  hasQueuedMessages?: boolean | undefined;
};

export function resolveThreadStatus(thread: ThreadStatusInput): ThreadStatus {
  if (thread.hasPendingApprovals) {
    return "approval";
  }
  if (thread.hasPendingUserInput) {
    return "input";
  }
  if (
    thread.hasQueuedMessages ||
    (thread.runtime !== null &&
      ["preparing", "queued", "starting", "running", "waiting"].includes(thread.runtime.status))
  ) {
    return "working";
  }
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  // Idle only means the foreground turn stopped. The explicit roster is the
  // evidence that delegated or background work is still in progress.
  if ((thread.pendingBackgroundTasks?.length ?? 0) > 0) return "waiting";
  return "ready";
}

export function isLatestRunSettled(
  latestRun: Pick<ThreadRunSummary, "runId" | "startedAt" | "completedAt" | "status"> | null,
  runtime: Pick<ThreadRuntimeSummary, "status" | "activeRunId"> | null,
): boolean {
  if (latestRun === null) return false;
  if (
    latestRun.status === "preparing" ||
    latestRun.status === "queued" ||
    latestRun.status === "starting" ||
    latestRun.status === "running" ||
    latestRun.status === "waiting"
  )
    return false;
  return runtime?.activeRunId !== latestRun.runId;
}

/** A settled plan-mode run that left a plan for the user to review. */
export function hasPlanReadyPrompt(
  thread: Pick<
    EnvironmentThreadShell,
    | "hasPendingUserInput"
    | "interactionMode"
    | "latestRun"
    | "runtime"
    | "hasActionableProposedPlan"
  >,
): boolean {
  return (
    !thread.hasPendingUserInput &&
    thread.interactionMode === "plan" &&
    isLatestRunSettled(thread.latestRun, thread.runtime) &&
    thread.hasActionableProposedPlan
  );
}

const validTimestampMs = (value: string | null | undefined) => {
  if (value == null) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
};

/**
 * Whole minutes a working thread has produced nothing, once past ten minutes; null for any other
 * status. A flag on the working status rather than a status of its own, so the exhaustive status
 * switches elsewhere keep meaning what they mean. The shell carries no work item, so `wait` is
 * optional: callers that know a sleep is running pass it and an unelapsed sleep is not quiet.
 * Thread `updatedAt` moves on every orchestration event, so it is the last-output signal.
 */
export function resolveThreadQuietMinutes(
  thread: Pick<
    EnvironmentThreadShell,
    "hasPendingApprovals" | "hasPendingUserInput" | "latestRun" | "runtime" | "updatedAt"
  > & { latestUserMessageAt?: string | null | undefined },
  nowMs: number,
  wait?: RunWait | null,
): number | null {
  if (resolveThreadStatus(thread) !== "working") return null;
  if (thread.runtime?.status !== "running") return null;
  const lastActivityAt = [
    thread.updatedAt,
    thread.runtime.updatedAt,
    thread.latestUserMessageAt,
  ].reduce<string | null>(
    (latest, value) =>
      validTimestampMs(value) > validTimestampMs(latest) ? (value ?? null) : latest,
    null,
  );
  return resolveQuietMinutes({
    runStartedAt: resolveThreadWorkingStartedAt(thread),
    lastActivityAt,
    nowMs,
    wait,
  });
}
