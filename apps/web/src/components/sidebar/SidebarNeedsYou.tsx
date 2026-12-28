import type { AgentTaskItem, EnvironmentId } from "@t3tools/contracts";
import {
  notNowKey,
  splitNotNow,
  TASK_NEED_LABEL,
} from "@t3tools/client-runtime/operations/agent-tasks";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useAgentTasksSupport } from "../../hooks/useAgentTasksSupport";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { inboxPut } from "../workbench/inboxStateStore";
import { useNotNow } from "../workbench/useNotNow";

const SHOWN = 5;
const EMPTY_ITEMS: ReadonlyArray<AgentTaskItem> = [];
export const SIDEBAR_NEEDS_YOU_OPEN_STORAGE_KEY = "t3:sidebar-needs-you-open";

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

function readPersistedOpen(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage.getItem(SIDEBAR_NEEDS_YOU_OPEN_STORAGE_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
    return true;
  } catch {
    return true;
  }
}

function writePersistedOpen(open: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SIDEBAR_NEEDS_YOU_OPEN_STORAGE_KEY, String(open));
  } catch {
    // Ignore storage quota or access errors; keep in-memory state working.
  }
}

function sameTaskItems(
  previous: ReadonlyArray<AgentTaskItem> | undefined,
  next: ReadonlyArray<AgentTaskItem>,
): boolean {
  if (previous === next) return true;
  if (!previous) return next.length === 0;
  if (previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index] !== next[index]) return false;
  }
  return true;
}

export interface SidebarNeedsYouRow {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly item: AgentTaskItem;
}

function sidebarNeedsYouRowKey(row: SidebarNeedsYouRow): string {
  return `${row.environmentId}|${row.item.key}|${row.item.request?.id ?? row.item.checkInId ?? ""}`;
}

/**
 * Merges per-environment `needs-you` lists in connected-environment order while preserving each
 * server's priority/recency order, matching Mobile's `mergeEnvironmentTasks`.
 */
export function mergeSidebarNeedsYouRows(
  environmentIds: ReadonlyArray<EnvironmentId>,
  reports: Readonly<Record<string, ReadonlyArray<AgentTaskItem>>>,
  environmentLabelById?: ReadonlyMap<EnvironmentId, string | null | undefined>,
): ReadonlyArray<SidebarNeedsYouRow> {
  const showEnvironmentLabel = environmentIds.length > 1;
  const rows: SidebarNeedsYouRow[] = [];
  for (const environmentId of environmentIds) {
    const items = reports[environmentId];
    if (!items || items.length === 0) continue;
    const rawLabel = environmentLabelById?.get(environmentId)?.trim() ?? "";
    const environmentLabel = showEnvironmentLabel && rawLabel.length > 0 ? rawLabel : null;
    for (const item of items) {
      rows.push({
        environmentId,
        environmentLabel,
        item,
      });
    }
  }
  return rows;
}

/**
 * Subscribes to one connected environment's `needs-you` stream, filters out items deferred with
 * "Not now" on that environment, and reports the visible items upward. Renders nothing so the
 * parent can mount one per connected environment without calling hooks in a loop.
 */
function EnvironmentNeedsYouSource({
  environmentId,
  onChange,
  onRemove,
}: {
  readonly environmentId: EnvironmentId;
  readonly onChange: (environmentId: EnvironmentId, items: ReadonlyArray<AgentTaskItem>) => void;
  readonly onRemove: (environmentId: EnvironmentId) => void;
}) {
  const support = useAgentTasksSupport(environmentId);
  const descriptor = useMemo(
    () =>
      support === "supported"
        ? serverEnvironment.agentTasksLive({
            environmentId,
            input: { sections: ["needs-you"], completedLimit: 1 },
          })
        : null,
    [environmentId, support],
  );
  const query = useEnvironmentQuery(descriptor);
  const { keys: notNow } = useNotNow(environmentId);
  const items = useMemo(() => {
    const shown = splitNotNow(query.data?.sections["needs-you"] ?? EMPTY_ITEMS, notNow).shown;
    return shown.length === 0 ? EMPTY_ITEMS : shown;
  }, [query.data, notNow]);

  useEffect(() => {
    onChange(environmentId, items);
  }, [environmentId, items, onChange]);

  useEffect(
    () => () => {
      onRemove(environmentId);
    },
    [environmentId, onRemove],
  );

  return null;
}

/**
 * The same Needs you list the phone's Home and the Agents tab show, above the thread list. Only
 * its section is subscribed across every connected environment, and what the user put off with Not
 * now stays off it here too.
 */
export function SidebarNeedsYou({
  environmentIds,
  environmentLabelById,
  onOpenThread,
  isListedElsewhere,
}: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly environmentLabelById?: ReadonlyMap<EnvironmentId, string | null | undefined>;
  readonly onOpenThread: (environmentId: EnvironmentId, threadId: string) => void;
  readonly isListedElsewhere?: (row: SidebarNeedsYouRow) => boolean;
}) {
  const uniqueEnvironmentIds = useMemo(() => {
    const seen = new Set<EnvironmentId>();
    const result: EnvironmentId[] = [];
    for (const environmentId of environmentIds) {
      if (!seen.has(environmentId)) {
        seen.add(environmentId);
        result.push(environmentId);
      }
    }
    return result;
  }, [environmentIds]);

  const [reports, setReports] = useState<Readonly<Record<string, ReadonlyArray<AgentTaskItem>>>>(
    {},
  );
  const [open, setOpen] = useState(readPersistedOpen);
  const [showAll, setShowAll] = useState(false);

  const handleReport = useCallback(
    (environmentId: EnvironmentId, next: ReadonlyArray<AgentTaskItem>) => {
      setReports((current) => {
        if (sameTaskItems(current[environmentId], next)) return current;
        return { ...current, [environmentId]: next };
      });
    },
    [],
  );

  const handleRemove = useCallback((environmentId: EnvironmentId) => {
    setReports((current) => {
      if (!(environmentId in current)) return current;
      const next = { ...current };
      delete next[environmentId];
      return next;
    });
  }, []);

  const allRows = useMemo(
    () => mergeSidebarNeedsYouRows(uniqueEnvironmentIds, reports, environmentLabelById),
    [uniqueEnvironmentIds, reports, environmentLabelById],
  );
  const rows = isListedElsewhere ? allRows.filter((row) => !isListedElsewhere(row)) : allRows;

  if (uniqueEnvironmentIds.length === 0) return null;
  const visible = showAll ? rows : rows.slice(0, SHOWN);
  return (
    <>
      {uniqueEnvironmentIds.map((environmentId) => (
        <EnvironmentNeedsYouSource
          key={environmentId}
          environmentId={environmentId}
          onChange={handleReport}
          onRemove={handleRemove}
        />
      ))}
      {rows.length === 0 ? null : (
        <section
          aria-label="Needs you"
          className="mx-2 mb-1 rounded-md border border-warning/25 bg-warning/5"
        >
          <button
            type="button"
            aria-expanded={open}
            onClick={() => {
              const next = !open;
              setOpen(next);
              writePersistedOpen(next);
            }}
            className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs font-medium text-sidebar-foreground"
          >
            {open ? (
              <ChevronDownIcon aria-hidden className="size-3.5" />
            ) : (
              <ChevronRightIcon aria-hidden className="size-3.5" />
            )}
            Needs you ({rows.length})
          </button>
          {open ? (
            <ul className="pb-1">
              {visible.map((row) => {
                const need = needLabel(row.item);
                return (
                  <li
                    key={sidebarNeedsYouRowKey(row)}
                    className="group flex items-center hover:bg-accent focus-within:bg-accent"
                  >
                    <button
                      type="button"
                      disabled={row.item.threadId === null}
                      onClick={() =>
                        row.item.threadId && onOpenThread(row.environmentId, row.item.threadId)
                      }
                      className="flex min-w-0 flex-1 flex-col py-1 pl-2 pr-1 text-left focus-visible:outline-none disabled:cursor-default"
                    >
                      <span className="truncate text-sm leading-tight text-sidebar-foreground">
                        {row.item.title}
                      </span>
                      <span className="truncate text-3xs leading-tight text-warning-foreground">
                        {row.environmentLabel ? (
                          need ? (
                            <>
                              <span className="text-muted-foreground">
                                {row.environmentLabel} ·{" "}
                              </span>
                              {need}
                            </>
                          ) : (
                            <span className="text-muted-foreground">{row.environmentLabel}</span>
                          )
                        ) : (
                          need
                        )}
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Put off ${row.item.title}`}
                      onClick={() => inboxPut(row.environmentId, "notNow", notNowKey(row.item))}
                      className="mr-1.5 shrink-0 rounded px-1.5 py-0.5 text-3xs text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none group-hover:opacity-100 group-focus-within:opacity-100"
                    >
                      Not now
                    </button>
                  </li>
                );
              })}
              {rows.length > SHOWN ? (
                <li>
                  <button
                    type="button"
                    onClick={() => setShowAll((value) => !value)}
                    className="px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
                  >
                    {showAll ? "Show fewer" : `Show ${rows.length - SHOWN} more`}
                  </button>
                </li>
              ) : null}
            </ul>
          ) : null}
        </section>
      )}
    </>
  );
}
