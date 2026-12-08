import {
  describeBulkThreadOutcome,
  type BulkThreadSummary,
} from "@t3tools/shared/bulkThreadActions";

/**
 * The toast for a finished bulk Archive in the sidebar, where a skipped thread is one that is
 * still running. Null when a clean archive has nothing to add to the sidebar's own
 * "Archived N threads, Undo" notice.
 */
export function describeBulkArchiveOutcome(
  summary: BulkThreadSummary,
): ReturnType<typeof describeBulkThreadOutcome> | null {
  const running = summary.skipped.length;
  if (summary.failed.length === 0 && running === 0 && summary.succeeded.length > 0) return null;
  const outcome = describeBulkThreadOutcome("archive", { ...summary, skipped: [] });
  if (running === 0) return outcome;
  const note = `${running} thread${running === 1 ? "" : "s"} still running ${
    running === 1 ? "was" : "were"
  } skipped. Stop ${running === 1 ? "it" : "them"} first.`;
  return {
    ...outcome,
    description: outcome.description === undefined ? note : `${outcome.description} ${note}`,
  };
}
