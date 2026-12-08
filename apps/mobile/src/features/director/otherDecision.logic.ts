import type { AgentApproval } from "@t3tools/contracts";
import { otherDecisionHiddenKey, otherDecisionNotNowKey } from "@t3tools/shared/calmInbox";

export function approvalKey(kind: "sign-in" | "spend" | "secret", id: string) {
  return `access:${kind}:${id}`;
}

export function liveApprovalKey(approval: AgentApproval) {
  return approvalKey(
    approval._tag === "secret_use" ? "secret" : approval._tag === "sign_in" ? "sign-in" : "spend",
    approval.id,
  );
}

/** Both representations of an access request share a key, even if their streams arrive apart. */
export const otherDecisionKey = otherDecisionNotNowKey;

export { otherDecisionHiddenKey };
