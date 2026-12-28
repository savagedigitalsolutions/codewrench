import {
  describeSessionStatus,
  type SessionStatus,
} from "@t3tools/client-runtime/state/session-status";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { ChevronDownIcon, EllipsisIcon, GlobeIcon } from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { isTrailingDoubleClick } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { HelperQuestionLink } from "./QuestionLink";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { toastManager } from "../ui/toast";
import { useThreadActionMenu } from "~/hooks/useThreadActionMenu";
import { readLocalApi } from "~/localApi";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProjectFavicon } from "../ProjectFavicon";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { cn } from "~/lib/utils";
import { Popover, PopoverPopup } from "../ui/popover";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { SessionCredentials } from "../workbench/SessionCredentials";
import { useOpenBeside } from "../workbench/openBesideContext";
import {
  ThreadPaneCloseButton,
  ThreadPaneMenuItems,
  useThreadPaneChrome,
} from "../workbench/ThreadPaneChrome";
import {
  SessionPurposePreview,
  WorkbenchSessionContext,
  WorkbenchSessionIdentity,
} from "../workbench/WorkbenchActivity";

interface ChatHeaderProps {
  sessionStatus?: SessionStatus;
  agentsOpen?: boolean;
  onOpenAgents?: () => void;
  activeThreadEnvironmentId: EnvironmentId;
  activeThreadId: ThreadId;
  activeThreadTitle: string;
  /** Drafts have no server thread yet, so the title carries no action menu. */
  isServerThread: boolean;
  activeProject: EnvironmentProject | null;
  rightPanelOpen: boolean;
  /** Context window used, 0..100, for the session chips that follow the breadcrumb. */
  contextPercent?: number | null;
  onNewThreadInProject: () => void;
  onOpenProjectSettings?: (() => void) | undefined;
  /** Set while the floating browser preview is closed but the agent's browser is still open. */
  onShowBrowser?: (() => void) | undefined;
}

/**
 * Rename commit rule shared with the sidebar's inline rename: trim, reject
 * empty (the caller toasts), and skip the mutation when nothing changed.
 */
export function resolveRenameCommit(input: {
  readonly title: string;
  readonly originalTitle: string;
}): { action: "commit"; title: string } | { action: "reject-empty" } | { action: "noop" } {
  const trimmed = input.title.trim();
  if (trimmed.length === 0) return { action: "reject-empty" };
  if (trimmed === input.originalTitle) return { action: "noop" };
  return { action: "commit", title: trimmed };
}

// How long a click on the thread title waits before opening the action menu,
// so a double-click-to-rename can cancel it first. Only the native desktop
// menu needs this: it swallows input while open, so the wait must cover the
// OS double-click interval. The browser fallback menu keeps seeing DOM
// events (the second click dismisses it and dblclick still fires), so it
// opens immediately.
const TITLE_MENU_OPEN_DELAY_MS = 500;
/** The timeline shows how long a quiet run has been quiet, so the header never repeats the number. */
export function headerStatusLabel(status: SessionStatus): string {
  return status.quietMinutes !== undefined ? "No recent activity" : describeSessionStatus(status);
}
export const ChatHeader = memo(function ChatHeader({
  activeThreadEnvironmentId,
  activeThreadId,
  activeThreadTitle,
  isServerThread,
  activeProject,
  rightPanelOpen,
  contextPercent = null,
  onNewThreadInProject,
  onOpenProjectSettings,
  onShowBrowser,
  sessionStatus,
  agentsOpen = false,
  onOpenAgents,
}: ChatHeaderProps) {
  const activeProjectName = activeProject?.title;
  const activeProjectCwd = activeProject?.workspaceRoot ?? null;
  const activeThreadRef = useMemo(
    () => scopeThreadRef(activeThreadEnvironmentId, activeThreadId),
    [activeThreadEnvironmentId, activeThreadId],
  );
  const updateThreadMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  // Inline rename, keyed by thread: navigating away drops an in-progress
  // rename instead of committing stale text. Cleared on thread change (not
  // just hidden) so returning to the thread doesn't revive the old draft.
  const [renaming, setRenaming] = useState<{
    threadId: ThreadId;
    environmentId: EnvironmentId;
    title: string;
  } | null>(null);
  if (
    renaming !== null &&
    (renaming.threadId !== activeThreadId || renaming.environmentId !== activeThreadEnvironmentId)
  ) {
    setRenaming(null);
  }
  const renamingTitle = renaming?.threadId === activeThreadId ? renaming.title : null;
  const renameCommittedRef = useRef(false);
  const startRename = useCallback(() => {
    renameCommittedRef.current = false;
    setRenaming({
      threadId: activeThreadId,
      environmentId: activeThreadEnvironmentId,
      title: activeThreadTitle,
    });
  }, [activeThreadEnvironmentId, activeThreadId, activeThreadTitle]);
  const commitRename = useCallback(
    (title: string) => {
      setRenaming(null);
      const resolution = resolveRenameCommit({ title, originalTitle: activeThreadTitle });
      if (resolution.action === "reject-empty") {
        toastManager.add({ type: "warning", title: "Thread title cannot be empty" });
        return;
      }
      if (resolution.action === "noop") return;
      void updateThreadMetadata({
        environmentId: activeThreadEnvironmentId,
        input: { threadId: activeThreadId, title: resolution.title },
      }).then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: "Failed to rename thread",
            description: error instanceof Error ? error.message : "An error occurred.",
          });
        }
      });
    },
    [activeThreadEnvironmentId, activeThreadId, activeThreadTitle, updateThreadMetadata],
  );
  // The session summary opens under the title, from the title's menu. Keyed by thread so
  // navigating away closes it.
  const threadKey = `${activeThreadEnvironmentId}:${activeThreadId}`;
  const [summaryFor, setSummaryFor] = useState<string | null>(null);
  const summaryOpen = summaryFor === threadKey;
  const showSummary = useCallback(() => setSummaryFor(threadKey), [threadKey]);
  const pane = useThreadPaneChrome();
  const { openMenu, closeMenu } = useThreadActionMenu({
    threadRef: isServerThread ? activeThreadRef : null,
    projectCwd: activeProjectCwd,
    onStartRename: startRename,
    onShowSummary: showSummary,
    onClosePane: pane?.close ?? undefined,
  });
  const openBeside = useOpenBeside();
  // A narrow split pane or phone keeps its row for the session title. The project name and the
  // status text give way, and so do the Agents and close buttons, which are also in the menus.
  const narrowHidden = pane ? "@max-[560px]/chat-header:hidden" : "@max-[720px]/chat-header:hidden";
  const titleButtonRef = useRef<HTMLButtonElement | null>(null);
  const titleMenuTimerRef = useRef<number | null>(null);
  const cancelPendingTitleMenu = useCallback(() => {
    if (titleMenuTimerRef.current === null) return;
    clearTimeout(titleMenuTimerRef.current);
    titleMenuTimerRef.current = null;
  }, []);
  // Drop a pending menu-open when the thread changes or the header unmounts,
  // so it can never fire for a thread the user already left.
  useEffect(
    () => () => {
      cancelPendingTitleMenu();
    },
    [activeThreadEnvironmentId, activeThreadId, cancelPendingTitleMenu],
  );
  const openTitleMenuNow = useCallback(() => {
    cancelPendingTitleMenu();
    const rect = titleButtonRef.current?.getBoundingClientRect();
    if (!rect) return;
    openMenu({ x: rect.left, y: rect.bottom + 4 });
  }, [cancelPendingTitleMenu, openMenu]);
  const openMenuFromTitle = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
      // The trailing click of a double-click belongs to rename, not the menu.
      if (isTrailingDoubleClick(event.detail)) return;
      // Keyboard activation and the explicit chevron affordance can never be
      // the first half of a double-click, so they open without waiting.
      const clickedChevron =
        (event.target as HTMLElement).closest("[data-thread-title-chevron]") !== null;
      if (event.detail === 0 || clickedChevron || window.desktopBridge === undefined) {
        openTitleMenuNow();
        return;
      }
      // Stay pending long enough for dblclick to cancel the open before the
      // native menu appears and swallows the second click.
      cancelPendingTitleMenu();
      titleMenuTimerRef.current = window.setTimeout(() => {
        titleMenuTimerRef.current = null;
        openTitleMenuNow();
      }, TITLE_MENU_OPEN_DELAY_MS);
    },
    [cancelPendingTitleMenu, openTitleMenuNow],
  );
  const handleTitleDoubleClick = useCallback(
    (event: ReactMouseEvent) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      // The chevron is the explicit menu affordance; only the title text renames.
      if ((event.target as HTMLElement).closest("[data-thread-title-chevron]") !== null) return;
      cancelPendingTitleMenu();
      closeMenu();
      startRename();
    },
    [cancelPendingTitleMenu, closeMenu, startRename],
  );
  const handleHeaderContextMenu = useCallback(
    (event: ReactMouseEvent) => {
      if (renamingTitle !== null) return;
      if (!isServerThread && onOpenProjectSettings === undefined) return;
      cancelPendingTitleMenu();
      event.preventDefault();
      if (!isServerThread) {
        const api = readLocalApi();
        if (!api) return;
        void api.contextMenu
          .show([{ id: "project-settings", label: "Project settings", icon: "settings" }], {
            x: event.clientX,
            y: event.clientY,
          })
          .then((action) => {
            if (action === "project-settings") onOpenProjectSettings?.();
          });
        return;
      }
      openMenu({ x: event.clientX, y: event.clientY });
    },
    [cancelPendingTitleMenu, isServerThread, onOpenProjectSettings, openMenu, renamingTitle],
  );
  const handleRenameKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter") {
        renameCommittedRef.current = true;
        commitRename(event.currentTarget.value);
      } else if (event.key === "Escape") {
        renameCommittedRef.current = true;
        setRenaming(null);
      }
    },
    [commitRename],
  );
  return (
    <div
      className={cn(
        // The container name lets the session chips drop to icons when this row is narrow.
        "@container/chat-header flex min-w-0 flex-1 items-center",
        pane ? "gap-2" : "gap-1.5 sm:gap-3",
        rightPanelOpen ? "pr-10" : "pr-24",
        pane && "cursor-grab",
      )}
      onContextMenu={handleHeaderContextMenu}
      // In a split view the whole row is the pane's handle: drag it onto another pane's edge.
      draggable={pane !== null && renamingTitle === null}
      onDragStart={pane?.dragStart}
      onDragEnd={pane?.dragEnd}
    >
      <WorkspaceBreadcrumb
        ariaLabel="Thread breadcrumb"
        className="min-w-24 shrink overflow-clip @max-[240px]/chat-header:min-w-16 [overflow-clip-margin:2px]"
      >
        {/* The project always leads the header: knowing which project a
            thread lives in is priority zero, and the thread title alone
            doesn't answer it. */}
        {activeProject ? (
          <>
            <WorkspaceBreadcrumbItem className="shrink">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label={`New thread in ${activeProjectName}`}
                      onClick={onNewThreadInProject}
                      className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                    />
                  }
                >
                  <ProjectFavicon project={activeProject} className="size-3.5" />
                  <WorkspaceBreadcrumbText className={cn("max-w-40", narrowHidden)}>
                    {activeProjectName}
                  </WorkspaceBreadcrumbText>
                </TooltipTrigger>
                <TooltipPopup side="top">New thread in {activeProjectName}</TooltipPopup>
              </Tooltip>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator className={narrowHidden}>
              <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbSeparator>
          </>
        ) : null}
        <WorkspaceBreadcrumbItem current className="min-w-10 flex-1">
          {renamingTitle !== null ? (
            <input
              autoFocus
              aria-label="Thread title"
              className="min-w-0 flex-1 rounded-sm bg-transparent text-sm font-medium text-foreground outline-none ring-1 ring-ring/50 focus:ring-ring"
              defaultValue={renamingTitle}
              onBlur={(event) => {
                if (renameCommittedRef.current) return;
                // Focus landing on a navigation button means the rename was
                // abandoned — discard it rather than persisting a half-draft.
                if (
                  event.relatedTarget instanceof HTMLElement &&
                  event.relatedTarget.closest("button")
                ) {
                  setRenaming(null);
                  return;
                }
                commitRename(event.currentTarget.value);
              }}
              onFocus={(event) => event.currentTarget.select()}
              onKeyDown={handleRenameKeyDown}
            />
          ) : isServerThread ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    ref={titleButtonRef}
                    type="button"
                    aria-label={`Thread actions for ${activeThreadTitle}`}
                    aria-haspopup="menu"
                    onClick={openMenuFromTitle}
                    onDoubleClick={handleTitleDoubleClick}
                    onBlur={cancelPendingTitleMenu}
                    className="group/thread-title inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-sm text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  />
                }
              >
                <h2 className="min-w-0">
                  <WorkspaceBreadcrumbText>{activeThreadTitle}</WorkspaceBreadcrumbText>
                </h2>
                <ChevronDownIcon
                  aria-hidden
                  data-thread-title-chevron
                  className="size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/thread-title:opacity-100 group-focus-visible/thread-title:opacity-100"
                />
              </TooltipTrigger>
              <TooltipPopup side="top">{activeThreadTitle}</TooltipPopup>
            </Tooltip>
          ) : (
            <Tooltip>
              <TooltipTrigger
                render={<h2 aria-label={activeThreadTitle} className="min-w-0 flex-1" />}
              >
                <WorkspaceBreadcrumbText>{activeThreadTitle}</WorkspaceBreadcrumbText>
              </TooltipTrigger>
              <TooltipPopup side="top">{activeThreadTitle}</TooltipPopup>
            </Tooltip>
          )}
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
      {/* Left to right: breadcrumb, machine and model chips, then the context button and Show
          Browser against the panel buttons. The title keeps its room as the chips go icon-only. */}
      {/* On a phone these would be bare icons whose tooltips need a mouse, so only the text stays,
          for screen readers. */}
      {/* The chips take only the room the title leaves: the composer repeats the model, nothing
          repeats the title. The basis keeps one icon per chip, so they can't slide under the
          status. */}
      <span className="flex min-w-12 max-w-max shrink-0 grow-[999] basis-12 items-center has-[[data-wb-session-identity]>:nth-child(3)]:basis-20 has-[[data-wb-session-bar]>button]:basis-20 @max-[320px]/chat-header:sr-only">
        <WorkbenchSessionIdentity
          environmentId={activeThreadEnvironmentId}
          threadId={activeThreadId}
        />
      </span>
      <div aria-hidden className="min-w-0 flex-1" />
      {sessionStatus?.needsInput ? (
        <HelperQuestionLink
          environmentId={activeThreadEnvironmentId}
          threadId={activeThreadId}
          label="Needs your input"
          className="min-w-12 max-w-64 text-xs text-muted-foreground @max-[320px]/chat-header:min-w-0"
        >
          <span
            role="status"
            className="min-w-12 max-w-64 truncate text-xs text-muted-foreground @max-[320px]/chat-header:min-w-0"
          >
            {describeSessionStatus(sessionStatus)}
          </span>
        </HelperQuestionLink>
      ) : sessionStatus ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                role="status"
                aria-label={headerStatusLabel(sessionStatus)}
                tabIndex={0}
                className={cn(
                  "min-w-12 max-w-64 truncate text-xs text-muted-foreground",
                  narrowHidden,
                )}
              />
            }
          >
            {headerStatusLabel(sessionStatus)}
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            {sessionStatus.kind === "idle"
              ? "No work is currently running"
              : sessionStatus.quietMinutes !== undefined
                ? "The agent has not reported anything for at least 5 minutes"
                : describeSessionStatus(sessionStatus)}
          </TooltipPopup>
        </Tooltip>
      ) : null}
      {onOpenAgents ? (
        <span className={cn("flex shrink-0", narrowHidden)}>
          <Button
            variant="ghost"
            size="xs"
            aria-expanded={agentsOpen}
            aria-label="Agents"
            onClick={onOpenAgents}
          >
            Agents
          </Button>
        </span>
      ) : null}
      <WorkbenchSessionContext
        environmentId={activeThreadEnvironmentId}
        threadId={activeThreadId}
        contextPercent={contextPercent}
      />
      {onShowBrowser ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button variant="ghost" size="xs" aria-label="Show Browser" onClick={onShowBrowser} />
            }
          >
            <GlobeIcon />
            <span className={narrowHidden}>Show Browser</span>
          </TooltipTrigger>
          <TooltipPopup side="bottom">Show the floating browser preview again</TooltipPopup>
        </Tooltip>
      ) : null}
      {isServerThread ? (
        <SessionCredentials
          key={threadKey}
          environmentId={activeThreadEnvironmentId}
          threadId={activeThreadId}
        />
      ) : null}
      {openBeside ? (
        <Menu>
          <MenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                aria-label="More session actions"
                title="More session actions"
              />
            }
          >
            <EllipsisIcon className="size-4" />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuSub>
              <MenuSubTrigger disabled={openBeside.choices.length === 0}>
                Open beside
              </MenuSubTrigger>
              <MenuSubPopup>
                {openBeside.choices.map((session) => (
                  <MenuItem
                    key={`${session.environmentId}:${session.threadId}`}
                    onClick={() => openBeside.open(session)}
                  >
                    <span className="max-w-64 truncate">{session.title || "Untitled session"}</span>
                  </MenuItem>
                ))}
              </MenuSubPopup>
            </MenuSub>
            {onOpenAgents ? (
              <MenuItem onClick={onOpenAgents}>{agentsOpen ? "Hide agents" : "Agents"}</MenuItem>
            ) : null}
            <ThreadPaneMenuItems />
          </MenuPopup>
        </Menu>
      ) : null}
      {/* Close stays in the menu above when the pane is too narrow for its own button. */}
      <span className={cn("flex shrink-0", narrowHidden)}>
        <ThreadPaneCloseButton />
      </span>
      <Popover open={summaryOpen} onOpenChange={(open) => setSummaryFor(open ? threadKey : null)}>
        <PopoverPopup width="md" align="start" anchor={titleButtonRef}>
          <SessionPurposePreview
            environmentId={activeThreadEnvironmentId}
            threadId={activeThreadId}
          />
        </PopoverPopup>
      </Popover>
    </div>
  );
});
