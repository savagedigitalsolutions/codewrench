import type { OrchestrationV2ThreadProjection, PlanId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/** Persisted artifacts arrive in ID order; their timeline items establish recency. */
export function selectProposedPlanForReview(
  projection: Pick<OrchestrationV2ThreadProjection, "plans" | "turnItems"> | undefined,
  planId?: PlanId,
) {
  const plans = projection?.plans.filter((plan) => plan.kind === "proposed_plan") ?? [];
  if (planId) return plans.find((plan) => plan.id === planId);
  const times = new Map<PlanId, number>();
  for (const item of projection?.turnItems ?? []) {
    if (item.type === "proposed_plan")
      times.set(item.planId, DateTime.toEpochMillis(item.updatedAt));
  }
  const ordered = plans.sort(
    (left, right) =>
      (times.get(left.id) ?? 0) - (times.get(right.id) ?? 0) || left.id.localeCompare(right.id),
  );
  // Bounded history retains an active proposal even when its timeline item is older.
  return ordered.findLast((plan) => plan.status === "active") ?? ordered.at(-1);
}
