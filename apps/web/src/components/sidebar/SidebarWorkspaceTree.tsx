import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { ChevronRightIcon, GitBranchIcon, PlusIcon, UsersRoundIcon } from "lucide-react";
import { useMemo, type MouseEvent as ReactMouseEvent } from "react";

import { cn } from "../../lib/utils";
import { useThreadShells } from "../../state/entities";
import { useLiveEnvironmentIds } from "../../state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { InboxStateIcon } from "../inbox/InboxStateIcon";
import { SidebarWorkspaceLinks } from "../inbox/SidebarWorkspaceLinks";
import type { InboxHelper } from "../inbox/workspaceInbox.logic";
import { Button } from "../ui/button";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "../ui/sidebar";
import { codeWorkspaceKey, useWorkbenchStore } from "../workbench/workbenchStore";
import { openWorkbenchTab } from "../workbench/workbenchTabs";
import { sessionAgents } from "./workspaceTree.logic";

const AGENTS_SHOWN = 6;

/** Starting work, then the Inbox: the fixed top of the sidebar. */
export function SidebarWorkspaceActions({
  disabled,
  shortcutLabel,
  onNewSession,
  currentProject,
}: {
  readonly disabled: boolean;
  readonly shortcutLabel: string | null;
  readonly onNewSession: (event: ReactMouseEvent) => void;
  /** The project on screen, which a new team starts in. */
  readonly currentProject: {
    readonly environmentId: EnvironmentId;
    readonly projectId: string;
  } | null;
}) {
  const { isMobile, setOpenMobile } = useSidebar();
  const requestTeam = useWorkbenchStore((state) => state.requestCodeTeam);
  return (
    <div className="flex flex-col gap-1 pb-1">
      <Button
        variant="outline"
        className="w-full justify-start"
        disabled={disabled}
        title={`New Session${shortcutLabel ? ` (${shortcutLabel})` : ""}. Shift+Click Starts It in This Project.`}
        onClick={onNewSession}
      >
        <PlusIcon />
        New Session
      </Button>
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton
            variant="strong"
            onClick={() => {
              if (isMobile) setOpenMobile(false);
              openWorkbenchTab("code");
              requestTeam(
                currentProject &&
                  codeWorkspaceKey(currentProject.environmentId, currentProject.projectId),
              );
            }}
          >
            <UsersRoundIcon />
            <span>Launch Team</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
      <SidebarWorkspaceLinks />
    </div>
  );
}

export function SidebarComputerHeading({
  environmentId,
  label,
  machine,
  threadCount,
  hasAttention,
  isCollapsed,
  onToggle,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly threadCount: number;
  readonly hasAttention: boolean;
  readonly isCollapsed: boolean;
  readonly onToggle: () => void;
}) {
  const isOnline = useLiveEnvironmentIds().includes(environmentId);
  const showsDot = isCollapsed && hasAttention;
  return (
    <li role="row" data-testid="sidebar-computer" className="pt-3 first:pt-1">
      <div role="gridcell">
        <button
          type="button"
          aria-expanded={!isCollapsed}
          aria-label={`${label}, ${isOnline ? "Online" : "Offline"} (${threadCount})${showsDot ? ", Has Unread Updates" : ""}`}
          onClick={onToggle}
          className="flex min-h-7 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-10"
        >
          <EnvironmentMachineIcon kind={machine} aria-hidden className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{label}</span>
          {showsDot ? (
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-primary" />
          ) : null}
          <span className={cn("shrink-0", !isOnline && "text-warning-foreground")}>
            {isOnline ? "Online" : "Offline"}
          </span>
          <ChevronRightIcon
            aria-hidden
            className={cn("size-3 shrink-0", !isCollapsed && "rotate-90")}
          />
        </button>
      </div>
    </li>
  );
}

export function SidebarBranchLine({ branch }: { readonly branch: string }) {
  return (
    <span
      data-thread-branch=""
      className="flex min-w-0 items-center gap-1 font-mono text-2xs leading-tight font-normal text-sidebar-muted-foreground"
    >
      <GitBranchIcon aria-hidden className="size-3 shrink-0" />
      <span className="truncate">{branch}</span>
    </span>
  );
}

/** The agents of the open session, on the same background as its row. */
export function SidebarSessionAgents({
  session,
  helpers,
  activeThreadKey,
}: {
  readonly session: EnvironmentThreadShell;
  readonly helpers: ReadonlyArray<InboxHelper>;
  readonly activeThreadKey: string | null;
}) {
  const threads = useThreadShells();
  const { isMobile, setOpenMobile } = useSidebar();
  const setMode = useWorkbenchStore((state) => state.setMode);
  const agents = useMemo(
    () => sessionAgents(session, threads, helpers, activeThreadKey),
    [activeThreadKey, helpers, session, threads],
  );
  if (agents.length === 0) return null;
  // The open agent is always listed, however far down it is.
  const shown = agents.filter(({ isOpen }, index) => isOpen || index < AGENTS_SHOWN);
  return (
    <li role="row" data-testid="sidebar-session-agents" className="-mt-px">
      <div
        role="gridcell"
        className="rounded-b-md border border-t-0 border-sidebar-border bg-sidebar-row-active pt-1 pr-1 pb-1 pl-6"
      >
        <ul aria-label={`Agents for ${session.title}`}>
          {shown.map((agent) => {
            const { isOpen } = agent;
            const content = (
              <>
                {agent.state ? (
                  <InboxStateIcon state={agent.state} className="size-3" />
                ) : (
                  <span aria-hidden className="size-3 shrink-0" />
                )}
                <span className="min-w-0 flex-1 truncate">{agent.title}</span>
                {agent.model ? (
                  <span className="max-w-[45%] shrink-0 truncate text-sidebar-muted-foreground">
                    {agent.model}
                  </span>
                ) : null}
                {agent.state ? <span className="sr-only">{STATE_WORD[agent.state]}</span> : null}
              </>
            );
            const layout =
              "flex min-h-6 min-w-0 items-center gap-1.5 rounded-sm px-1.5 text-2xs text-sidebar-foreground pointer-coarse:min-h-10";
            return (
              <li key={agent.id}>
                {agent.threadId ? (
                  <Link
                    to="/$environmentId/$threadId"
                    params={buildThreadRouteParams(
                      scopeThreadRef(session.environmentId, agent.threadId),
                    )}
                    aria-current={isOpen ? "page" : undefined}
                    onClick={() => {
                      setMode("thread");
                      if (isMobile) setOpenMobile(false);
                    }}
                    className={cn(
                      layout,
                      "outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-ring",
                      isOpen && "font-semibold",
                    )}
                  >
                    {content}
                  </Link>
                ) : (
                  <span className={layout}>{content}</span>
                )}
              </li>
            );
          })}
          {agents.length > shown.length ? (
            <li className="px-1.5 text-2xs text-sidebar-muted-foreground">
              {agents.length - shown.length} more
            </li>
          ) : null}
        </ul>
      </div>
    </li>
  );
}

const STATE_WORD = {
  decide: "Needs you",
  issues: "Failed",
  working: "Working",
  paused: "Paused",
  finished: "Finished",
  stopped: "Stopped",
  later: "Put off",
} as const;
