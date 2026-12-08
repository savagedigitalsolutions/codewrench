import { ListFilterIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Menu, MenuTrigger, MenuPopup, MenuItem, MenuSeparator } from "../ui/menu";
import {
  SIDEBAR_THREAD_STATUS_FILTERS,
  SIDEBAR_THREAD_STATUS_FILTER_LABELS,
  type SidebarThreadStatusFilter,
} from "./threadStatusFilterTypes";
export function SidebarThreadStatusChips({
  value,
  counts,
  onChange,
  scopeCount = 0,
  onClear,
}: {
  readonly value: SidebarThreadStatusFilter;
  readonly counts: Readonly<Record<SidebarThreadStatusFilter, number>>;
  readonly onChange: (filter: SidebarThreadStatusFilter) => void;
  readonly scopeCount?: number;
  readonly onClear?: () => void;
}) {
  const count = Number(value !== "all") + scopeCount;
  return (
    <Menu>
      <MenuTrigger
        render={<Button variant="ghost" size="sm" />}
        aria-label={`Filter threads${count ? ` (${count} active)` : ""}`}
      >
        <ListFilterIcon size={14} /> Filter{count ? ` (${count})` : ""}
      </MenuTrigger>
      <MenuPopup align="start">
        {SIDEBAR_THREAD_STATUS_FILTERS.map((filter) => (
          <MenuItem key={filter} onClick={() => onChange(filter)}>
            <span>
              {value === filter ? "✓ " : ""}
              {SIDEBAR_THREAD_STATUS_FILTER_LABELS[filter]}
            </span>
            <span className="ml-auto tabular-nums">{counts[filter]}</span>
          </MenuItem>
        ))}
        <MenuSeparator />
        <MenuItem
          disabled={count === 0}
          onClick={() => {
            onChange("all");
            onClear?.();
          }}
        >
          Clear Filters
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
