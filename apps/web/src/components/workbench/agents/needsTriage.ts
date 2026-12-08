import type { AgentTaskItem } from "@t3tools/contracts";

export type StopCause = "usage-limit" | "capacity" | "account" | "other";

const STOP_CAUSE_LABEL: Record<StopCause, string> = {
  "usage-limit": "hit a usage limit",
  capacity: "found the model at capacity",
  account: "had an account problem",
  other: "stopped for another reason",
};

const CAUSES: ReadonlyArray<{ cause: StopCause; test: RegExp; plain: string }> = [
  {
    cause: "usage-limit",
    test: /usage limit|rate limit|429|too many requests/i,
    plain: "This run stopped because the plan hit its usage limit. Retry once the limit resets.",
  },
  {
    cause: "capacity",
    test: /at capacity|overloaded/i,
    plain: "This run stopped because the model was at capacity. Retry when it has room.",
  },
  {
    cause: "account",
    test: /api key|api error: 40[013]|unauthori[sz]ed|workspace/i,
    plain:
      "This run stopped on an account or key problem. Retrying will not help until that is fixed.",
  },
];

export const stopCause = (detail: string | null): StopCause =>
  CAUSES.find(({ test }) => detail !== null && test.test(detail))?.cause ?? "other";

/** A provider's error in words; anything not recognised is left as it came. */
export const plainTaskProblem = (detail: string): string =>
  CAUSES.find(({ test }) => test.test(detail))?.plain ?? detail;

export { triageNeeds, type NeedsTriage } from "@t3tools/shared/calmInbox";

/** "16 hit a usage limit, 2 found the model at capacity", largest first. */
export function stopSummary(items: ReadonlyArray<AgentTaskItem>): string {
  const counts = new Map<StopCause, number>();
  for (const item of items) {
    const cause = stopCause(item.detail);
    counts.set(cause, (counts.get(cause) ?? 0) + 1);
  }
  return [...counts]
    .toSorted(([, a], [, b]) => b - a)
    .map(([cause, count]) => `${count} ${STOP_CAUSE_LABEL[cause]}`)
    .join(", ");
}
