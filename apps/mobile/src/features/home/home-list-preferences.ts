import {
  DEFAULT_SIDEBAR_PROJECT_SORT_ORDER,
  type SidebarProjectSortOrder,
} from "@t3tools/contracts";

import type { HomeProjectSortOrder } from "./homeThreadList";

export function defaultHomeProjectSortOrder(): HomeProjectSortOrder {
  return DEFAULT_SIDEBAR_PROJECT_SORT_ORDER === "manual"
    ? "updated_at"
    : DEFAULT_SIDEBAR_PROJECT_SORT_ORDER;
}

/**
 * Resolve the effective Hide automation toggle for Mobile.
 * Uses the server-synced preference when a capable server has stored one,
 * otherwise falls back to this device's saved preference (default: true).
 */
export function resolveHomeHideAutomation(
  sharedHideAutomation: boolean | undefined,
  localHideAutomation: boolean | undefined,
): boolean {
  return sharedHideAutomation !== undefined ? sharedHideAutomation : localHideAutomation !== false;
}

/**
 * Resolve the effective project sort order for Mobile.
 * Uses the server-synced preference when supported and compatible with Mobile
 * ("updated_at" | "created_at"); falls back to the local choice when unset or
 * when Desktop is using "manual" ordering.
 */
export function resolveHomeProjectSortOrder(
  sharedProjectSortOrder: SidebarProjectSortOrder | undefined,
  localProjectSortOrder: HomeProjectSortOrder | undefined,
): HomeProjectSortOrder {
  if (sharedProjectSortOrder === "updated_at" || sharedProjectSortOrder === "created_at") {
    return sharedProjectSortOrder;
  }
  return localProjectSortOrder ?? defaultHomeProjectSortOrder();
}
