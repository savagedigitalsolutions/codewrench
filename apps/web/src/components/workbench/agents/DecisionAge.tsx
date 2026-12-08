/* oxlint-disable shadcn/no-unknown-classes -- calm-decision.css defines these feature classes. */
import { Badge } from "../../ui/badge";
import { decisionAge } from "./calmInbox.logic";
import "./calm-decision.css";

/** How long a Decide card has waited, with Stale past five days. */
export function DecisionAge({ at, nowMs, stale }: { at: string; nowMs: number; stale: boolean }) {
  const age = decisionAge(at, nowMs);
  if (age === null) return null;
  return (
    <span className="calm-decision-age">
      <time dateTime={at} aria-label={`Waiting ${age}`}>
        {age}
      </time>
      {stale && (
        <Badge variant="warning" size="sm">
          Stale
        </Badge>
      )}
    </span>
  );
}
