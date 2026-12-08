import { useLocation } from "@tanstack/react-router";
import { isSidebarHopFocus } from "../sidebar/sidebarHopFocus";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { lazy, memo, Suspense, useEffect, useMemo, useState, useRef, type ReactNode } from "react";
import { ComposerHandleContext, type ComposerHandleRef } from "../../composerHandleContext";
import { useThreadShells } from "../../state/entities";
import { parseThreadPath, type RememberedThread } from "./tabMemory";
import { threadPaneKey, useWorkbenchStore } from "./workbenchStore";
import { OpenBesideContext, openBesideChoices } from "./openBesideContext";
import {
  activeGridPreset,
  applyGridPaneWidthPreset,
  applyGridRatioPreset,
  arrangeGrid,
  equalizeGrid,
  gridPresets,
  moveGridPane,
  reconcileGrid,
  type GridLayout,
} from "./workspaceLayout";
import { paneEdgeAt, ThreadPaneGrid } from "./ThreadPaneGrid";
import { Ellipsis } from "lucide-react";
import { Menu, MenuTrigger, MenuPopup, MenuItem } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { threadTabKey, type SessionTab } from "./threadTabs";
import {
  THREAD_CONTEXT_DROP_EVENT,
  threadContextDropPoint,
  threadContextDropTargetProps,
  useThreadContextDragging,
} from "../chat/threadContextDrag";
import { readRememberedThread } from "./tabMemory";

const ChatView = lazy(() => import("../ChatView"));
const LAYOUT_KEY = "threads:panes";

const LoadedSessionPane = memo(function LoadedSessionPane({
  environmentId,
  threadId,
}: RememberedThread) {
  const composerRef: ComposerHandleRef = useRef(null);
  return (
    <ComposerHandleContext value={composerRef}>
      <Suspense fallback={<p role="status">Loading session…</p>}>
        <ChatView
          environmentId={environmentId as EnvironmentId}
          threadId={threadId as ThreadId}
          routeKind="server"
          reserveTitleBarControlInset={false}
        />
      </Suspense>
    </ComposerHandleContext>
  );
});

/** Mount offscreen chats on first exposure, then retain them so rearranging never loses a draft. */
const SessionPane = memo(function SessionPane({
  environmentId,
  threadId,
  selected,
}: RememberedThread & { selected: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (seen || !host.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
      },
      { rootMargin: "200px" },
    );
    observer.observe(host.current);
    return () => observer.disconnect();
  }, [seen]);
  if (selected && !seen) setSeen(true);
  return (
    <div ref={host} className="flex min-h-0 min-w-0 flex-1">
      {seen || selected ? (
        <LoadedSessionPane environmentId={environmentId} threadId={threadId} />
      ) : (
        <p role="status">Loading session…</p>
      )}
    </div>
  );
});

/** Extra sessions share the server but keep independent composers and pane presentation. */
export function ThreadWorkspace({ children, active }: { children: ReactNode; active: boolean }) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const drafts = useComposerDraftStore((s) => s.draftThreadsByThreadKey);
  const draftId = pathname.startsWith("/draft/") ? decodeURIComponent(pathname.slice(7)) : null;
  const draft = draftId ? drafts[draftId] : null;
  const current: SessionTab | null = draft
    ? {
        environmentId: draft.promotedTo?.environmentId ?? draft.environmentId,
        threadId: draft.promotedTo?.threadId ?? draft.threadId,
        ...(!draft.promotedTo && draftId ? { draftId } : {}),
      }
    : parseThreadPath(pathname);
  const shells = useThreadShells();
  const panes = useWorkbenchStore((state) => state.threadPanes);
  const focusedKey = useWorkbenchStore((state) => state.activeThreadTab);
  const focusRequest = useWorkbenchStore((state) => state.threadPaneFocusRequest);
  const selectPane = useWorkbenchStore((state) => state.selectThreadPane);
  const setPanes = useWorkbenchStore((state) => state.setThreadPanes);
  const syncWorkspace = useWorkbenchStore((state) => state.syncThreadWorkspace);
  const legacyLayout = useWorkbenchStore((state) => state.layouts[LAYOUT_KEY]);
  const saved = useWorkbenchStore((state) => state.threadGridLayout);
  const save = useWorkbenchStore((state) => state.saveThreadGridLayout);
  const grid = useRef<HTMLDivElement>(null);
  const dragging = useThreadContextDragging();
  const [dropMessage, setDropMessage] = useState("");
  const sessions = shells.filter(
    (thread) =>
      thread.archivedAt === null &&
      thread.deletedAt === null &&
      thread.lineage.relationshipToParent !== "subagent",
  );
  const extras = panes.filter(
    (pane) =>
      sessions.some(
        (thread) => thread.environmentId === pane.environmentId && thread.id === pane.threadId,
      ) &&
      (!current || threadPaneKey(pane) !== threadPaneKey(current)),
  );
  const split = active && current !== null && extras.length > 0;
  const ids = ["primary", ...extras.map(threadPaneKey)];
  const layout = reconcileGrid(
    ids,
    saved ??
      (legacyLayout
        ? {
            rows:
              legacyLayout.direction === "vertical"
                ? legacyLayout.order.map((id) => [id])
                : [legacyLayout.order],
            weights: legacyLayout.weights,
          }
        : undefined),
    Infinity,
  );
  const currentTitle =
    sessions.find(
      (thread) => thread.id === current?.threadId && thread.environmentId === current.environmentId,
    )?.title || (draft ? "New session" : "Current session");
  const title = (pane: RememberedThread) =>
    sessions.find(
      (thread) => thread.id === pane.threadId && thread.environmentId === pane.environmentId,
    )?.title || "Session";
  const besideChoices = openBesideChoices(
    sessions,
    current ? { environmentId: current.environmentId, threadId: current.threadId } : null,
    panes,
  );
  // Every chat header reads this context and the shell list changes on each update, so the
  // value only changes when the offered sessions do.
  const besideChoicesKey = besideChoices
    .map((choice) => `${threadPaneKey(choice)}\u001f${choice.title}`)
    .join("\u001e");
  const [beside, setBeside] = useState({ key: besideChoicesKey, choices: besideChoices });
  if (beside.key !== besideChoicesKey) setBeside({ key: besideChoicesKey, choices: besideChoices });
  const openBeside = useMemo(
    () => ({
      choices: beside.choices,
      open: (thread: RememberedThread) =>
        setPanes([...useWorkbenchStore.getState().threadPanes, thread]),
    }),
    [beside.choices, setPanes],
  );
  const focusTargetAvailable =
    !!focusRequest &&
    ((current !== null && threadPaneKey(current) === focusRequest.key) ||
      extras.some((pane) => threadPaneKey(pane) === focusRequest.key));
  useEffect(() => {
    if (!active || !focusRequest || !focusTargetAvailable) return;
    const pane = [
      ...(grid.current?.querySelectorAll<HTMLElement>("[data-wb-thread-pane]") ?? []),
    ].find((element) => element.dataset.sessionKey === focusRequest.key && !element.hidden);
    pane?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    // Arrow keys hopping through the sidebar activate the pane but keep keyboard focus there.
    if (isSidebarHopFocus(document.activeElement)) return;
    pane?.focus({ preventScroll: true });
  }, [active, focusRequest, focusTargetAvailable]);
  const commit = (next: GridLayout) => save(next);
  useEffect(() => {
    const target = grid.current;
    if (!target || !active || !current) return;
    const onDrop = (event: Event) => {
      const value: unknown = (event as CustomEvent<unknown>).detail;
      if (!Array.isArray(value)) return;
      const point = threadContextDropPoint(event);
      const snap = point ? paneEdgeAt(target, point) : null;
      const currentKey = threadPaneKey(current);
      const existing = new Set([currentKey, ...extras.map(threadPaneKey)]);
      const additions: RememberedThread[] = [];
      // Grid ids of the dropped sessions that are (or will be) open, in the order dropped.
      const dropped: string[] = [];
      for (const item of value) {
        const thread = readRememberedThread(item);
        if (
          !thread ||
          !sessions.some(
            (s) => s.environmentId === thread.environmentId && s.id === thread.threadId,
          )
        )
          continue;
        const key = threadPaneKey(thread);
        const id = key === currentKey ? "primary" : key;
        if (!dropped.includes(id)) dropped.push(id);
        if (existing.has(key)) continue;
        existing.add(key);
        additions.push(thread);
      }
      const placed = snap ? dropped.filter((id) => id !== snap.id) : [];
      if (additions.length === 0 && placed.length === 0) {
        setDropMessage("That session is already open or is no longer available.");
        return;
      }
      setDropMessage("");
      if (additions.length > 0) setPanes([...extras, ...additions]);
      if (!snap || placed.length === 0) return;
      // Dropped on a pane's edge: the sessions snap in there, in the order dropped.
      let next = reconcileGrid([...ids, ...additions.map(threadPaneKey)], layout, Infinity);
      let anchor = snap.id;
      for (const id of placed) {
        next = moveGridPane(next, id, anchor, snap.edge);
        if (snap.edge === "right" || snap.edge === "bottom") anchor = id;
      }
      save(next);
    };
    target.addEventListener(THREAD_CONTEXT_DROP_EVENT, onDrop);
    return () => target.removeEventListener(THREAD_CONTEXT_DROP_EVENT, onDrop);
  }, [active, current, extras, sessions, setPanes, grid, ids, layout, save]);
  const currentEnvironmentId = current?.environmentId;
  const currentThreadId = current?.threadId;
  const currentDraftId = current?.draftId;
  useEffect(() => {
    if (!active || !currentEnvironmentId || !currentThreadId) return;
    const target = {
      environmentId: currentEnvironmentId,
      threadId: currentThreadId,
      ...(currentDraftId ? { draftId: currentDraftId } : {}),
    };
    const state = useWorkbenchStore.getState();
    const previous = state.threadTabs.find((tab) => threadTabKey(tab) === state.primaryThreadTab);
    if (previous?.draftId && threadTabKey(previous) === threadTabKey(target) && !currentDraftId) {
      useComposerDraftStore.getState().releaseDraftSessionTab(previous.draftId as DraftId);
    }
    syncWorkspace(target);
  }, [active, currentEnvironmentId, currentThreadId, currentDraftId, syncWorkspace]);
  const focusedPaneId =
    current && focusedKey === threadPaneKey(current)
      ? "primary"
      : extras.some((pane) => threadPaneKey(pane) === focusedKey)
        ? focusedKey
        : "primary";
  const activeSizePreset = split ? activeGridPreset(layout, focusedPaneId) : null;
  return (
    <OpenBesideContext value={openBeside}>
      <div data-wb-thread-workspace="">
        {active && split && (
          <div data-wb-thread-toolbar="">
            <div data-wb-thread-presets="" role="group" aria-label="Pane size presets">
              {(
                [
                  {
                    id: "equal",
                    label: "Equal",
                    tip: "Auto-resize all panes equally",
                    apply: () => commit(equalizeGrid(layout)),
                  },
                  {
                    id: "60-40",
                    label: "60/40",
                    tip: "Focus active pane (60 / 40)",
                    apply: () => commit(applyGridRatioPreset(layout, 0.6, focusedPaneId)),
                  },
                  {
                    id: "70-30",
                    label: "70/30",
                    tip: "Wide focus on active pane (70 / 30)",
                    apply: () => commit(applyGridRatioPreset(layout, 0.7, focusedPaneId)),
                  },
                  {
                    id: "40pct",
                    label: "40%",
                    tip: "Snap every pane to 40% width (scrolls horizontally with 3+ panes)",
                    apply: () => commit(applyGridPaneWidthPreset(layout, 40)),
                  },
                ] as const
              ).map((preset) => (
                <Tooltip key={preset.id}>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        data-active={activeSizePreset === preset.id ? "true" : undefined}
                        aria-pressed={activeSizePreset === preset.id}
                        onClick={preset.apply}
                      />
                    }
                  >
                    {preset.label}
                  </TooltipTrigger>
                  <TooltipPopup side="bottom">{preset.tip}</TooltipPopup>
                </Tooltip>
              ))}
            </div>
            <Menu>
              <MenuTrigger aria-label="Session view actions">
                <Ellipsis size={16} />
              </MenuTrigger>
              <MenuPopup align="end">
                {gridPresets.map((preset) => (
                  <MenuItem key={preset} onClick={() => commit(arrangeGrid(layout, preset))}>
                    {{ tile: "Tile", columns: "Columns", rows: "Rows", pairs: "Pairs" }[preset]}
                  </MenuItem>
                ))}
                <MenuItem onClick={() => commit(equalizeGrid(layout))}>Equal sizes</MenuItem>
                {panes.length > 0 && (
                  <MenuItem onClick={() => setPanes([])}>Return to single session</MenuItem>
                )}
              </MenuPopup>
            </Menu>
          </div>
        )}
        {active && dropMessage && (
          <p role="status" className="px-3 py-1 text-sm text-muted-foreground">
            {dropMessage}
          </p>
        )}
        <div
          {...(active && current ? threadContextDropTargetProps() : {})}
          ref={grid}
          data-wb-thread-grid=""
          data-split={split ? "true" : undefined}
        >
          {active && current && dragging && (
            <div data-wb-thread-split-hint="" role="status">
              Drop to open beside, or on a pane's edge to place it there
            </div>
          )}
          <ThreadPaneGrid
            active={active}
            layout={layout}
            onLayout={commit}
            panes={[
              {
                id: "primary",
                sessionKey: current ? threadPaneKey(current) : undefined,
                title: currentTitle,
                focused: !!current && focusedKey === threadPaneKey(current),
                onFocus: () => {
                  if (current) selectPane(current);
                },
                content: children,
              },
              ...extras.map((pane) => ({
                id: threadPaneKey(pane),
                sessionKey: threadPaneKey(pane),
                title: title(pane),
                focused: focusedKey === threadPaneKey(pane),
                onFocus: () => selectPane(pane),
                onClose: () =>
                  setPanes(panes.filter((other) => threadPaneKey(other) !== threadPaneKey(pane))),
                content: (
                  <SessionPane
                    environmentId={pane.environmentId}
                    threadId={pane.threadId}
                    selected={focusedKey === threadPaneKey(pane)}
                  />
                ),
              })),
            ]}
          />
        </div>
      </div>
    </OpenBesideContext>
  );
}
