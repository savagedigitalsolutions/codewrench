import { describe, expect, it } from "vite-plus/test";
import {
  NodeId,
  PlanId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { selectProposedPlanForReview } from "./threadPlanReview";
const threadId = ThreadId.make("review");
function plan(
  id: string,
  status: OrchestrationV2PlanArtifact["status"] = "completed",
): OrchestrationV2PlanArtifact {
  return {
    id: PlanId.make(id),
    threadId,
    runId: null,
    nodeId: NodeId.make("node"),
    kind: "proposed_plan",
    status,
    markdown: id,
  };
}
function item(id: string, time: string): OrchestrationV2TurnItem {
  const at = DateTime.makeUnsafe(time);
  return {
    id: TurnItemId.make(id),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    type: "proposed_plan",
    planId: PlanId.make(id),
    markdown: id,
    streaming: false,
  };
}
describe("selectProposedPlanForReview", () => {
  it("uses timeline recency instead of lexicographic artifact IDs", () => {
    const projection = {
      plans: [plan("a-newer"), plan("z-older")],
      turnItems: [item("z-older", "2026-10-14T12:00:00Z"), item("a-newer", "2026-10-14T13:00:00Z")],
    };
    expect(selectProposedPlanForReview(projection)?.id).toBe("a-newer");
    expect(selectProposedPlanForReview(projection, PlanId.make("z-older"))?.id).toBe("z-older");
  });
  it("keeps an active proposal reachable outside the loaded timeline window", () => {
    expect(
      selectProposedPlanForReview({
        plans: [plan("active", "active"), plan("newer")],
        turnItems: [item("newer", "2026-10-14T13:00:00Z")],
      })?.id,
    ).toBe("active");
  });
  it("does not substitute another plan when a historical plan is unavailable", () => {
    expect(
      selectProposedPlanForReview(
        { plans: [plan("active", "active")], turnItems: [] },
        PlanId.make("missing"),
      ),
    ).toBeUndefined();
  });
});
