/* oxlint-disable shadcn/no-unknown-classes -- The Calm Inbox classes are defined in workbench.css. */
import { ListChecks, MessagesSquare, Monitor, Sun, Users } from "lucide-react";
import type { AgentView } from "../workbenchStore";
import type { CalmInbox } from "./calmInbox.logic";

const tabs = [
  { view: "today", label: "Today", Icon: Sun },
  { view: "sessions", label: "Sessions", Icon: MessagesSquare },
  { view: "team", label: "Team", Icon: Users },
  { view: "work", label: "Work", Icon: ListChecks },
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
    </div>
  );
}
