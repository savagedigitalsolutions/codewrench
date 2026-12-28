import { useId } from "react";

import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { InboxStateIcon } from "./InboxStateIcon";
import { inboxDecisionRow, type InboxDecision } from "./inboxDecisions.logic";
import { INBOX_ROW, INBOX_ROW_TARGET } from "./inboxRowStyles";

/** A decision the Director brings, beside the sessions that wait. It opens in a panel. */
export function InboxDecisionRow({
  decision,
  agentNames,
  onOpen,
}: {
  readonly decision: InboxDecision;
  readonly agentNames: ReadonlyMap<string, string>;
  readonly onOpen: () => void;
}) {
  const needId = useId();
  const stopped = decision.kind === "stopped";
  const { title, need, ask, agent, evidence, action } = inboxDecisionRow(decision, agentNames);
  const waitingSince = decision.at ? formatRelativeTimeLabel(decision.at) : null;

  return (
    <li className={INBOX_ROW}>
      <div className="flex min-w-0 gap-2">
        <InboxStateIcon state={stopped ? "issues" : "decide"} className="mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <button
              type="button"
              data-inbox-row={decision.key}
              aria-haspopup="dialog"
              aria-describedby={needId}
              className={INBOX_ROW_TARGET}
              onClick={onOpen}
            >
              {title}
            </button>
            {waitingSince ? (
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums @3xl:hidden">
                {waitingSince}
              </span>
            ) : null}
          </div>
          {evidence ? <p className="truncate text-xs text-muted-foreground">{evidence}</p> : null}
        </div>
      </div>

      <div id={needId} className="min-w-0 pl-6 text-sm @3xl:pl-0">
        <p className={stopped ? "text-muted-foreground" : "text-foreground"}>
          {need}
          {decision.urgencyLabel ? (
            <Badge variant="warning" size="sm" className="ml-2">
              {decision.urgencyLabel}
            </Badge>
          ) : null}
        </p>
        <p className="line-clamp-2 break-words text-xs text-muted-foreground">{ask}</p>
      </div>

      <p className="min-w-0 truncate pl-6 text-xs text-muted-foreground @3xl:pl-0 @3xl:pt-0.5">
        {agent}
      </p>

      <span className="hidden text-xs text-muted-foreground tabular-nums @3xl:block">
        {waitingSince}
      </span>
      <div className="mt-1 flex items-center pl-6 @3xl:mt-0 @3xl:justify-end @3xl:self-start @3xl:pl-0">
        {/* The whole row is the button; this only shows what opening it is for. */}
        <Button
          aria-hidden
          className="pointer-events-none @3xl:w-20"
          render={<span />}
          size="sm"
          variant={stopped ? "outline" : "default"}
        >
          {action}
        </Button>
      </div>
    </li>
  );
}

/** A decision put off with Not Now. It comes back by itself after three days. */
export function PutOffDecisionRow({
  title,
  rowKey,
  onBringBack,
}: {
  readonly title: string;
  readonly rowKey: string;
  readonly onBringBack: () => void;
}) {
  return (
    <li className={INBOX_ROW}>
      <div className="flex min-w-0 gap-2">
        <InboxStateIcon state="later" className="mt-0.5" />
        <p className="min-w-0 truncate text-sm font-medium text-foreground">{title}</p>
      </div>
      <p className="pl-6 text-sm text-muted-foreground @3xl:col-span-3 @3xl:pl-0">
        Comes back within three days
      </p>
      <div className="mt-1 flex items-center pl-6 @3xl:mt-0 @3xl:justify-end @3xl:self-start @3xl:pl-0">
        <Button
          aria-label={`Bring Back: ${title}`}
          data-inbox-row={rowKey}
          size="sm"
          variant="outline"
          onClick={onBringBack}
        >
          Bring Back
        </Button>
      </div>
    </li>
  );
}
