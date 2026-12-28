/* oxlint-disable shadcn/no-unknown-classes -- The Calm Inbox classes are defined in workbench.css. */
import { Check, Ellipsis, Inbox, ListChecks, MessagesSquare, Monitor, Users } from "lucide-react";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../ui/menu";
import type { AgentView } from "../workbenchStore";
import type { CalmInbox } from "./calmInbox.logic";

const tabs = [
  { view: "today", label: "Inbox", Icon: Inbox },
  { view: "work", label: "Work", Icon: ListChecks },
  { view: "team", label: "Team", Icon: Users },
] as const;

const tools = [
  { view: "sessions", label: "Sessions", Icon: MessagesSquare },
  { view: "computers", label: "Computers", Icon: Monitor },
] as const;

export function DirectorTabs({
  view,
  inbox,
  onSelect,
}: {
  view: AgentView;
  inbox: CalmInbox;
  onSelect: (view: AgentView) => void;
}) {
  const currentTool = tools.find((tool) => tool.view === view);
  return (
    <div data-wb-segmented="" role="group" aria-label="View">
      {tabs.map(({ view: tab, label, Icon }) => (
        <button type="button" key={tab} aria-pressed={view === tab} onClick={() => onSelect(tab)}>
          <Icon size={16} aria-hidden />
          {label}
          {tab === "today" && inbox.decisions.length > 0 && (
            <span data-wb-count="" className="calm-tab-count">
              {inbox.decisions.length}
              <span className="sr-only"> Need You</span>
            </span>
          )}
        </button>
      ))}
      <Menu>
        <MenuTrigger
          render={(props, state) => <button {...props} aria-expanded={state.open} />}
          aria-current={currentTool ? "true" : undefined}
          aria-label={currentTool ? `Tools, ${currentTool.label}` : undefined}
        >
          <Ellipsis size={16} aria-hidden />
          Tools
        </MenuTrigger>
        <MenuPopup align="end">
          {tools.map(({ view: tool, label, Icon }) => (
            <MenuItem
              key={tool}
              data-wb-director-tool=""
              aria-current={view === tool ? "page" : undefined}
              onClick={() => onSelect(tool)}
            >
              <Icon aria-hidden />
              {label}
              {view === tool && <Check className="ml-auto" aria-hidden />}
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    </div>
  );
}
