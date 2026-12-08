import type { AgentTaskItem, EnvironmentId } from "@t3tools/contracts";

import { Button } from "../../ui/button";
import { AgentTaskCard, type OpenTarget } from "../AgentTaskCard";
import { useNotNow } from "../useNotNow";
import { notNowKey } from "../agentTasks.logic";
import type { AgentProfile } from "../workbenchPreferences";
import { stopSummary, type NeedsTriage } from "./needsTriage";

/** Historical agent requests and their bulk put-away controls in Brief and Alerts. */
export function AgentQuestions({
  environmentId,
  triage,
  profiles,
  nowMs,
  onOpen,
}: {
  environmentId: EnvironmentId;
  /** The Needs you section of the agents' tasks, without what was put off with Not now. */
  triage: NeedsTriage;
  profiles: ReadonlyMap<string, AgentProfile>;
  nowMs: number;
  onOpen: (target: OpenTarget, agentId: string | null) => void;
}) {
  const { putOff } = useNotNow(environmentId);
  const list = (items: ReadonlyArray<AgentTaskItem>) => (
    <ul data-wb-task-list="">
      {items.map((item) => (
        <li key={notNowKey(item)}>
          <AgentTaskCard
            environmentId={environmentId}
            item={item}
            agent={item.agentId ? profiles.get(item.agentId) : undefined}
            nowMs={nowMs}
            onOpen={onOpen}
          />
        </li>
      ))}
    </ul>
  );
  const folded = (
    label: string,
    hint: string,
    items: ReadonlyArray<AgentTaskItem>,
    putAwayLabel: string,
  ) =>
    items.length > 0 && (
      <details data-wb-needs-fold="">
        <summary>
          <strong>{label}</strong>
          <small>{hint}</small>
        </summary>
        <div data-wb-needs-fold-actions="">
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              for (const item of items) putOff(notNowKey(item));
            }}
          >
            {putAwayLabel}
          </Button>
        </div>
        {list(items)}
      </details>
    );
  return (
    <>
      {folded(
        `${triage.stopped.length} ${triage.stopped.length === 1 ? "Run" : "Runs"} Stopped`,
        stopSummary(triage.stopped),
        triage.stopped,
        "Put All of These Away",
      )}
      {folded(
        `${triage.older.length} Older ${triage.older.length === 1 ? "Question" : "Questions"}`,
        "Waiting for more than a week",
        triage.older,
        "Put All of These Away",
      )}
    </>
  );
}
