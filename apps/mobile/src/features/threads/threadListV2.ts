import {
  countThreadsByAttentionFilter,
  hiddenAsAutomation,
  isThreadActivelyShelvedAsSettled,
  matchesThreadAttentionFilter,
  normalizeThreadAttentionFilter,
  sortThreadsByAttention,
  sortThreadsByLastUpdate,
  type ThreadAttentionFilter,
} from "@t3tools/client-runtime/state/thread-attention";
import { threadIsUnread } from "@t3tools/client-runtime/state/thread-read";
import { isDirectorPlannerThread, isDirectorWorkerThread } from "@t3tools/contracts";
import { scoreTextSearchMatch, tokenizeSearchQuery } from "@t3tools/shared/searchQuery";
import { threadPullRequestSearchTerms } from "@t3tools/shared/threadPullRequests";
import {
  canSnooze,
  effectiveSnoozed,
  hasQueuedTurnStart,
  QUEUED_TURN_START_GRACE_MS,
  resolveSnoozePresets,
  snoozeWakeLabel,
} from "@t3tools/client-runtime/state/thread-settled";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  threadRuntimeIsActive,
  resolveThreadProviderStack,
  resolveThreadWorkingStartedAt,
} from "@t3tools/client-runtime/state/models";
import { oneLineResult } from "@t3tools/client-runtime/state/thread-row-summary";
import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import {
  sortActiveThreadsByOrderKey,
  resolveSettledThreadTimestamp,
  sortPinnedThreadsByOrderKey,
  sortSettledThreads,
} from "@t3tools/client-runtime/state/thread-sort";
import type {
  EnvironmentId,
  OrchestrationV2SettledCountsByProject,
  ProjectId,
} from "@t3tools/contracts";
import type { SidebarThreadOrder } from "@t3tools/contracts/settings";

import type { ThreadListProvider } from "../../state/thread-list-environments";
import type { ThreadMoveAvailability } from "./threadOrder";

import { matchesSessionFilter, type SessionFilter } from "../../lib/sessionFilter";
import { relativeTime } from "../../lib/time";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";

import {
  applyPendingThreadOrder,
  reconcilePendingThreadOrder,
  type PendingThreadOrder,
} from "./threadOrder";

export { snoozeWakeLabel };

/**
 * Provider drivers for a row's trailing icon stack, back to front. Instances
 * missing from the environment's config are skipped, and an unresolved
 * current provider yields nothing so the row never draws a stale stack.
 */
export function resolveThreadListV2ProviderDrivers(
  thread: Pick<EnvironmentThreadShell, "providerInstanceHistory" | "modelSelection" | "runtime">,
  providers: ReadonlyArray<ThreadListProvider> | undefined,
): ReadonlyArray<string> {
  if (providers === undefined) return [];
  const stack = resolveThreadProviderStack(thread);
  const drivers = stack.flatMap((instanceId) => {
    const driver = providers.find((provider) => provider.instanceId === instanceId)?.driver;
    return driver === undefined ? [] : [driver];
  });
  const currentDriver = providers.find(
    (provider) => provider.instanceId === stack[stack.length - 1],
  )?.driver;
  return currentDriver === undefined ? [] : drivers;
}

/**
 * Thread List v2 model, ported from the web sidebar v2
 * (apps/web/src/components/Sidebar.logic.ts + SidebarV2.tsx).
 *
 * Six visual states. Color distinguishes approval, input, active work, and
 * failures. Ready is the unlabeled resting state; waiting (runtime status "idle") is the agent
 * parked on open background tasks, grey like working rather than a false Done.
 * The orchestrator v2 presentation bridge parks runtime at idle when the
 * post-settlement background roster is nonempty.
 */
export type ThreadListV2Status =
  | "approval"
  | "input"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";
export type ThreadListV2SwipeAction = "archive" | "settle" | "unsettle" | "snooze" | "unsnooze";

export function resolveThreadListV2SnoozeMenuSelection(input: {
  readonly event: string;
  readonly displayedPresets: ReadonlyArray<SnoozePreset>;
  readonly now: Date;
}):
  | { readonly _tag: "selected"; readonly preset: SnoozePreset }
  | { readonly _tag: "expired" }
  | { readonly _tag: "not-snooze" } {
  if (!input.event.startsWith("snooze:")) return { _tag: "not-snooze" };

  const currentPreset = resolveSnoozePresets(input.now).find(
    (candidate) => input.event === `snooze:${candidate.id}`,
  );
  if (currentPreset) return { _tag: "selected", preset: currentPreset };

  const displayedPreset = input.displayedPresets.find(
    (candidate) => input.event === `snooze:${candidate.id}`,
  );
  if (displayedPreset && Date.parse(displayedPreset.snoozedUntil) > input.now.getTime()) {
    return { _tag: "selected", preset: displayedPreset };
  }
  return { _tag: "expired" };
}

export function resolveThreadListV2SwipeActions(input: {
  readonly variant: "card" | "slim";
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozable: boolean;
  /** Row is on the snoozed shelf. */
  readonly snoozed?: boolean;
}): {
  readonly primary: Exclude<ThreadListV2SwipeAction, "snooze">;
  readonly secondary: "snooze" | null;
} {
  if (input.snoozed === true) {
    return { primary: "unsnooze", secondary: null };
  }
  const primary = input.settlementSupported
    ? input.variant === "slim"
      ? "unsettle"
      : "settle"
    : "archive";
  return {
    primary,
    secondary: input.snoozeSupported && input.snoozable ? "snooze" : null,
  };
}

/**
 * The point at which a queued-turn snooze guard expires on its own. Rows arm
 * a one-shot timer for this boundary so Snooze appears without waiting for an
 * unrelated render. User-blocked threads return null because only fresh
 * server data can make them snoozable.
 */
export function resolveThreadListV2SnoozeGateExpiryMs(
  thread: Pick<
    EnvironmentThreadShell,
    "hasPendingApprovals" | "hasPendingUserInput" | "latestRun" | "latestUserMessageAt" | "runtime"
  >,
  options: { readonly now: string },
): number | null {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) return null;
  if (!hasQueuedTurnStart(thread, options)) return null;
  const messageAtMs = Date.parse(thread.latestUserMessageAt ?? "");
  if (Number.isNaN(messageAtMs)) return null;
  return messageAtMs + QUEUED_TURN_START_GRACE_MS;
}

// Settled-tail paging: recent history is the common lookup; the deep tail
// stays behind an explicit Show more. Shared by the compact Home list and
// the iPad sidebar so both page identically.
export const THREAD_LIST_V2_SETTLED_INITIAL_COUNT = 10;
export const THREAD_LIST_V2_SETTLED_PAGE_COUNT = 25;

/**
 * Completed-but-not-yet-seen, mirroring the web sidebar's
 * hasUnseenCompletion. The visited watermark is server state
 * (thread.lastVisitedAt), so the marker agrees across web and mobile.
 * Never-visited threads count as read — a fresh environment must not light
 * up its whole history — and pre-tracking servers (field absent) never
 * report unread.
 */
export function threadHasUnseenCompletion(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "lastVisitedAt" | "manualUnreadAt">,
): boolean {
  return threadIsUnread(thread);
}

export function resolveThreadListV2Status(
  thread: Pick<EnvironmentThreadShell, "hasPendingApprovals" | "hasPendingUserInput" | "runtime">,
): ThreadListV2Status {
  if (thread.hasPendingApprovals) {
    return "approval";
  }
  if (thread.hasPendingUserInput) {
    return "input";
  }
  if (
    thread.runtime !== null &&
    ["preparing", "queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return "ready";
}

/** NaN-safe Date.parse for sort comparators: a malformed timestamp must not
    poison the whole ordering, so it sinks to the epoch instead. */
function parseTimestampMs(isoDate: string): number {
  const parsed = Date.parse(isoDate);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** The active order shared by web and native: new/reopened rows, then the
    saved arrangement. Activity does not move a thread. */
export function sortThreadsForListV2<
  T extends {
    readonly id: string;
    readonly createdAt: string;
    readonly unsettledAt?: string | null | undefined;
    readonly activeOrderKey?: string | null | undefined;
    readonly environmentId?: string | undefined;
  },
>(threads: readonly T[]): T[] {
  return sortActiveThreadsByOrderKey(threads);
}

const threadKeyOf = (thread: EnvironmentThreadShell) => `${thread.environmentId}:${thread.id}`;
function isListThreadShelvedAsSettled(thread: EnvironmentThreadShell, hasQueuedMessages: boolean) {
  return (
    !hasQueuedMessages &&
    !threadRuntimeIsActive(thread.runtime) &&
    isThreadActivelyShelvedAsSettled(thread)
  );
}

function compareThreadUpdatedAt(a: EnvironmentThreadShell, b: EnvironmentThreadShell): number {
  return (
    parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt) ||
    threadKeyOf(a).localeCompare(threadKeyOf(b))
  );
}

/** Canonical card section for Move up/down, independent of search or scope. */
export function getThreadListV2OrderedSection(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly section: "pinned" | "active";
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly now: string;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys?: ReadonlySet<string>;
}): EnvironmentThreadShell[] {
  const threads = input.threads.filter((thread) => {
    if (
      isDirectorWorkerThread(thread.id) ||
      isDirectorPlannerThread(thread.id) ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.lineage.relationshipToParent === "subagent"
    )
      return false;
    if (thread.pinnedAt != null) return input.section === "pinned";
    if (
      (input.settlementEnvironmentIds?.has(thread.environmentId) ?? true) &&
      isListThreadShelvedAsSettled(
        thread,
        input.queuedThreadKeys?.has(threadKeyOf(thread)) === true,
      )
    ) {
      return false;
    }
    if (
      (input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true) &&
      !matchesSessionFilter(thread, "needs-attention") &&
      effectiveSnoozed(thread, { now: input.now })
    ) {
      return false;
    }
    return (thread.pinnedAt != null) === (input.section === "pinned");
  });
  const ordered =
    input.section === "pinned"
      ? sortPinnedThreadsByOrderKey(threads)
      : sortActiveThreadsByOrderKey(threads);
  const pending =
    input.pendingOrder?.section === input.section
      ? reconcilePendingThreadOrder(input.pendingOrder, ordered)
      : null;
  return applyPendingThreadOrder(ordered, input.section, pending);
}

export interface ThreadListV2Item {
  readonly thread: EnvironmentThreadShell;
  readonly variant: "card" | "slim";
  /** Snoozed-shelf row: shows the wake countdown and offers Wake. */
  readonly snoozed: boolean;
  /** Pinned-block row: renders the pin glyph and offers Unpin. */
  readonly pinned: boolean;
  readonly isLast: boolean;
}

export interface ThreadListV2Layout {
  readonly items: ThreadListV2Item[];
  /** Settled threads beyond the render limit (behind "Show more"). */
  readonly hiddenSettledCount: number;
  /** Snoozed threads matching the current filters. */
  readonly snoozedCount: number;
  /** Index in `items` where the Snoozed shelf header belongs. The header is
      still rendered when the shelf is collapsed and no snoozed rows exist. */
  readonly snoozedShelfHeaderIndex: number | null;
  /** Total settled threads in scope, including rows hidden by collapse/paging. */
  readonly settledCount: number;
  /** Index in `items` where the Settled shelf header belongs. */
  readonly settledShelfHeaderIndex: number | null;
  /** Soonest wake time among snoozed threads, or null. Callers arm
      a timeout at this boundary so the list re-partitions the moment a
      snooze expires instead of on the next minute tick. */
  readonly nextSnoozeWakeAt: string | null;
}

export interface ThreadListV2ThreadListItem {
  readonly type: "v2-thread";
  readonly key: string;
  readonly item: ThreadListV2Item;
  /** Precomputed so recycled-list equality can see a minute-tick change. */
  readonly snoozeWakeLabelText: string | undefined;
  /** Row timestamp precomputed against the parent clock so the recycler's
      equality only sees a change on rows that actually draw a time. Blank
      while the row renders a status label or the wake countdown instead. */
  readonly timeLabel: string;
  /** Minute clock feeding the row's native snooze menu, carried only on rows
      whose menu holds snooze presets (capability-gated cards the user may
      snooze). Keeping it out of the list's `extraData` means the minute tick
      re-renders just these rows instead of every visible one. */
  readonly snoozePresetMinute: string | undefined;
  /** Inset hairline drawn under the row. Precomputed from the final order so
      a neighbour change (e.g. the queued block appearing) updates the row
      through recycled-list equality instead of leaving a stale divider. */
  readonly showTrailingDivider: boolean;
  /** A message for this thread is waiting in the outbox. Carried on the item
      so an outbox write (which never touches the thread shell) reaches the
      row through recycled-list equality instead of leaving a stale icon. */
  readonly hasQueuedMessages: boolean;
  /** Home's selection mode: whether this row is ticked. Absent when not selecting. */
  readonly selection?: "unchecked" | "checked";
  /** Move up/down availability in the row's card section. Carried on the item
      for the same reason: a reorder in flight (or its commit) changes menu
      availability without changing any shell. */
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

export interface ThreadListV2PendingListItem {
  readonly type: "v2-pending";
  readonly key: string;
  readonly pendingTask: PendingNewTask;
  /** First queued row after the active block draws the PENDING divider. */
  readonly showPendingDivider: boolean;
  /** Same rule as the thread rows: a hairline unless the next row carries its
      own section rule or none follows. */
  readonly showTrailingDivider: boolean;
}

export interface ThreadListV2SnoozedShelfListItem {
  readonly type: "v2-snoozed-shelf";
  readonly key: "v2-snoozed-shelf";
  readonly count: number;
  readonly expanded: boolean;
  /** Shelf preferences still loading: the toggle is disabled until they
      arrive. Carried on the item because a recycled cell ignores the render
      closure — without it the header would stay visibly disabled (or enabled
      too early) after the preference load lands. */
  readonly disabled: boolean;
}

export interface ThreadListV2SettledShelfListItem {
  readonly type: "v2-settled-shelf";
  readonly key: "v2-settled-shelf";
  /** Null while settled threads are not loaded yet. */
  readonly count: number | null;
  readonly expanded: boolean;
  /** See the snoozed shelf header's field. */
  readonly disabled: boolean;
}

export type ThreadListV2ListItem =
  | ThreadListV2ThreadListItem
  | ThreadListV2PendingListItem
  | ThreadListV2SnoozedShelfListItem
  | ThreadListV2SettledShelfListItem;

/** Narrows a wider list-item union (e.g. the sidebar's legacy + v2 mix) to
    the v2 item kinds the shared equality understands. */
export function isThreadListV2ListItem(value: {
  readonly type: string;
}): value is ThreadListV2ListItem {
  return (
    value.type === "v2-thread" ||
    value.type === "v2-pending" ||
    value.type === "v2-snoozed-shelf" ||
    value.type === "v2-settled-shelf"
  );
}

/** Recycled-list equality for the flat v2 list (Home + iPad sidebar).
    Item objects are rebuilt on every minute tick and every partition run;
    without this the lists would consider every mounted row changed and
    re-render all of them (each carrying a swipeable + a PR subscription).
    The clock-derived fields are per-row precomputed text, so a minute tick
    only flips equality on rows whose visible text (or snooze menu) actually
    moved. Thread references are stable across rebuilds. */
export function threadListV2ListItemsAreEqual(
  previous: ThreadListV2ListItem,
  item: ThreadListV2ListItem,
): boolean {
  switch (item.type) {
    case "v2-thread":
      return (
        previous.type === "v2-thread" &&
        previous.key === item.key &&
        previous.item.thread === item.item.thread &&
        previous.item.variant === item.item.variant &&
        previous.item.snoozed === item.item.snoozed &&
        previous.item.pinned === item.item.pinned &&
        previous.snoozeWakeLabelText === item.snoozeWakeLabelText &&
        previous.timeLabel === item.timeLabel &&
        previous.snoozePresetMinute === item.snoozePresetMinute &&
        previous.showTrailingDivider === item.showTrailingDivider &&
        previous.hasQueuedMessages === item.hasQueuedMessages &&
        previous.canMoveUp === item.canMoveUp &&
        previous.canMoveDown === item.canMoveDown &&
        previous.selection === item.selection
      );
    case "v2-pending":
      return (
        previous.type === "v2-pending" &&
        previous.key === item.key &&
        previous.pendingTask === item.pendingTask &&
        previous.showPendingDivider === item.showPendingDivider &&
        previous.showTrailingDivider === item.showTrailingDivider
      );
    case "v2-snoozed-shelf":
      return (
        previous.type === "v2-snoozed-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-settled-shelf":
      return (
        previous.type === "v2-settled-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
  }
}

/**
 * The server's restart cut this thread's run off and nothing has resumed it. Shown instead of a
 * plain "Stopped" so the row says why; never while it runs again or waits on the person.
 */
export function threadStoppedByRestart(
  thread: Pick<EnvironmentThreadShell, "source">,
  status: { readonly isSpinning: boolean; readonly needsInput: boolean },
): boolean {
  return thread.source.stoppedByRestart === true && !status.isSpinning && !status.needsInput;
}

/**
 * The agent's last finished reply as one line for the row ("PR #173 merged; nothing left
 * open"), in the web sidebar's words, or null while it is still working, failed, or has not
 * replied. The shell carries the reply only once the run settled or is waiting on the person.
 */
export function resolveThreadListV2RowResult(
  thread: Pick<
    EnvironmentThreadShell,
    "source" | "hasPendingApprovals" | "hasPendingUserInput" | "runtime"
  >,
): string | null {
  const status = resolveThreadListV2Status(thread);
  if (status === "working" || status === "failed" || status === "limited") return null;
  const message = thread.source.latestVisibleMessage;
  return message?.role === "assistant" ? oneLineResult(message.text) : null;
}

/** The timestamp a row renders beside or instead of its status: the settle
    stamp on settled slim rows, when the run finished on an unread result
    ("Done · unread · 5m"), how long a working run has gone ("Working · 12m"),
    otherwise the latest activity. Blank for other
    status-labelled cards and snoozed rows with a wake countdown — those
    never draw a time, so their minute tick must not invalidate the cell. */
function resolveThreadListV2ItemTimeLabel(
  item: ThreadListV2Item,
  showSnoozeWakeLabel: boolean,
): string {
  const { thread, variant, snoozed } = item;
  if (showSnoozeWakeLabel) return "";
  const unseenCompletion = threadHasUnseenCompletion(thread);
  const status = resolveThreadListV2Status(thread);
  if (status === "working") {
    // How long the current run has gone, drawn after "Working" ("Working · 12m").
    const startedAt = resolveThreadWorkingStartedAt(thread);
    return startedAt === null ? "" : relativeTime(startedAt);
  }
  if (variant === "card" && status !== "ready" && !unseenCompletion) return "";
  if (unseenCompletion && thread.latestRun?.completedAt) {
    return relativeTime(thread.latestRun.completedAt);
  }
  const settledTimestamp =
    variant === "slim" && !snoozed ? resolveSettledThreadTimestamp(thread) : null;
  return relativeTime(
    settledTimestamp ?? thread.latestUserMessageAt ?? thread.updatedAt ?? thread.createdAt,
  );
}

/**
 * Builds the shared mobile order: active → pending → snoozed shelf → settled.
 * Pending tasks are waiting rather than asking, and parked work remains
 * reachable without competing with either the inbox or settled history.
 */
export function buildThreadListV2ListItems(input: {
  readonly items: ReadonlyArray<ThreadListV2Item>;
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly snoozedCount?: number;
  readonly snoozedShelfExpanded?: boolean;
  readonly snoozedShelfHeaderIndex?: number | null;
  readonly settledCount?: number;
  readonly settledShelfExpanded?: boolean;
  readonly settledShelfHeaderIndex?: number | null;
  readonly snoozeLabelNow?: string;
  /** Environments whose server supports thread.snooze. Rows on other
      environments never carry the minute clock that feeds the snooze menu.
      Absent = no gating (tests). */
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  /** Thread keys (`environmentId:threadId`) with a message waiting in the
      outbox; stamped onto the matching rows as `hasQueuedMessages`. */
  readonly queuedThreadKeys?: ReadonlySet<string>;
  /** Menu availability for Move up/down, keyed by `environmentId:threadId`
      (only consulted for card rows — slim menus omit the moves). Produced by
      `computeThreadMoveAvailability` in one pass per section; a recycled cell
      ignores the render closure, so the stamps ride on the item. Absent =
      never available (tests). */
  readonly moveAvailability?: ReadonlyMap<string, ThreadMoveAvailability>;
  /** True while the shelf expansion preferences are still loading; stamped
      onto both shelf headers so the disabled state reaches recycled cells. */
  readonly shelfPreferencesLoading?: boolean;
  /** Settled threads are loaded on request and have not been asked for yet: the
      shelf shows collapsed, using `unloadedSettledCount` when reported by the
      server (or hiding when zero), and falls back to no count on older servers. */
  readonly settledNotLoaded?: boolean;
  /** Number of settled threads omitted by `unsettledOnly: true` within the
      active environment/project/automation scope, or `null`/`undefined` when an
      in-scope server did not report `settledCountsByProject`. */
  readonly unloadedSettledCount?: number | null;
}): ThreadListV2ListItem[] {
  const threadItems = input.items.map((item): ThreadListV2ListItem => {
    const snoozeWakeLabelText =
      item.snoozed && item.thread.snoozedUntil != null && input.snoozeLabelNow !== undefined
        ? snoozeWakeLabel(item.thread.snoozedUntil, { now: input.snoozeLabelNow })
        : undefined;
    // The minute clock belongs on the item, not the list's extraData, so the
    // recycler's equality can confine the per-minute re-render to rows whose
    // snooze menu actually shows preset times. The swipe-revealed snooze menu
    // exists on slim rows too (the variant only swaps the primary action),
    // so the gate follows actual snooze availability, not the variant.
    const snoozePresetMinute =
      !item.snoozed &&
      input.snoozeLabelNow !== undefined &&
      (input.snoozeEnvironmentIds?.has(item.thread.environmentId) ?? true) &&
      canSnooze(item.thread, { now: input.snoozeLabelNow })
        ? input.snoozeLabelNow
        : undefined;
    const move =
      item.variant === "card"
        ? input.moveAvailability?.get(`${item.thread.environmentId}:${item.thread.id}`)
        : undefined;
    return {
      type: "v2-thread",
      key: `v2-thread:${item.thread.environmentId}:${item.thread.id}`,
      item,
      snoozeWakeLabelText,
      timeLabel: resolveThreadListV2ItemTimeLabel(item, snoozeWakeLabelText !== undefined),
      snoozePresetMinute,
      showTrailingDivider: false,
      hasQueuedMessages:
        input.queuedThreadKeys?.has(`${item.thread.environmentId}:${item.thread.id}`) === true,
      canMoveUp: move?.canMoveUp === true,
      canMoveDown: move?.canMoveDown === true,
    };
  });
  const pendingItems = input.pendingTasks.map((pendingTask, index): ThreadListV2ListItem => ({
    type: "v2-pending",
    key: `v2-${pendingTask.key}`,
    pendingTask,
    showPendingDivider: index === 0,
    showTrailingDivider: false,
  }));
  const snoozedCount = input.snoozedCount ?? 0;
  const snoozedShelfHeaderIndex = input.snoozedShelfHeaderIndex ?? null;
  const settledCount = input.settledCount ?? 0;
  const settledShelfHeaderIndex = input.settledShelfHeaderIndex ?? null;
  const activeEnd = snoozedShelfHeaderIndex ?? settledShelfHeaderIndex ?? threadItems.length;
  const snoozedEnd = settledShelfHeaderIndex ?? threadItems.length;
  const result: ThreadListV2ListItem[] = [...threadItems.slice(0, activeEnd), ...pendingItems];
  const shelfDisabled = input.shelfPreferencesLoading === true;
  if (snoozedShelfHeaderIndex !== null && snoozedCount > 0) {
    result.push({
      type: "v2-snoozed-shelf",
      key: "v2-snoozed-shelf",
      count: snoozedCount,
      expanded: input.snoozedShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...threadItems.slice(snoozedShelfHeaderIndex, snoozedEnd));
  }
  const unloadedSettledCount = input.unloadedSettledCount;
  if (input.settledNotLoaded === true) {
    if (unloadedSettledCount === undefined || unloadedSettledCount === null) {
      result.push({
        type: "v2-settled-shelf",
        key: "v2-settled-shelf",
        count: settledCount > 0 ? settledCount : null,
        expanded: false,
        disabled: shelfDisabled,
      });
    } else {
      const totalSettledCount = settledCount + unloadedSettledCount;
      if (totalSettledCount > 0) {
        result.push({
          type: "v2-settled-shelf",
          key: "v2-settled-shelf",
          count: totalSettledCount,
          expanded: false,
          disabled: shelfDisabled,
        });
      }
    }
  } else {
    const totalSettledCount = settledCount + (unloadedSettledCount ?? 0);
    if (
      (settledShelfHeaderIndex !== null || (unloadedSettledCount ?? 0) > 0) &&
      totalSettledCount > 0
    ) {
      result.push({
        type: "v2-settled-shelf",
        key: "v2-settled-shelf",
        count: totalSettledCount,
        expanded: input.settledShelfExpanded !== false,
        disabled: shelfDisabled,
      });
      if (settledShelfHeaderIndex !== null) {
        result.push(...threadItems.slice(settledShelfHeaderIndex));
      }
    }
  }
  // Hairlines depend on the final neighbour, so they are stamped after the
  // splice: a recycled cell only re-renders when its divider actually flips.
  return result.map((entry, index) => {
    if (entry.type !== "v2-thread" && entry.type !== "v2-pending") return entry;
    const next = result[index + 1];
    const showTrailingDivider =
      next?.type === "v2-thread" || (next?.type === "v2-pending" && !next.showPendingDivider);
    return showTrailingDivider === entry.showTrailingDivider
      ? entry
      : { ...entry, showTrailingDivider };
  });
}

/**
 * How many threads each filter would show in the current environment and project scope.
 * Helper and Director worker threads never appear in the list, so they are not counted.
 */
/**
 * Aggregates server-reported omitted settled counts across the active
 * environment, project, and automation scope. Returns `null` when any in-scope
 * settlement-capable loaded environment did not report `settledCountsByProject`
 * (older server), so callers can keep the fallback Settled shelf reachable.
 */
export function resolveUnloadedSettledCount(input: {
  readonly settledCountsByEnvironment: ReadonlyMap<
    EnvironmentId,
    OrchestrationV2SettledCountsByProject | null
  >;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly knownConfigEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly sessionFilter?: SessionFilter;
  readonly hideAutomation?: boolean;
}): number | null {
  const sessionFilter = input.sessionFilter ?? "all";
  if (sessionFilter !== "all" && sessionFilter !== "automation") {
    return 0;
  }
  let projectIdsByEnvironment: Map<EnvironmentId, Set<ProjectId>> | null = null;
  if (input.projectRefs !== null) {
    projectIdsByEnvironment = new Map();
    for (const ref of input.projectRefs) {
      if (input.environmentId !== null && ref.environmentId !== input.environmentId) {
        continue;
      }
      let projectIds = projectIdsByEnvironment.get(ref.environmentId);
      if (projectIds === undefined) {
        projectIds = new Set();
        projectIdsByEnvironment.set(ref.environmentId, projectIds);
      }
      projectIds.add(ref.projectId);
    }
  }
  let total = 0;
  for (const [environmentId, countsByProject] of input.settledCountsByEnvironment) {
    if (input.environmentId !== null && environmentId !== input.environmentId) {
      continue;
    }
    if (projectIdsByEnvironment !== null && !projectIdsByEnvironment.has(environmentId)) {
      continue;
    }
    if (countsByProject === null) {
      const configLoaded = input.knownConfigEnvironmentIds?.has(environmentId) === true;
      const supportsSettlement = input.settlementEnvironmentIds?.has(environmentId) === true;
      if (configLoaded && !supportsSettlement) {
        continue;
      }
      return null;
    }
    if (
      input.knownConfigEnvironmentIds?.has(environmentId) === true &&
      input.settlementEnvironmentIds !== undefined &&
      !input.settlementEnvironmentIds.has(environmentId)
    ) {
      continue;
    }
    const scopedProjectIds = projectIdsByEnvironment?.get(environmentId) ?? null;
    for (const [projectId, counts] of Object.entries(countsByProject)) {
      if (scopedProjectIds !== null && !scopedProjectIds.has(projectId as ProjectId)) {
        continue;
      }
      if (sessionFilter === "automation") {
        total += counts.automation;
      } else if (input.hideAutomation === true) {
        total += Math.max(0, counts.total - counts.automation);
      } else {
        total += counts.total;
      }
    }
  }
  return total;
}

export function countThreadListV2Filters(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly now: number;
  readonly hideAutomation?: boolean;
  readonly settledCountsByEnvironment?: ReadonlyMap<
    EnvironmentId,
    OrchestrationV2SettledCountsByProject | null
  >;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly knownConfigEnvironmentIds?: ReadonlySet<EnvironmentId>;
}): Record<ThreadAttentionFilter, number> {
  const projectKeys = input.projectRefs
    ? new Set(input.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
    : null;
  const counts = countThreadsByAttentionFilter(
    input.threads.filter(
      (thread) =>
        !isDirectorWorkerThread(thread.id) &&
        !isDirectorPlannerThread(thread.id) &&
        thread.lineage.relationshipToParent !== "subagent" &&
        (input.environmentId === null || thread.environmentId === input.environmentId) &&
        (projectKeys === null || projectKeys.has(`${thread.environmentId}:${thread.projectId}`)),
    ),
    input.now,
    input.hideAutomation ?? false,
  );
  if (input.settledCountsByEnvironment !== undefined) {
    const unloadedVisible = resolveUnloadedSettledCount({
      settledCountsByEnvironment: input.settledCountsByEnvironment,
      ...(input.settlementEnvironmentIds !== undefined
        ? { settlementEnvironmentIds: input.settlementEnvironmentIds }
        : {}),
      ...(input.knownConfigEnvironmentIds !== undefined
        ? { knownConfigEnvironmentIds: input.knownConfigEnvironmentIds }
        : {}),
      environmentId: input.environmentId,
      projectRefs: input.projectRefs,
      sessionFilter: "all",
      ...(input.hideAutomation !== undefined ? { hideAutomation: input.hideAutomation } : {}),
    });
    const unloadedAutomation = resolveUnloadedSettledCount({
      settledCountsByEnvironment: input.settledCountsByEnvironment,
      ...(input.settlementEnvironmentIds !== undefined
        ? { settlementEnvironmentIds: input.settlementEnvironmentIds }
        : {}),
      ...(input.knownConfigEnvironmentIds !== undefined
        ? { knownConfigEnvironmentIds: input.knownConfigEnvironmentIds }
        : {}),
      environmentId: input.environmentId,
      projectRefs: input.projectRefs,
      sessionFilter: "automation",
    });
    if (unloadedVisible !== null && unloadedAutomation !== null) {
      counts.all += unloadedVisible;
      counts.done += unloadedVisible;
      counts.automation += unloadedAutomation;
    }
  }
  return counts;
}

/** Snoozed threads in wake order, soonest first. */
function sortSnoozedThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
): EnvironmentThreadShell[] {
  return [...threads].sort(
    (left, right) =>
      parseTimestampMs(left.snoozedUntil ?? "") - parseTimestampMs(right.snoozedUntil ?? ""),
  );
}

/**
 * Partitions visible threads into the active card block (saved order) and
 * the settled recency tail, matching the web v2 list.
 */
export function buildThreadListV2Items(input: {
  readonly attentionOrder?: boolean;
  readonly sortMode?: SidebarThreadOrder;
  /** Legacy sort selection for callers using attentionOrder. */
  readonly manualOrder?: boolean;
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  readonly projectRefs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly sessionFilter?: SessionFilter;
  /** Leaves out automation that needs nothing, except under the Automation filter or a search. */
  readonly hideAutomation?: boolean;
  readonly searchQuery: string;
  readonly matchedThreadKeys?: ReadonlySet<string>;
  /** Environments whose server supports thread.settle/unsettle. Threads on
      other environments never classify as settled — the user could neither
      un-settle nor pin them. Absent = no gating (tests). */
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  /** Environments whose server supports thread.snooze/unsnooze. Same
      contract as settlementEnvironmentIds. */
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  /** Max settled rows to render; the rest are counted, not built. */
  readonly settledLimit?: number;
  /** Second-precise clock used for time-based classification. */
  readonly now: string;
  /** Expands the snoozed shelf into rows. Collapsed is the default. */
  readonly snoozedShelfExpanded?: boolean;
  /** Expands the settled shelf into rows. Expanded is the default. */
  readonly settledShelfExpanded?: boolean;
  /** The selected thread remains visible on an otherwise collapsed shelf so
      a split-view detail can never lose its navigation row. */
  readonly selectedThreadKey?: string | null;
  /** Thread keys (`environmentId:threadId`) with a message waiting in the
      outbox. Such a thread has work the user is waiting on, so it stays in
      the active block even when the server has settled it. */
  readonly queuedThreadKeys?: ReadonlySet<string>;
}): ThreadListV2Layout {
  const now = input.now;
  const pending =
    input.pendingOrder == null
      ? null
      : reconcilePendingThreadOrder(
          input.pendingOrder,
          getThreadListV2OrderedSection({
            ...input,
            section: input.pendingOrder.section,
            pendingOrder: null,
          }),
        );
  const flatList = input.attentionOrder || input.sortMode !== undefined;
  const sortMode = input.sortMode ?? (input.manualOrder ? "manual" : "attention");
  const hasSearchQuery = tokenizeSearchQuery(input.searchQuery).length > 0;
  const searchScores = new Map<string, number>();
  const rankBySearchScore = (list: EnvironmentThreadShell[]): EnvironmentThreadShell[] =>
    hasSearchQuery
      ? [...list].sort(
          (left, right) =>
            (searchScores.get(threadKeyOf(right)) ?? 0) -
            (searchScores.get(threadKeyOf(left)) ?? 0),
        )
      : list;

  const projectKeys = input.projectRefs
    ? new Set(input.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
    : null;
  const hideAutomation =
    input.hideAutomation === true &&
    !hasSearchQuery &&
    normalizeThreadAttentionFilter(input.sessionFilter ?? "all") !== "automation";

  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  const settled: EnvironmentThreadShell[] = [];
  const snoozed: EnvironmentThreadShell[] = [];
  let nextSnoozeWakeAt: string | null = null;
  for (const thread of input.threads) {
    if (isDirectorWorkerThread(thread.id) || isDirectorPlannerThread(thread.id)) continue;
    if (
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      thread.lineage.relationshipToParent === "subagent"
    )
      continue;
    const hasQueuedForThread = input.queuedThreadKeys?.has(threadKeyOf(thread)) === true;
    const threadForAttention = hasQueuedForThread ? { ...thread, hasQueuedMessages: true } : thread;
    if (!flatList && !matchesSessionFilter(threadForAttention, input.sessionFilter ?? "all"))
      continue;
    if (
      hideAutomation &&
      threadKeyOf(thread) !== (input.selectedThreadKey ?? null) &&
      hiddenAsAutomation(threadForAttention)
    )
      continue;
    // The server stamps settledOverride for the tail.
    if (input.environmentId !== null && thread.environmentId !== input.environmentId) continue;
    if (projectKeys !== null && !projectKeys.has(`${thread.environmentId}:${thread.projectId}`)) {
      continue;
    }
    if (hasSearchQuery) {
      const score = scoreTextSearchMatch({
        primaryFields: [thread.title],
        secondaryFields: [thread.branch, ...threadPullRequestSearchTerms(thread)],
        query: input.searchQuery,
      });
      if (score !== null) {
        searchScores.set(threadKeyOf(thread), score);
      } else if (
        input.matchedThreadKeys?.has(
          threadSearchMatchKey({
            environmentId: thread.environmentId,
            threadId: thread.id,
          }),
        ) === true
      ) {
        searchScores.set(threadKeyOf(thread), 0);
      } else {
        continue;
      }
    }
    const supportsSettlement = input.settlementEnvironmentIds?.has(thread.environmentId) ?? true;
    const supportsSnooze = input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true;
    // Pending requests/plans stay visible even if a stale settled/snoozed marker remains.
    const needsAttention = matchesSessionFilter(thread, "needs-attention");
    if (thread.pinnedAt != null) {
      pinned.push(thread);
      continue;
    }
    if (!needsAttention && supportsSnooze && effectiveSnoozed(thread, { now })) {
      snoozed.push(thread);
      if (
        thread.snoozedUntil != null &&
        (nextSnoozeWakeAt === null ||
          parseTimestampMs(thread.snoozedUntil) < parseTimestampMs(nextSnoozeWakeAt))
      ) {
        nextSnoozeWakeAt = thread.snoozedUntil;
      }
      continue;
    }
    const hasQueuedMessages = input.queuedThreadKeys?.has(threadKeyOf(thread)) === true;
    // Same membership rule as the web sidebar: a thread that still needs the user (approval,
    // question, unreviewed failure, plan to answer), has a message queued, or is still running
    // stays in the active list.
    if (supportsSettlement && isListThreadShelvedAsSettled(thread, hasQueuedMessages)) {
      settled.push(thread);
    } else {
      active.push(thread);
    }
  }

  if (flatList) {
    const attentionFilter = normalizeThreadAttentionFilter(input.sessionFilter ?? "all");
    // Settled threads collapse into a shelf only in the unfiltered, unsearched
    // list. The Settled filter, other filters and search results stay flat so
    // a match is never hidden behind a collapsed header.
    const groupSettled = attentionFilter === "all" && !hasSearchQuery;
    // Snoozed threads leave the All list for their own shelf, collapsed by default, so parked
    // work stays reachable without a filter. The Snoozed filter lists them flat.
    const flatThreads = groupSettled
      ? [...pinned, ...active]
      : [...pinned, ...active, ...settled, ...snoozed];
    const snoozedKeys = new Set(snoozed.map(threadKeyOf));
    const matching = flatThreads
      .map((thread) => {
        const supportsSnooze = input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true;
        const withQueued = input.queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`)
          ? { ...thread, hasQueuedMessages: true }
          : thread;
        return !supportsSnooze && withQueued.snoozedUntil != null
          ? { ...withQueued, snoozedUntil: null, snoozedAt: null }
          : withQueued;
      })
      // A search in All finds snoozed threads too; the All filter itself leaves them out.
      .filter(
        (thread) =>
          (attentionFilter === "all" && hasSearchQuery && snoozedKeys.has(threadKeyOf(thread))) ||
          matchesThreadAttentionFilter(thread, attentionFilter, Date.parse(now)),
      );
    const shelvedSettled = new Set(settled.map(threadKeyOf));
    const isPlaced = (thread: EnvironmentThreadShell) =>
      !snoozedKeys.has(threadKeyOf(thread)) && !shelvedSettled.has(threadKeyOf(thread));
    let filtered: EnvironmentThreadShell[];
    if (hasSearchQuery) {
      filtered = matching.sort(
        (a, b) =>
          (searchScores.get(threadKeyOf(b)) ?? 0) - (searchScores.get(threadKeyOf(a)) ?? 0) ||
          compareThreadUpdatedAt(a, b),
      );
    } else {
      const orderedPins = applyPendingThreadOrder(
        sortPinnedThreadsByOrderKey(matching.filter((thread) => thread.pinnedAt != null)),
        "pinned",
        pending,
      );
      const rest = matching.filter((thread) => thread.pinnedAt == null);
      const orderedRest =
        sortMode === "manual"
          ? [
              ...applyPendingThreadOrder(
                sortActiveThreadsByOrderKey(rest.filter(isPlaced)),
                "active",
                pending,
              ),
              ...rest.filter((thread) => !isPlaced(thread)),
            ]
          : sortMode === "recent"
            ? sortThreadsByLastUpdate(rest)
            : sortThreadsByAttention(rest);
      filtered = [...orderedPins, ...orderedRest];
    }
    // Settled rows that still need the user stay full cards in the active list.
    const items: ThreadListV2Item[] = filtered.map((thread) => ({
      thread,
      variant: thread.pinnedAt == null && shelvedSettled.has(threadKeyOf(thread)) ? "slim" : "card",
      snoozed: snoozedKeys.has(threadKeyOf(thread)),
      pinned: thread.pinnedAt != null,
      isLast: false,
    }));
    const selectedThreadKey = input.selectedThreadKey ?? null;
    const orderedSnoozed = groupSettled ? sortSnoozedThreads(snoozed) : [];
    const snoozedShelfHeaderIndex = orderedSnoozed.length > 0 ? items.length : null;
    for (const thread of orderedSnoozed) {
      if (
        input.snoozedShelfExpanded === true ||
        `${thread.environmentId}:${thread.id}` === selectedThreadKey
      ) {
        items.push({ thread, variant: "slim", snoozed: true, pinned: false, isLast: false });
      }
    }
    const orderedSettled = groupSettled ? sortSettledThreads(settled) : [];
    const settledLimit = input.settledLimit ?? Number.POSITIVE_INFINITY;
    const pagedSettled =
      orderedSettled.length > settledLimit ? orderedSettled.slice(0, settledLimit) : orderedSettled;
    const selectedSettled = orderedSettled
      .slice(pagedSettled.length)
      .find((thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey);
    const expandedSettled =
      selectedSettled === undefined ? pagedSettled : [...pagedSettled, selectedSettled];
    // A collapsed shelf still shows the selected thread. Callers pass the
    // persisted preference, which is collapsed until the user expands it.
    const visibleSettled =
      input.settledShelfExpanded !== false
        ? expandedSettled
        : expandedSettled.filter(
            (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
          );
    const settledShelfHeaderIndex = orderedSettled.length > 0 ? items.length : null;
    for (const thread of visibleSettled) {
      items.push({ thread, variant: "slim", snoozed: false, pinned: false, isLast: false });
    }
    const last = items.at(-1);
    if (last) items[items.length - 1] = { ...last, isLast: true };
    return {
      items,
      // The selected deep thread is already shown; it is not behind "Show more".
      hiddenSettledCount: orderedSettled.length - expandedSettled.length,
      snoozedCount: snoozed.length,
      snoozedShelfHeaderIndex,
      settledCount: groupSettled
        ? orderedSettled.length
        : settled.filter((thread) =>
            matchesThreadAttentionFilter(thread, attentionFilter, Date.parse(now)),
          ).length,
      settledShelfHeaderIndex,
      nextSnoozeWakeAt,
    };
  }

  const orderedActive = rankBySearchScore(
    applyPendingThreadOrder(sortThreadsForListV2(active), "active", pending),
  );
  const orderedSnoozed = rankBySearchScore(sortSnoozedThreads(snoozed));
  const selectedThreadKey = input.selectedThreadKey ?? null;
  const visibleSnoozed =
    input.snoozedShelfExpanded === true
      ? orderedSnoozed
      : orderedSnoozed.filter(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );
  const orderedSettled = rankBySearchScore(sortSettledThreads(settled));
  const settledLimit = input.settledLimit ?? Number.POSITIVE_INFINITY;
  const pagedSettled =
    orderedSettled.length > settledLimit ? orderedSettled.slice(0, settledLimit) : orderedSettled;
  const selectedSettled = orderedSettled
    .slice(pagedSettled.length)
    .find((thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey);
  if (selectedSettled !== undefined) pagedSettled.push(selectedSettled);
  const visibleSettled =
    input.settledShelfExpanded !== false
      ? pagedSettled
      : pagedSettled.filter(
          (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
        );

  const items: ThreadListV2Item[] = [];
  for (const thread of applyPendingThreadOrder(
    sortPinnedThreadsByOrderKey(pinned),
    "pinned",
    pending,
  )) {
    items.push({
      thread,
      variant: "card",
      snoozed: false,
      pinned: true,
      isLast: false,
    });
  }
  for (const thread of orderedActive) {
    items.push({
      thread,
      variant: "card",
      snoozed: false,
      pinned: false,
      isLast: false,
    });
  }
  const snoozedShelfHeaderIndex = orderedSnoozed.length > 0 ? items.length : null;
  for (const thread of visibleSnoozed) {
    items.push({
      thread,
      variant: "slim",
      snoozed: true,
      pinned: false,
      isLast: false,
    });
  }
  const settledShelfHeaderIndex = orderedSettled.length > 0 ? items.length : null;
  for (const thread of visibleSettled) {
    items.push({
      thread,
      variant: "slim",
      snoozed: false,
      pinned: false,
      isLast: false,
    });
  }
  const last = items.at(-1);
  if (last) {
    items[items.length - 1] = { ...last, isLast: true };
  }
  return {
    items,
    hiddenSettledCount: orderedSettled.length - pagedSettled.length,
    snoozedCount: orderedSnoozed.length,
    snoozedShelfHeaderIndex,
    settledCount: orderedSettled.length,
    settledShelfHeaderIndex,
    nextSnoozeWakeAt,
  };
}

/**
 * Stamps Home's selection onto the thread rows (null = not selecting), so a tick re-renders
 * only the rows whose mark changed. Shelf headers and queued tasks are not selectable.
 */
export function applyThreadListV2Selection(
  items: ReadonlyArray<ThreadListV2ListItem>,
  selectedKeys: ReadonlySet<string> | null,
): ReadonlyArray<ThreadListV2ListItem> {
  if (selectedKeys === null) return items;
  return items.map((entry) =>
    entry.type === "v2-thread"
      ? {
          ...entry,
          selection: selectedKeys.has(threadKeyOf(entry.item.thread)) ? "checked" : "unchecked",
        }
      : entry,
  );
}
