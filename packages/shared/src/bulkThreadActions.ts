/** One thread's result in a bulk sidebar action. "skipped" means it was already in that state. */
export type BulkThreadResult = "done" | "skipped" | { readonly error: string };

export interface BulkThreadSummary {
  readonly succeeded: readonly string[];
  readonly skipped: readonly string[];
  readonly failed: ReadonlyArray<{ readonly key: string; readonly error: string }>;
}

export type BulkThreadAction = "read" | "unread" | "settle" | "snooze" | "archive" | "stop";

/**
 * Runs one action per selected thread (web sidebar and phone Home), each on its own thread's server, and waits for every
 * result. A thrown error counts as that thread's failure; the others still run.
 */
export async function runBulkThreadAction(
  keys: readonly string[],
  run: (key: string) => Promise<BulkThreadResult>,
): Promise<BulkThreadSummary> {
  const results = await Promise.all(
    keys.map(async (key) => {
      try {
        return { key, result: await run(key) };
      } catch (error) {
        return {
          key,
          result: { error: error instanceof Error ? error.message : "An error occurred." },
        };
      }
    }),
  );
  const succeeded: string[] = [];
  const skipped: string[] = [];
  const failed: Array<{ key: string; error: string }> = [];
  for (const { key, result } of results) {
    if (result === "done") succeeded.push(key);
    else if (result === "skipped") skipped.push(key);
    else failed.push({ key, error: result.error });
  }
  return { succeeded, skipped, failed };
}

const threads = (count: number) => `${count} thread${count === 1 ? "" : "s"}`;
const DONE: Record<BulkThreadAction, (what: string) => string> = {
  read: (what) => `Marked ${what} read`,
  unread: (what) => `Marked ${what} unread`,
  settle: (what) => `Settled ${what}`,
  snooze: (what) => `Snoozed ${what}`,
  archive: (what) => `Archived ${what}`,
  stop: (what) => `Stopped ${what}`,
};
const FAILED: Record<BulkThreadAction, (what: string) => string> = {
  read: (what) => `Couldn't mark ${what} read`,
  unread: (what) => `Couldn't mark ${what} unread`,
  settle: (what) => `Couldn't settle ${what}`,
  snooze: (what) => `Couldn't snooze ${what}`,
  archive: (what) => `Couldn't archive ${what}`,
  stop: (what) => `Couldn't stop ${what}`,
};
const ALREADY: Record<BulkThreadAction, string> = {
  read: "read",
  unread: "unread",
  settle: "settled",
  snooze: "snoozed",
  archive: "archived",
  stop: "stopped",
};

/** The toast for a finished bulk action: only what actually changed is reported as done. */
export function describeBulkThreadOutcome(
  action: BulkThreadAction,
  summary: BulkThreadSummary,
): { readonly type: "success" | "error"; readonly title: string; readonly description?: string } {
  const done = summary.succeeded.length;
  const failed = summary.failed.length;
  const already = summary.skipped.length;
  const alreadyNote =
    already > 0
      ? `${threads(already)} ${already === 1 ? "was" : "were"} already ${ALREADY[action]}.`
      : undefined;
  if (failed === 0) {
    return {
      type: "success",
      title: done > 0 ? DONE[action](threads(done)) : "Nothing to change",
      ...(alreadyNote ? { description: alreadyNote } : {}),
    };
  }
  const first = summary.failed[0]!.error;
  return {
    type: "error",
    title:
      done > 0
        ? `${DONE[action](`${done} of ${done + failed}`)} threads`
        : FAILED[action](threads(failed)),
    description: [
      `${threads(failed)} failed and ${failed === 1 ? "stays" : "stay"} selected: ${first}`,
      alreadyNote,
    ]
      .filter(Boolean)
      .join(" "),
  };
}
