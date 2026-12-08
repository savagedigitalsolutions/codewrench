import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useMemo } from "react";

import { useConnectedEnvironmentIds } from "../../state/environments";
import { AgentApprovalCards, useAgentApprovals } from "./AgentApprovalCards";
import { threadSignInCards } from "./agentAccounts.logic";

/**
 * This thread's waiting sign-in cards, above its composer, so the owner need not leave the thread
 * to find them. Subscribes here rather than in ChatView, which must not re-render for a card.
 */
export function ThreadSignInCards({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const connected = useConnectedEnvironmentIds().includes(environmentId);
  const { approvals } = useAgentApprovals(environmentId, connected);
  const cards = useMemo(() => threadSignInCards(approvals, threadId), [approvals, threadId]);
  if (cards.length === 0) return null;
  return (
    <div className="max-h-[50vh] overflow-y-auto">
      <AgentApprovalCards
        key={threadId}
        environmentId={environmentId}
        approvals={cards}
        keepAnswered={false}
      />
    </div>
  );
}
