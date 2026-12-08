import type { SidebarThreadOrder } from "@t3tools/contracts/settings";
import { ArrowDownUpIcon } from "lucide-react";
import { Button } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuTrigger,
  MenuPopup,
  MenuItem,
  MenuSeparator,
} from "../ui/menu";

const SIDEBAR_THREAD_ORDER_LABELS: Record<SidebarThreadOrder, string> = {
  attention: "Needs Attention",
  recent: "Last Updated",
  manual: "My Order",
};

/** Sidebar header control: sort by what needs the user, by last update, or the user's own order. */
export function SidebarThreadOrderMenu({
  value,
  onChange,
  hideAutomation,
  onHideAutomationChange,
}: {
  readonly value: SidebarThreadOrder;
  readonly onChange: (order: SidebarThreadOrder) => void;
  readonly hideAutomation: boolean;
  readonly onHideAutomationChange: (hide: boolean) => void;
}) {
  return (
    <Menu>
      <MenuTrigger
        render={<Button variant="ghost" size="sm" />}
        aria-label={`Sort threads: ${SIDEBAR_THREAD_ORDER_LABELS[value]}`}
        title={`Sort: ${SIDEBAR_THREAD_ORDER_LABELS[value]}`}
      >
        <ArrowDownUpIcon size={14} />
      </MenuTrigger>
      <MenuPopup align="start">
        {(["attention", "recent", "manual"] as const).map((order) => (
          <MenuItem key={order} onClick={() => onChange(order)}>
            <span>
              {value === order ? "✓ " : ""}
              {SIDEBAR_THREAD_ORDER_LABELS[order]}
            </span>
          </MenuItem>
        ))}
        <MenuSeparator />
        <p className="max-w-60 px-2 py-1.5 text-muted-foreground text-xs">
          Drag a thread, or press Alt+↑ or Alt+↓ on it, to place it. Pinned threads stay on top.
        </p>
        <MenuSeparator />
        <MenuCheckboxItem checked={hideAutomation} onCheckedChange={onHideAutomationChange}>
          Hide Automation
        </MenuCheckboxItem>
        <p className="max-w-60 px-2 py-1.5 text-muted-foreground text-xs">
          Scheduled and Director threads show when they need you, and under the Automation filter.
        </p>
      </MenuPopup>
    </Menu>
  );
}
