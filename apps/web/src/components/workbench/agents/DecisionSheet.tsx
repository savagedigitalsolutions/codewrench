import type { EnvironmentId } from "@t3tools/contracts";

import { CalmDecision, type CalmDecisionProps } from "./CalmDecision";
import type { CalmInbox } from "./calmInbox.logic";
import { OtherDecision, type OtherDecisionProps } from "./OtherDecision";

export type DecisionSheetProps = Pick<
  CalmDecisionProps,
  "profiles" | "team" | "command" | "agentNames"
> &
  Pick<OtherDecisionProps, "onOpen" | "onVoiceAskDone"> & {
    readonly entry: CalmInbox["decisions"][number];
    readonly environmentId: EnvironmentId;
    readonly nowMs: number;
    readonly onClose: () => void;
  };

/** One Today decision answered in a panel over the current page, without its Today row. */
export function DecisionSheet({
  entry,
  environmentId,
  nowMs,
  onOpen,
  onVoiceAskDone,
  onClose,
  ...props
}: DecisionSheetProps) {
  const waiting = { at: entry.at, nowMs, stale: entry.stale };
  return "item" in entry ? (
    <CalmDecision
      kind={entry.kind}
      item={entry.item}
      environmentId={environmentId}
      {...props}
      waiting={waiting}
      {...(entry.checkIns ? { checkIns: entry.checkIns } : {})}
      onOpen={(threadId, agentId) => onOpen({ environmentId, threadId }, agentId)}
      onSheetClose={onClose}
    />
  ) : (
    <OtherDecision
      source={entry}
      environmentId={environmentId}
      profiles={props.profiles}
      waiting={waiting}
      onVoiceAskDone={onVoiceAskDone}
      onOpen={onOpen}
      onSheetClose={onClose}
    />
  );
}
