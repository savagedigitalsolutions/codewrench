import {
  CheckIcon,
  CircleAlertIcon,
  CircleDotDashedIcon,
  CircleStopIcon,
  CircleXIcon,
  ClockIcon,
} from "lucide-react";

import { cn } from "../../lib/utils";
import type { InboxState } from "./workspaceInbox.logic";

const STATE_ICON = {
  decide: { Icon: CircleAlertIcon, className: "text-warning-foreground" },
  issues: { Icon: CircleXIcon, className: "text-error" },
  working: { Icon: CircleDotDashedIcon, className: "text-info" },
  finished: { Icon: CheckIcon, className: "text-muted-foreground" },
  stopped: { Icon: CircleStopIcon, className: "text-muted-foreground" },
  paused: { Icon: ClockIcon, className: "text-info" },
  later: { Icon: ClockIcon, className: "text-muted-foreground" },
} as const;

/** The one mark for each state, so the Inbox and the sidebar never disagree. */
export function InboxStateIcon({
  state,
  className,
}: {
  readonly state: InboxState;
  readonly className?: string;
}) {
  const { Icon, className: tone } = STATE_ICON[state];
  return <Icon aria-hidden data-state={state} className={cn("size-4 shrink-0", tone, className)} />;
}
