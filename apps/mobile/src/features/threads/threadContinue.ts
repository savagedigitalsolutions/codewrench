import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { OrchestrationV2Run, OrchestrationV2TurnItem } from "@t3tools/contracts";
import {
  resumableRun,
  threadFailureReason,
  worktreeWasNotCreated,
  WORKTREE_NOT_CREATED_TITLE,
} from "@t3tools/shared/orchestrationV2ThreadError";

/**
 * What the Continue card offers: the run to pick back up and why it stopped. `run` is null when
 * the thread's own worktree was never created, so there is a reason but nowhere to continue.
 */
export interface ContinueRunTarget {
  readonly run: OrchestrationV2Run | null;
  readonly reason: string;
}

/**
 * The run Continue would pick back up, the same choice the web makes (`resumableRun`), or null
 * when there is nothing to continue: the thread is archived, something waits on the person, a
 * usage limit has its own card, or the latest run did not stop or fail.
 */
export function continueRunTarget(
  runs: ReadonlyArray<OrchestrationV2Run>,
  thread: Pick<
    EnvironmentThreadShell,
    | "archivedAt"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "runtime"
    | "source"
    | "worktreePath"
  >,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): ContinueRunTarget | null {
  if (thread.archivedAt !== null) return null;
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) return null;
  if (thread.runtime?.lastErrorClass === "usage_limit") return null;
  const run = resumableRun(runs);
  if (run === null) return null;
  if (worktreeWasNotCreated({ thread, runs, turnItems })) {
    return {
      run: null,
      reason: `${WORKTREE_NOT_CREATED_TITLE}. Start a new thread to try again.`,
    };
  }
  const reason =
    thread.source.stoppedByRestart === true
      ? "Stopped by a restart"
      : run.status === "failed"
        ? threadFailureReason(thread.runtime?.lastErrorClass, thread.runtime?.lastError ?? "").title
        : "Stopped";
  return { run, reason };
}

/** The message Continue sends, the same words the web's Continue uses. */
export const CONTINUE_MESSAGE = "Continue where you left off.";
