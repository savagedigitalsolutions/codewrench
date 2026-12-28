import { useAtomValue } from "@effect/atom-react";
import { Link, useLocation } from "@tanstack/react-router";
import { ChevronLeftIcon, InboxIcon } from "lucide-react";
import { useMemo, type ComponentProps } from "react";

import { shortcutLabelForCommand } from "../../keybindings";
import { useThreadShells } from "../../state/entities";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { SidebarNeedsYou } from "../sidebar/SidebarNeedsYou";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "../ui/sidebar";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import {
  openWorkbenchTab,
  WORKBENCH_TAB_COMMANDS,
  WORKBENCH_TAB_ITEMS,
} from "../workbench/workbenchTabs";
import { isCoveredByDecision } from "./inboxDecisions.logic";
import { useInboxDecisions } from "./useInboxDecisions";
import { useWorkspaceInbox } from "./useWorkspaceInbox";
import { inboxCoveredThreadKeys, inboxThreadKey, inboxWaitingCount } from "./workspaceInbox.logic";

/** How many sessions and decisions wait on the user. */
function useInboxWaiting() {
  const { decisions } = useInboxDecisions();
  return (
    inboxWaitingCount(useWorkspaceInbox().groups) +
    decisions.decide.length +
    decisions.issues.length
  );
}

/** The count beside "Inbox" wherever the sidebar that carries it is out of sight. */
export function InboxTabCount() {
  const waiting = useInboxWaiting();
  return waiting > 0 ? (
    <span className="text-muted-foreground tabular-nums">
      {waiting}
      <span className="sr-only"> waiting on you</span>
    </span>
  ) : null;
}

/** A phone's way out of a session, where the tabs would leave no room for the session's own tools. */
export function PhoneInboxLink() {
  return (
    <Link to="/" data-wb-phone-inbox="">
      <ChevronLeftIcon aria-hidden size={18} />
      Inbox
      <InboxTabCount />
    </Link>
  );
}

/** The places beside the session list: the Inbox, with how much waits on the user, Agents and Code. */
export function SidebarWorkspaceLinks() {
  const waiting = useInboxWaiting();
  const { isMobile, setOpenMobile } = useSidebar();
  const setMode = useWorkbenchStore((state) => state.setMode);
  const mode = useWorkbenchStore((state) => state.mode);
  const pathname = useLocation({ select: (location) => location.pathname });
  const isActive = pathname === "/" && mode === "thread";
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton
          variant="strong"
          isActive={isActive}
          aria-current={isActive ? "page" : undefined}
          render={<Link to="/" />}
          onClick={() => {
            setMode("thread");
            if (isMobile) setOpenMobile(false);
          }}
        >
          <InboxIcon />
          <span className="flex-1 truncate">Inbox</span>
          {waiting > 0 ? (
            <span className="tabular-nums">
              {waiting}
              <span className="sr-only"> waiting on you</span>
            </span>
          ) : null}
        </SidebarMenuButton>
      </SidebarMenuItem>
      {WORKBENCH_TAB_ITEMS.filter((item) => item.mode !== "thread").map((item) => {
        // Usage covers Agents and Code without leaving them.
        const isOpen = mode === item.mode && pathname !== "/usage";
        const shortcut = shortcutLabelForCommand(keybindings, WORKBENCH_TAB_COMMANDS[item.mode]);
        return (
          <SidebarMenuItem key={item.mode}>
            <SidebarMenuButton
              variant="strong"
              isActive={isOpen}
              aria-current={isOpen ? "page" : undefined}
              title={shortcut ? `${item.label} (${shortcut})` : undefined}
              onClick={() => {
                openWorkbenchTab(item.mode);
                if (isMobile) setOpenMobile(false);
              }}
            >
              <item.Icon />
              <span className="flex-1 truncate">{item.label}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        );
      })}
    </SidebarMenu>
  );
}

/** Needs You without what the Inbox lists, leaving check-ins and helpers it does not cover. */
export function SidebarNeedsYouBesideInbox(
  props: Omit<ComponentProps<typeof SidebarNeedsYou>, "isListedElsewhere">,
) {
  const { groups } = useWorkspaceInbox();
  const { environmentId: directorEnvironmentId, decisions } = useInboxDecisions();
  const threads = useThreadShells();
  const covered = useMemo(() => inboxCoveredThreadKeys(groups, threads), [groups, threads]);
  return (
    <SidebarNeedsYou
      {...props}
      isListedElsewhere={({ environmentId, item }) =>
        (environmentId === directorEnvironmentId &&
          isCoveredByDecision(item, decisions.coveredRequestIds)) ||
        (item.threadId !== null &&
          item.checkInId === undefined &&
          covered.has(inboxThreadKey(environmentId, item.threadId)))
      }
    />
  );
}
