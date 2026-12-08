import {
  THREAD_FILTER_CHOICES,
  type ThreadAttentionFilter,
} from "@t3tools/client-runtime/state/thread-attention";
export const SIDEBAR_THREAD_STATUS_FILTERS = THREAD_FILTER_CHOICES.map((choice) => choice.value);
export type SidebarThreadStatusFilter = ThreadAttentionFilter | "needs-me";
export const SIDEBAR_THREAD_STATUS_FILTER_LABELS = Object.fromEntries([
  ...THREAD_FILTER_CHOICES.map((choice) => [choice.value, choice.title]),
  ["needs-me", "Needs Input"],
]) as Record<SidebarThreadStatusFilter, string>;
