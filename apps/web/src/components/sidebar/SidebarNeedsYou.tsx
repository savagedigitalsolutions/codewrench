import type { AgentTaskItem, EnvironmentId } from "@t3tools/contracts";
import { splitNotNow, TASK_NEED_LABEL } from "@t3tools/client-runtime/operations/agent-tasks";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { useAgentTasksSupport } from "../../hooks/useAgentTasksSupport";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useNotNow } from "../workbench/useNotNow";

const SHOWN = 5;

const ACCESS_LABEL = {
  "sign-in": "Sign-in needed",
  spend: "Spend to approve",
  secret: "Secret to allow",
} as const;

function needLabel(item: AgentTaskItem): string {
  if (item.access) return ACCESS_LABEL[item.access.kind];
  if (item.need === "failed" && item.detail === "Stopped by a restart") return item.detail;
  return item.need ? TASK_NEED_LABEL[item.need] : (item.detail ?? "");
}

/**
 * The same Needs you list the phone's Home and the Agents tab show, above the thread list. Only
 * its section is subscribed, and what the user put off with Not now stays off it here too.
 */
export function SidebarNeedsYou({
  environmentId,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly onOpenThread: (environmentId: EnvironmentId, threadId: string) => void;
}) {
  const support = useAgentTasksSupport(environmentId);
  const query = useEnvironmentQuery(
    environmentId && support === "supported"
      ? serverEnvironment.agentTasksLive({
          environmentId,
          input: { sections: ["needs-you"], completedLimit: 1 },
        })
      : null,
  );
  const { keys: notNow } = useNotNow(environmentId);
  const [open, setOpen] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const items = splitNotNow(query.data?.sections["needs-you"] ?? [], notNow).shown;
  if (environmentId === null || items.length === 0) return null;
  const visible = showAll ? items : items.slice(0, SHOWN);
  return (
    <section
      aria-label="Needs you"
      className="mx-2 mb-1 rounded-md border border-warning/25 bg-warning/5"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs font-medium text-sidebar-foreground"
      >
        {open ? (
          <ChevronDownIcon aria-hidden className="size-3.5" />
        ) : (
          <ChevronRightIcon aria-hidden className="size-3.5" />
        )}
        Needs you ({items.length})
      </button>
      {open ? (
        <ul className="pb-1">
          {visible.map((item) => (
            <li key={item.key}>
              <button
                type="button"
                disabled={item.threadId === null}
                onClick={() => item.threadId && onOpenThread(environmentId, item.threadId)}
                className="flex w-full min-w-0 flex-col px-2 py-1 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none disabled:cursor-default"
              >
                <span className="truncate text-sm leading-tight text-sidebar-foreground">
                  {item.title}
                </span>
                <span className="truncate text-3xs leading-none text-warning-foreground">
                  {needLabel(item)}
                </span>
              </button>
            </li>
          ))}
          {items.length > SHOWN ? (
            <li>
              <button
                type="button"
                onClick={() => setShowAll((value) => !value)}
                className="px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
              >
                {showAll ? "Show fewer" : `Show ${items.length - SHOWN} more`}
              </button>
            </li>
          ) : null}
        </ul>
      ) : null}
    </section>
  );
}
