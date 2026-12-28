import type { KernelInitiative, KernelItem } from "./DirectorDecide.ts";
import { isClaudeOnlyLane } from "./ClaudeOnlyLanes.ts";
import { isUrgentWork } from "./DirectorUrgency.ts";

export const weights = { revenue: 30, engineering: 25, operations: 20, quality: 15, growth: 10 };
type Category = keyof typeof weights;
export type DispatchCounts = Record<Category, number>;

const earnsRevenue = (agentId: string | null | undefined): boolean =>
  agentId != null && (agentId.includes("sales") || agentId.includes("marketing"));

/** One job as the work mix sees it. */
export interface WorkMixJob {
  readonly lane: string | null;
  readonly kind: string | null | undefined;
  /** The department whose goal the job's outcome belongs to. */
  readonly outcomeOwner?: string | null | undefined;
  /** It depends on another item: with the kind `review`, an independent check of that work. */
  readonly checksWork?: boolean | undefined;
}

/**
 * Sales and marketing work is revenue whatever its kind, by its department or its outcome's.
 * Only an independent check of other work stays quality. `allocation` in claude-config's
 * `org/director5/control.py` is the report's copy; both are tested against the same
 * `BackgroundAllocation.cases.json`.
 */
export function workCategory({ lane, kind, outcomeOwner, checksWork }: WorkMixJob): Category {
  if (kind === "review" && checksWork) return "quality";
  if (earnsRevenue(lane) || earnsRevenue(outcomeOwner)) return "revenue";
  if (kind === "review") return "quality";
  if (kind === "research") return "growth";
  if (kind === "build" || lane?.includes("engineering")) return "engineering";
  if (kind === "copy") return "revenue";
  return "operations";
}

export function dispatchCounts(
  rows: readonly {
    lane_agent_id: string | null;
    job_kind: string | null;
    goal_id: string | null;
    checks_work: number;
    launches: number;
  }[],
  goalOwners: ReadonlyMap<string, string>,
): DispatchCounts {
  const counts = { revenue: 0, engineering: 0, operations: 0, quality: 0, growth: 0 };
  for (const row of rows) {
    if (isClaudeOnlyLane(row.lane_agent_id)) continue;
    const category = workCategory({
      lane: row.lane_agent_id,
      kind: row.job_kind,
      outcomeOwner: row.goal_id === null ? null : goalOwners.get(row.goal_id),
      checksWork: row.checks_work === 1,
    });
    counts[category] += row.launches;
  }
  return counts;
}

// Only reorder the positions of fresh discretionary items in the same
// priority and lane-load round. All holds and admission checks still apply.
export function balanceBackground(
  ordered: KernelItem[],
  rank: ReadonlyMap<KernelItem["id"], number>,
  recent: DispatchCounts,
  now: number,
  initiatives: ReadonlyMap<string, Pick<KernelInitiative, "ownerAgentId">> = new Map(),
): void {
  const groups = new Map<string, number[]>();
  for (const [i, item] of ordered.entries()) {
    if (
      !rank.has(item.id) ||
      isClaudeOnlyLane(item.laneAgentId) ||
      item.origin !== "director" ||
      item.attempts !== 0 ||
      item.ownerApprovedAt ||
      item.hardStopApprovedAt ||
      item.ownerAnswer ||
      item.holdReason ||
      item.nextAttemptAt ||
      isUrgentWork(item) ||
      item.priority === "high" ||
      now - Date.parse(item.createdAt) >= 24 * 60 * 60_000
    )
      continue;
    const key = item.priority + "-" + rank.get(item.id);
    const group = groups.get(key);
    if (group) group.push(i);
    else groups.set(key, [i]);
  }
  const counts = { ...recent };
  for (const slots of groups.values()) {
    const queues = new Map<Category, KernelItem[]>();
    for (const slot of slots) {
      const item = ordered[slot]!;
      const kind = workCategory({
        lane: item.laneAgentId,
        kind: item.jobKind,
        outcomeOwner: item.initiativeId && initiatives.get(item.initiativeId)?.ownerAgentId,
        checksWork: item.dependsOn.length > 0,
      });
      const queue = queues.get(kind);
      if (queue) queue.push(item);
      else queues.set(kind, [item]);
    }
    for (const slot of slots) {
      // Redistribute absent categories' weight over the ones that can run.
      const active = [...queues.keys()];
      const total = active.reduce((n, k) => n + counts[k], 1);
      const weight = active.reduce((n, k) => n + weights[k], 0);
      const debt = (k: Category) => total * weights[k] - counts[k] * weight;
      const selected = active.reduce((best, k) => (debt(k) > debt(best) ? k : best));
      const queue = queues.get(selected)!;
      ordered[slot] = queue.shift()!;
      counts[selected]++;
      if (queue.length === 0) queues.delete(selected);
    }
  }
}

/** What decides whether a queued item can start, read the way `decide` reads it. */
export interface StartFacts {
  /** Status of the outcome it sits under; null without one. */
  readonly outcome: string | null;
  /** State of each item it depends on; `missing` when that item no longer exists. */
  readonly dependencies: ReadonlyArray<string>;
  /** The owner's "run it anyway", which overrides a cancelled or missing dependency. */
  readonly approved: boolean;
  readonly lanePaused: boolean;
}

/**
 * Holds the kernel keeps current on the item and this check cannot work out itself. Every other
 * recorded hold is either a free-slot wait or judged from the facts, so a stale one never counts.
 */
const STANDING_HOLDS: ReadonlySet<string> = new Set([
  "lane_paused",
  "lane_budget",
  "initiative_paused",
  "initiative_budget",
  "hard_stop",
  "questions_waiting",
]);

/**
 * True when the kernel would start this item as soon as a slot is free. BackgroundAllocation.test.ts
 * runs the shared cases through `decide` as well, so this cannot drift from the real dispatcher.
 */
export const canStart = (
  item: Pick<
    KernelItem,
    | "state"
    | "handlingReason"
    | "questionsHold"
    | "holdReason"
    | "nextAttemptAt"
    | "laneAgentId"
    | "attempts"
    | "maxAttempts"
    | "runId"
  >,
  facts: StartFacts,
  now: number,
): boolean =>
  item.state === "queued" &&
  !item.handlingReason &&
  !item.questionsHold &&
  !(item.holdReason !== null && STANDING_HOLDS.has(item.holdReason)) &&
  !(item.nextAttemptAt !== null && Date.parse(item.nextAttemptAt) > now) &&
  !(
    item.attempts >= item.maxAttempts &&
    item.runId === null &&
    item.holdReason !== "provider_limit"
  ) &&
  item.laneAgentId !== null &&
  !facts.lanePaused &&
  (facts.outcome === null || facts.outcome === "active") &&
  facts.dependencies.every(
    (state) =>
      state === "done" || (facts.approved && (state === "cancelled" || state === "missing")),
  );
