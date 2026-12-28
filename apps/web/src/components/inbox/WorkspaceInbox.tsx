import { threadLastUpdateTime } from "@t3tools/client-runtime/state/thread-attention";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadRowSecondLine } from "@t3tools/client-runtime/state/thread-row-summary";
import { formatModelSlugName } from "@t3tools/shared/model";
import { Link } from "@tanstack/react-router";
import { SquarePenIcon } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import { isElectron } from "../../env";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useQuickNewThread } from "../../hooks/useQuickNewThread";
import { cn } from "../../lib/utils";
import { useAllEnvironmentShellsBootstrapped, useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { NoProjectsHero } from "../NoProjectsHero";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { SidebarInset, useSidebar } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { inboxPut, inboxRemove } from "../workbench/inboxStateStore";
import { projectKey } from "../workbench/workbenchPreferences";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import { INBOX_ROW, INBOX_ROW_GRID, INBOX_ROW_TARGET } from "./inboxRowStyles";
import { InboxDecisionRow, PutOffDecisionRow } from "./InboxDecisionRow";
import { InboxDecisionSheet, useAgentNames } from "./InboxDecisionSheet";
import { mergeInboxEntries, type InboxDecision } from "./inboxDecisions.logic";
import { InboxStateIcon } from "./InboxStateIcon";
import { useInboxDecisions, useRequestedInboxDecision } from "./useInboxDecisions";
import { useWorkspaceInbox } from "./useWorkspaceInbox";
import {
  INBOX_GROUPS,
  inboxAction,
  inboxReason,
  inboxStateOf,
  inboxThreadKey,
  resumesOnItsOwn,
  type InboxGroupId,
  type InboxHelper,
} from "./workspaceInbox.logic";

const FINISHED_PAGE = 10;
const HELPERS_SHOWN = 3;
const NO_KEYS: ReadonlyArray<string> = [];
const NO_HELPERS: ReadonlyArray<InboxHelper> = [];

/** Where the user was, so coming back from a session does not start the Inbox over. */
const place: { finishedShown: number; scrollTop: number; rowKey: string | null } = {
  finishedShown: FINISHED_PAGE,
  scrollTop: 0,
  rowKey: null,
};

/** The home screen: open sessions sorted by what each one needs from the user. */
export function WorkspaceInbox() {
  const projects = useProjects();
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const { environments } = useEnvironments();
  const { groups, helpers: helpersByThread, notNowKeys } = useWorkspaceInbox();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const newThread = useQuickNewThread();
  const { isMobile, open: sidebarOpen } = useSidebar();
  const listRef = useRef<HTMLDivElement>(null);
  const [finishedShown, setFinishedShown] = useState(() => place.finishedShown);
  useInboxKeys(listRef);
  const {
    environmentId: directorEnvironmentId,
    decisions,
    isKnown: decisionsKnown,
    isLoading: decisionsLoading,
    hasFailed: decisionsFailed,
  } = useInboxDecisions();
  const agentNames = useAgentNames(directorEnvironmentId);
  const [opened, setOpened] = useState<InboxDecision | null>(null);
  const requested = useRequestedInboxDecision((state) => state.requested);
  useEffect(() => {
    if (!requested) return;
    setOpened(requested);
    useRequestedInboxDecision.setState({ requested: null });
  }, [requested]);
  // While the board is out of reach the panel stays as it was, with whatever was typed in it.
  const openDecision =
    opened &&
    ([...decisions.decide, ...decisions.issues].find(({ key }) => key === opened.key) ??
      (decisionsKnown ? null : opened));

  const projectTitles = useMemo(
    () =>
      new Map(
        projects.map((project) => [projectKey(project.environmentId, project.id), project.title]),
      ),
    [projects],
  );

  if (bootstrapped && projects.length === 0) return <NoProjectsHero />;

  const unreachable = environments.filter(
    ({ connection, entry }) =>
      entry.enabled && connection.phase !== "connected" && connection.phase !== "connecting",
  );
  const isEmpty =
    INBOX_GROUPS.every(({ id }) => groups[id].length === 0) &&
    decisions.decide.length + decisions.issues.length + decisions.later.length === 0;

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="@container flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border">
          <h1 className="text-sm font-semibold text-foreground">Inbox</h1>
          <span className="ml-auto hidden text-xs text-muted-foreground @3xl:pointer-fine:inline">
            J and K to Move, Enter to Open
          </span>
          {/* The sidebar has its own, so this one is for when that is out of reach. */}
          {isMobile || !sidebarOpen ? (
            <Button
              size="sm"
              variant="outline"
              className="ml-auto @3xl:pointer-fine:ml-0"
              onClick={() => void newThread()}
            >
              <SquarePenIcon />
              New Session
            </Button>
          ) : null}
        </WorkspacePageHeader>

        <div
          ref={listRef}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
          onScroll={(event) => {
            place.scrollTop = event.currentTarget.scrollTop;
          }}
        >
          {unreachable.map(({ environmentId, label }) => (
            <p key={environmentId} className="px-4 pt-3 text-sm text-warning-foreground @3xl:px-6">
              {label} is not connected. Its sessions and requests may be missing or out of date.
            </p>
          ))}
          {decisionsFailed ? (
            <p className="px-4 pt-3 text-sm text-warning-foreground @3xl:px-6">
              The Director&apos;s decisions could not be loaded. They are still under Agents.
            </p>
          ) : null}
          {!isEmpty ? (
            <>
              <div
                aria-hidden
                className={cn(
                  "hidden border-b border-border px-6 py-2 text-xs text-muted-foreground",
                  INBOX_ROW_GRID,
                )}
              >
                <span className="pl-6">Task</span>
                <span>Needs or Latest</span>
                <span>Agents</span>
                <span>Updated</span>
              </div>
              {INBOX_GROUPS.map(({ id, title }) => {
                const entries = mergeInboxEntries(
                  groups[id],
                  id === "decide" || id === "issues" ? decisions[id] : [],
                );
                const putOff = id === "later" ? decisions.later : [];
                if (entries.length + putOff.length === 0) return null;
                const shown = id === "finished" ? entries.slice(0, finishedShown) : entries;
                return (
                  <section
                    key={id}
                    aria-labelledby={`inbox-${id}`}
                    className="border-b border-border pt-4 pb-2"
                  >
                    <h2
                      id={`inbox-${id}`}
                      className="px-4 pb-1 text-sm font-semibold text-foreground @3xl:px-6"
                    >
                      {title}{" "}
                      <span className="font-normal text-muted-foreground tabular-nums">
                        {entries.length + putOff.length}
                      </span>
                    </h2>
                    <ul>
                      {shown.map(({ thread, decision }) =>
                        decision ? (
                          <InboxDecisionRow
                            key={decision.key}
                            decision={decision}
                            agentNames={agentNames}
                            onOpen={() => setOpened(decision)}
                          />
                        ) : (
                          <InboxRow
                            key={`${thread.environmentId}:${thread.id}`}
                            thread={thread}
                            nowMs={nowMs}
                            group={id}
                            notNowKeys={
                              notNowKeys.get(inboxThreadKey(thread.environmentId, thread.id)) ??
                              NO_KEYS
                            }
                            onMove={() =>
                              focusBeside(
                                listRef.current,
                                inboxThreadKey(thread.environmentId, thread.id),
                              )
                            }
                            helpers={
                              helpersByThread.get(
                                inboxThreadKey(thread.environmentId, thread.id),
                              ) ?? NO_HELPERS
                            }
                            projectTitle={
                              projectTitles.get(
                                projectKey(thread.environmentId, thread.projectId),
                              ) ?? null
                            }
                          />
                        ),
                      )}
                      {putOff.map(({ title, notNowKey }) => (
                        <PutOffDecisionRow
                          key={notNowKey}
                          title={title}
                          rowKey={notNowKey}
                          onBringBack={() => {
                            if (directorEnvironmentId)
                              inboxRemove(directorEnvironmentId, "notNow", notNowKey);
                          }}
                        />
                      ))}
                    </ul>
                    {shown.length < entries.length ? (
                      <div className="px-4 py-2 @3xl:px-11">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            place.finishedShown = finishedShown + FINISHED_PAGE;
                            setFinishedShown(place.finishedShown);
                          }}
                        >
                          Show More
                        </Button>
                      </div>
                    ) : null}
                  </section>
                );
              })}
            </>
          ) : bootstrapped && !decisionsLoading ? (
            <Empty className="h-full">
              <EmptyHeader>
                <EmptyTitle>No Open Sessions</EmptyTitle>
                <EmptyDescription>
                  Sessions appear here once they start, sorted by what they need from you.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <p role="status" className="px-4 py-6 text-sm text-muted-foreground @3xl:px-6">
              Loading sessions…
            </p>
          )}
        </div>
      </div>
      {openDecision && directorEnvironmentId ? (
        <InboxDecisionSheet
          key={openDecision.key}
          decision={openDecision}
          environmentId={directorEnvironmentId}
          agentNames={agentNames}
          onClose={() => setOpened(null)}
        />
      ) : null}
    </SidebarInset>
  );
}

/** Moving a row to another group drops focus, so it goes to the row that takes its place. */
function focusBeside(list: HTMLElement | null, key: string) {
  const rows = [...(list?.querySelectorAll<HTMLElement>("[data-inbox-row]") ?? [])];
  const index = rows.findIndex((row) => row.getAttribute("data-inbox-row") === key);
  (rows[index + 1] ?? rows[index - 1])?.focus({ preventScroll: true });
}

/** Back where the user left: the same scroll position, with focus on the row they opened. */
function useReturnToPlace(listRef: { readonly current: HTMLElement | null }) {
  const hasReturnedRef = useRef(false);
  useLayoutEffect(() => {
    if (hasReturnedRef.current) return;
    const list = listRef.current;
    const rows = [...(list?.querySelectorAll<HTMLElement>("[data-inbox-row]") ?? [])];
    if (!list || rows.length === 0) return;
    hasReturnedRef.current = true;
    list.scrollTop = place.scrollTop;
    const row = rows.find((row) => row.getAttribute("data-inbox-row") === place.rowKey);
    // After the page that was left has gone, taking its focus with it.
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) row?.focus({ preventScroll: true });
    });
  });
}

/** A row answered in its panel leaves the list, which drops focus; the next row takes it. */
function useFocusAfterRemoval(
  listRef: { readonly current: HTMLElement | null },
  lastRowKeyRef: { current: string | null },
  hasLeftRowRef: { readonly current: boolean },
) {
  const orderRef = useRef<ReadonlyArray<string>>([]);
  useEffect(() => {
    const rows = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-inbox-row]") ?? [])];
    const byKey = new Map(rows.map((row) => [row.getAttribute("data-inbox-row") ?? "", row]));
    const before = orderRef.current;
    orderRef.current = [...byKey.keys()];
    const index = lastRowKeyRef.current === null ? -1 : before.indexOf(lastRowKeyRef.current);
    if (index < 0 || byKey.has(before[index]!)) return;
    const next =
      before.slice(index + 1).find((key) => byKey.has(key)) ??
      before.slice(0, index).findLast((key) => byKey.has(key)) ??
      null;
    lastRowKeyRef.current = next;
    if (hasLeftRowRef.current) return;
    // After the closing panel has handed focus back to a row that is no longer there.
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body || document.querySelector(OPEN_OVERLAY)) return;
      if (next !== null) byKey.get(next)?.focus({ preventScroll: true });
    });
  });
}

function InboxRow({
  thread,
  nowMs,
  group,
  notNowKeys,
  onMove,
  helpers,
  projectTitle,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly nowMs: number;
  readonly group: InboxGroupId;
  readonly notNowKeys: ReadonlyArray<string>;
  readonly onMove: () => void;
  readonly helpers: ReadonlyArray<InboxHelper>;
  readonly projectTitle: string | null;
}) {
  const needId = useId();
  const putOff = group === "later";
  const action = inboxAction(thread, group);
  const line = threadRowSecondLine(thread, nowMs);
  const detail =
    group === "issues"
      ? (thread.runtime?.lastError ?? line.result)
      : resumesOnItsOwn(thread)
        ? "Continues when the limit resets"
        : line.result;
  const updated = formatRelativeTimeLabel(new Date(threadLastUpdateTime(thread)).toISOString());

  return (
    <li className={INBOX_ROW}>
      <div className="flex min-w-0 gap-2">
        <InboxStateIcon state={inboxStateOf(thread, group) ?? group} className="mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <Link
              to="/$environmentId/$threadId"
              params={buildThreadRouteParams({
                environmentId: thread.environmentId,
                threadId: thread.id,
              })}
              data-inbox-row={inboxThreadKey(thread.environmentId, thread.id)}
              aria-describedby={needId}
              className={INBOX_ROW_TARGET}
            >
              {thread.title}
            </Link>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums @3xl:hidden">
              {updated}
            </span>
          </div>
          {projectTitle ? (
            <p className="truncate text-xs text-muted-foreground">{projectTitle}</p>
          ) : null}
          {thread.branch ? (
            <p className="truncate font-mono text-xs text-muted-foreground">{thread.branch}</p>
          ) : null}
        </div>
      </div>

      <div id={needId} className="min-w-0 pl-6 text-sm @3xl:pl-0">
        <p className={group === "decide" ? "text-foreground" : "text-muted-foreground"}>
          {inboxReason(thread, nowMs)}
        </p>
        {detail ? (
          <p className="line-clamp-2 break-words text-xs text-muted-foreground">{detail}</p>
        ) : null}
      </div>

      <InboxAgents model={thread.modelSelection.model} helpers={helpers} />

      <span className="hidden text-xs text-muted-foreground tabular-nums @3xl:block">
        {updated}
      </span>
      {action || putOff ? (
        <div className="mt-1 flex items-center gap-1 pl-6 @3xl:mt-0 @3xl:justify-end @3xl:self-start @3xl:pl-0">
          {action ? (
            // The whole row is the link; this only shows what opening it is for.
            <Button
              aria-hidden
              className="pointer-events-none @3xl:order-last @3xl:w-20"
              render={<span />}
              size="sm"
              variant={group === "decide" ? "default" : "outline"}
            >
              {action}
            </Button>
          ) : null}
          {notNowKeys.length > 0 ? (
            <Button
              aria-label={`${putOff ? "Bring Back" : "Not Now"}: ${thread.title}`}
              className="relative z-10"
              size="sm"
              variant={putOff ? "outline" : "ghost"}
              onClick={(event) => {
                // The next row slides under the pointer, so a double click would move it too.
                // Clicking down the list on purpose is slower than that and must keep working.
                if (event.detail > 1 && event.timeStamp - lastNotNowAt < DOUBLE_CLICK_MS) return;
                lastNotNowAt = event.timeStamp;
                onMove();
                const bringBack = () => {
                  for (const key of notNowKeys) inboxRemove(thread.environmentId, "notNow", key);
                };
                if (putOff) {
                  bringBack();
                  return;
                }
                for (const key of notNowKeys) inboxPut(thread.environmentId, "notNow", key);
                const toastId = toastManager.add({
                  type: "success",
                  title: "Moved to Put Off",
                  description: thread.title,
                  actionProps: {
                    children: "Undo",
                    onClick: () => {
                      toastManager.close(toastId);
                      bringBack();
                      // The row comes back somewhere else in the list; put the keyboard back on it.
                      const rowKey = inboxThreadKey(thread.environmentId, thread.id);
                      setTimeout(() => {
                        document
                          .querySelector<HTMLElement>(`[data-inbox-row="${CSS.escape(rowKey)}"]`)
                          ?.focus();
                      }, 100);
                    },
                  },
                });
              }}
            >
              {putOff ? "Bring Back" : "Not Now"}
            </Button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

const DOUBLE_CLICK_MS = 350;
let lastNotNowAt = 0;

/** The session's own model, then the helpers still working for it. */
function InboxAgents({
  model,
  helpers,
}: {
  readonly model: string;
  readonly helpers: ReadonlyArray<InboxHelper>;
}) {
  return (
    <ul
      aria-label="Agents"
      className="min-w-0 pl-6 text-xs text-muted-foreground @3xl:pl-0 @3xl:pt-0.5"
    >
      <li className="truncate">{formatModelSlugName(model)}</li>
      {helpers.slice(0, HELPERS_SHOWN).map((helper) => (
        <li key={helper.id} className="flex min-w-0 items-center gap-1.5">
          <InboxStateIcon state="working" className="size-3" />
          <span className="truncate">{helper.title}</span>
        </li>
      ))}
      {helpers.length > HELPERS_SHOWN ? <li>{helpers.length - HELPERS_SHOWN} more</li> : null}
    </ul>
  );
}

// A toast is a dialog too, but it leaves the page usable.
const OPEN_OVERLAY =
  '[data-wb-calm-overlay][data-open], [role="dialog"]:not([data-slot="toast-viewport"] *), [role="alertdialog"], [role="menu"]';
const OWN_ARROW_KEYS =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="listbox"], [role="combobox"], [role="tablist"], [role="separator"]';

/** J and K, or the arrows, move focus between rows; Enter then follows the focused link. */
function useInboxKeys(listRef: { readonly current: HTMLElement | null }) {
  const active = useWorkbenchStore((state) => state.mode === "thread");
  // A row that changes group is a new element, which drops focus; its key finds it again.
  const lastRowKeyRef = useRef<string | null>(place.rowKey);
  // A press on empty space leaves the row: if it goes away later, focus stays where it is.
  const hasLeftRowRef = useRef(false);
  useReturnToPlace(listRef);
  useFocusAfterRemoval(listRef, lastRowKeyRef, hasLeftRowRef);
  useEffect(() => {
    if (!active) return;
    const onFocusIn = (event: FocusEvent) => {
      const row = event.target instanceof Element ? event.target.closest("[data-inbox-row]") : null;
      if (!row) return;
      lastRowKeyRef.current = row.getAttribute("data-inbox-row");
      place.rowKey = lastRowKeyRef.current;
      hasLeftRowRef.current = false;
    };
    const onPointerDown = (event: PointerEvent) => {
      // Pressing the row that already has focus raises no focusin.
      const onRow = event.target instanceof Element && event.target.closest("[data-inbox-row]");
      if (!onRow && !document.querySelector(OPEN_OVERLAY)) hasLeftRowRef.current = true;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey) return;
      if (event.altKey || event.shiftKey) return;
      const step =
        event.key === "j" || event.key === "ArrowDown"
          ? 1
          : event.key === "k" || event.key === "ArrowUp"
            ? -1
            : 0;
      if (step === 0) return;
      if (event.target instanceof Element && event.target.closest(OWN_ARROW_KEYS)) return;
      if (document.querySelector(OPEN_OVERLAY)) return;
      const rows = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-inbox-row]") ?? [])];
      if (rows.length === 0) return;
      event.preventDefault();
      const focused = rows.findIndex((row) => row === document.activeElement);
      const current =
        focused >= 0
          ? focused
          : rows.findIndex((row) => row.getAttribute("data-inbox-row") === lastRowKeyRef.current);
      const next = current < 0 ? (step > 0 ? 0 : rows.length - 1) : current + step;
      const target = rows[Math.max(0, Math.min(next, rows.length - 1))];
      target?.focus({ preventScroll: true });
      target?.closest("li")?.scrollIntoView({ block: "nearest" });
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("focusin", onFocusIn);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [active, listRef]);
}
