import { calmInbox } from "@t3tools/shared/calmInbox";
import { inboxKeys } from "@t3tools/shared/inboxState";
import type {
  DirectorBoard,
  DirectorItem,
  InboxStateEntry,
  WorkspaceAgent,
} from "@t3tools/contracts";
import {
  ITEM_STATE_LABEL,
  directorHandling,
  directorClosedKey,
  DIRECTOR_NOT_NOW_MS,
  liveDay,
  holdLabel,
  isSuggestion,
  voiceAsks,
} from "@t3tools/shared/director2Board";

import { span } from "../tasks/tasks.logic";

const MINUTE = 60_000;

/** A server the phone can show the Director for: it knows the switches and has them on. */
export function hasDirector(target: {
  readonly serverConfig: {
    readonly environment: { readonly capabilities: { readonly director2Settings?: boolean } };
    readonly settings: { readonly director2?: { readonly enabled: boolean } | undefined };
  };
}): boolean {
  return (
    target.serverConfig.environment.capabilities.director2Settings === true &&
    target.serverConfig.settings.director2?.enabled === true
  );
}

/** "Just now", "5 minutes ago": how long ago `iso` was, or null for a time that cannot be read. */
export function ageWords(iso: string, nowMs: number): string | null {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return null;
  const ago = Math.max(0, nowMs - time);
  return ago < MINUTE ? "Just now" : `${span(ago)} ago`;
}

/** The card's second line: how long it has run, why queued work waits, or when it last changed. */
export function itemWhen(
  item: Pick<DirectorItem, "state" | "startedAt" | "holdReason" | "updatedAt">,
  nowMs: number,
): string {
  if (item.state === "running" && item.startedAt) {
    const started = Date.parse(item.startedAt);
    if (!Number.isNaN(started)) {
      const ran = Math.max(0, nowMs - started);
      return ran < MINUTE ? "Just started" : `Working for ${span(ran)}`;
    }
  }
  if (item.state === "queued") return holdLabel(item.holdReason) ?? "Up next";
  const age = ageWords(item.updatedAt, nowMs);
  return age ? `${ITEM_STATE_LABEL[item.state]} · ${age}` : ITEM_STATE_LABEL[item.state];
}

export type ItemAction =
  | "do-it"
  | "not-now"
  | "bring-back"
  | "answer"
  | "retry"
  | "reassign"
  | "open"
  | "cancel";

const OPEN_STATES = new Set<DirectorItem["state"]>([
  "queued",
  "running",
  "verifying",
  "needs_owner",
]);

/** The buttons a card shows, in the order the web card shows them. */
export function itemActions(
  item: Pick<DirectorItem, "state" | "threadId">,
  suggestion: { readonly aside: boolean } | null,
): ReadonlyArray<ItemAction> {
  const open = OPEN_STATES.has(item.state);
  const actions: ItemAction[] = [];
  if (suggestion)
    actions.push(
      ...(suggestion.aside ? ["bring-back" as const] : ["do-it" as const, "not-now" as const]),
    );
  if (item.state === "needs_owner") actions.push("answer");
  if (item.state === "failed") actions.push("retry");
  if (open) actions.push("reassign");
  if (item.threadId) actions.push("open");
  if (open && item.state !== "needs_owner") actions.push("cancel");
  return actions;
}

/** A suggestion's card state in Work, where put-aside suggestions still show with Bring back. */
export function suggestionState(
  item: DirectorItem,
  board: Pick<DirectorBoard, "mode">,
  aside: ReadonlySet<string>,
  key: string,
): { readonly aside: boolean } | null {
  return isSuggestion(item, board) ? { aside: aside.has(key) } : null;
}

export interface TodayCounts {
  /**
   * The Director's questions, suggestions waiting for a yes, things asked by voice, work that
   * stopped today, and pull requests parked for you.
   */
  readonly needsYou: number;
  readonly atWork: number;
}

/** What Today and the Home row count for one board. */
export function todayCounts(
  board: DirectorBoard,
  aside: ReadonlySet<string>,
  voiceDone: ReadonlySet<number>,
  nowMs: number,
  notNow: readonly InboxStateEntry[] = [],
): TodayCounts {
  const inbox = calmInbox({
    board,
    aside,
    nowMs,
    notNow,
    tasks: [],
    approvals: [],
    voice: voiceAsks(board.recentEvents, voiceDone, nowMs),
    foldCheckIns: true,
  });
  return {
    needsYou: inbox.decisions.length,
    atWork: todayActivity(board, nowMs, notNow).running.length,
  };
}

/** Putting activity aside never hides a later decision on the same item. */
export const activitySnoozeKey = (item: DirectorItem) => `activity:${item.state}:${item.id}`;

/** Running includes work the Director took back, even while its worker is parked. */
export function todayActivity(
  board: DirectorBoard,
  nowMs: number,
  notNow: readonly InboxStateEntry[],
) {
  const day = liveDay(board, nowMs);
  const handling = directorHandling(board);
  const handledIds = new Set(handling.map((item) => item.id));
  const keys = inboxKeys(notNow);
  const later: Array<{ key: string; title: string }> = [];
  const snoozed = new Set(
    notNow
      .filter((entry) => nowMs - Date.parse(entry.at) < DIRECTOR_NOT_NOW_MS)
      .map((entry) => entry.key),
  );
  const visible = (items: readonly DirectorItem[]) =>
    items.filter((item) => {
      if (keys.has(directorClosedKey(item))) return false;
      const key = activitySnoozeKey(item);
      if (!snoozed.has(key)) return true;
      later.push({ key, title: item.title });
      return false;
    });
  // Revision-bound Close entries can be restored until the underlying item changes.
  for (const item of board.items) {
    const key = directorClosedKey(item);
    if (keys.has(key)) later.push({ key, title: item.title });
  }
  return {
    running: visible([...handling, ...day.doing.filter((item) => !handledIds.has(item.id))]),
    done: visible(day.done),
    later,
  };
}

/** Agent names by id for one server, for cards and the timeline. */
export function agentNames(agents: ReadonlyArray<WorkspaceAgent>): ReadonlyMap<string, string> {
  return new Map(
    agents.map((agent) => [agent.profile.id, agent.profile.name.trim() || "Untitled agent"]),
  );
}
