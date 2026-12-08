import {
  DIRECTOR_JOB_KIND_LABELS,
  type DirectorBoard,
  type DirectorCommand,
  type DirectorEvent,
  type DirectorEvidenceKind,
  type DirectorEvidenceSpec,
  type DirectorHoldReason,
  type DirectorInitiative,
  type DirectorItem,
  type DirectorItemState,
  type WorkbenchAgentProfile,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";

import { accountLabel } from "./accountMeters.ts";
import { shortHash } from "./inboxState.ts";
import { resolveModelSelectionEffortLabel } from "./model.ts";
import {
  threadWaitingOn,
  type ThreadWaitingOnInput,
  type ThreadWaitingOnOptions,
} from "./threadWaitingOn.ts";

/**
 * The Director 2.0 board in plain words, shared by the web Agents tab and the phone app: what
 * needs the owner, who is on what, outcomes with their work, the timeline, and the answers a card
 * offers. Pure functions over `DirectorBoard`; each client draws them its own way.
 *
 * The phone runs this on Hermes, which has no `Array#toSorted`: sort only the fresh array a
 * `filter` returns, never the board's own arrays.
 */

export const ITEM_STATE_LABEL: Readonly<Record<DirectorItemState, string>> = {
  queued: "Up next",
  running: "Working",
  verifying: "Checking the result",
  needs_owner: "Needs you",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

const HOLD_LABEL: Readonly<Record<DirectorHoldReason, string>> = {
  waiting_for_slot: "Waiting for a free slot",
  waiting_for_lane: "Waiting for its agent to finish other work",
  dependencies: "Waiting on earlier work",
  no_lane: "No agent picked yet",
  lane_paused: "Its agent is paused",
  lane_budget: "Its agent hit today's spending limit",
  initiative_budget: "This outcome hit its spending limit",
  initiative_paused: "This outcome is paused",
  backoff: "Trying again shortly",
  provider_limit: "Waiting for the account's usage limit to reset",
  hard_stop: "Needs your OK before it starts",
};

export const DIRECTOR_COMPANIES = ["All"] as const;
export type DirectorCompany = string;
export function directorCompany(value: unknown): DirectorCompany {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : "All";
}
export function directorCompaniesForAgents(
  agents: ReadonlyArray<{ readonly org?: { readonly company: string } | undefined }>,
): ReadonlyArray<string> {
  const companies = new Set<string>();
  for (const agent of agents) {
    const company = agent.org?.company?.trim();
    if (company && company !== "All") companies.add(company);
  }
  return ["All", ...[...companies].sort((a, b) => a.localeCompare(b))];
}

export function companyBoard(
  board: DirectorBoard | null,
  agentIds: ReadonlySet<string> | null,
): DirectorBoard | null {
  if (!board || !agentIds) return board;
  const items = board.items.filter((item) => item.laneAgentId && agentIds.has(item.laneAgentId));
  const initiatives = new Set(items.map((item) => item.initiativeId));
  const ids = new Set(items.map((item) => item.id));
  return {
    ...board,
    items,
    initiatives: board.initiatives.filter((i) => initiatives.has(i.id)),
    lanes: board.lanes.filter((l) => agentIds.has(l.agentId)),
    recentEvents: board.recentEvents.filter((e) =>
      e.itemId ? ids.has(e.itemId) : e.laneAgentId && agentIds.has(e.laneAgentId),
    ),
    digest: null,
    waitingOnYou: undefined,
  };
}

export function itemRunStatus(item: DirectorItem, nowMs: number): string {
  const elapsed =
    item.startedAt && (item.state === "running" || item.state === "verifying")
      ? Math.max(0, Math.floor((nowMs - Date.parse(item.startedAt)) / 60_000))
      : null;
  return [
    item.handlingReason
      ? "With the Director"
      : (item.liveRun?.step ?? ITEM_STATE_LABEL[item.state]),
    elapsed === null ? null : `${elapsed}m`,
    formatUsd(item.costUsd + (item.liveRun?.costUsd ?? 0)),
  ]
    .filter(Boolean)
    .join(" · ");
}

export interface ItemModelLine {
  /** "Fable 5.2 · High on Claude 1: Planning"; the account only once a run has started. */
  readonly text: string;
  /** Why this model, for a tooltip. */
  readonly reason: string;
}

/**
 * The model line on an item's card: what its latest run started on, or, while it waits for a run,
 * the model it will use. Null when the item has neither, which means its agent's own model.
 */
export function itemModelLine(
  item: Pick<DirectorItem, "state" | "jobKind" | "model" | "ranOn">,
): ItemModelLine | null {
  const kind = item.jobKind ? `: ${DIRECTOR_JOB_KIND_LABELS[item.jobKind]}` : "";
  // A queued item runs next on its planned model, which may differ from an earlier run's.
  const planned = item.state === "queued" ? item.model : null;
  if (!planned && item.ranOn) {
    const effort = resolveModelSelectionEffortLabel({ selection: item.ranOn.selection });
    const modelLabel = effort ? `${item.ranOn.modelName} · ${effort}` : item.ranOn.modelName;
    return {
      text: `${modelLabel} on ${accountLabel(item.ranOn.selection.instanceId, item.ranOn.accountName)}${kind}`,
      reason: item.ranOn.reason,
    };
  }
  const model = planned ?? item.model;
  if (!model) return null;
  const effort = resolveModelSelectionEffortLabel({ selection: model.selection });
  const modelLabel = effort ? `${model.modelName} · ${effort}` : model.modelName;
  return { text: `${modelLabel}${kind}`, reason: model.reason };
}

export function holdLabel(reason: DirectorHoldReason | null): string | null {
  return reason === null ? null : HOLD_LABEL[reason];
}

/**
 * What a piece of the Director's work is waiting on, in the same words a thread row uses: your
 * answer, a free slot, or why its agent's run stopped. Null when it is simply working or over.
 * `thread` is the item's conversation, where the caller has it.
 */
export function itemWaitingOn(
  item: Pick<DirectorItem, "state" | "questionKind" | "holdReason">,
  thread: ThreadWaitingOnInput | null | undefined,
  options?: ThreadWaitingOnOptions,
): string | null {
  if (item.state === "needs_owner")
    return threadWaitingOn(
      item.questionKind === "run_again"
        ? { hasPendingUserInput: true }
        : { hasPendingApprovals: true },
    );
  if (item.state === "queued")
    return threadWaitingOn({ waitingForSlot: item.holdReason === "waiting_for_slot" });
  if (item.state !== "running" && item.state !== "verifying") return null;
  return thread ? threadWaitingOn(thread, options) : null;
}

const BOARD_HOLD_LABEL = {
  paused: "The Director is paused. Nothing new starts until you resume it.",
  daily_budget: "Today's spending limit is reached. New work starts tomorrow.",
  host_memory: "The server is short on memory. New work waits until it frees up.",
  questions_waiting:
    "More than 10 questions wait for you. Only urgent work starts until you answer some.",
} as const;

export function boardHoldLabel(
  board: Pick<DirectorBoard, "hold" | "paused" | "questionsHold">,
): string | null {
  if (board.paused) return BOARD_HOLD_LABEL.paused;
  if (board.hold !== null) return BOARD_HOLD_LABEL[board.hold];
  return board.questionsHold ? BOARD_HOLD_LABEL.questions_waiting : null;
}

const EVIDENCE_LABEL: Readonly<Record<DirectorEvidenceKind, string>> = {
  pr_merged: "PR merged",
  command: "Check passes",
  url: "Page is live",
  screenshot: "Screenshot",
  file: "File exists",
  owner_approval: "Your OK",
  source_cleared: "Problem gone",
};

export interface EvidenceChip {
  readonly kind: DirectorEvidenceKind;
  readonly label: string;
  /** Shown on hover: what code checks, in plain words. */
  readonly title: string;
  /** Met once the item is done; still to prove while it is open. */
  readonly met: boolean;
}

/** What proves an item is done, one chip per check, so a finished card shows its proof. */
export function evidenceChips(
  item: Pick<DirectorItem, "acceptance" | "state">,
): ReadonlyArray<EvidenceChip> {
  return item.acceptance.map((spec: DirectorEvidenceSpec) => ({
    kind: spec.kind,
    label: EVIDENCE_LABEL[spec.kind],
    title:
      spec.kind === "url" && spec.expect
        ? `${spec.target} shows "${spec.expect}"`
        : spec.kind === "owner_approval"
          ? "You approve it from Needs you"
          : spec.target,
    met: item.state === "done",
  }));
}

/** Open work first, newest outcome last within the same priority. */
const STATE_ORDER: Readonly<Record<DirectorItemState, number>> = {
  needs_owner: 0,
  running: 1,
  verifying: 2,
  queued: 3,
  failed: 4,
  done: 5,
  cancelled: 6,
};
const PRIORITY_ORDER = { urgent: 0, high: 1, normal: 2, low: 3 } as const;

export interface InitiativeGroup {
  /** Null holds work that is not part of any outcome. */
  readonly initiative: DirectorInitiative | null;
  readonly items: ReadonlyArray<DirectorItem>;
  readonly open: number;
  readonly done: number;
}

/**
 * Work grouped under the outcome it serves, optionally only one agent's. Active outcomes come
 * first by priority; an outcome with no item yet still shows so it can be seen and planned.
 */
export function groupByInitiative(
  board: Pick<DirectorBoard, "initiatives" | "items">,
  agentId: string | null,
): ReadonlyArray<InitiativeGroup> {
  const items = board.items
    .filter((item) => agentId === null || item.laneAgentId === agentId)
    .sort(
      (a, b) =>
        STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
        PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] ||
        a.createdAt.localeCompare(b.createdAt),
    );
  const byInitiative = new Map<string | null, DirectorItem[]>();
  for (const item of items) {
    const key = item.initiativeId;
    byInitiative.set(key, [...(byInitiative.get(key) ?? []), item]);
  }
  const summarize = (initiative: DirectorInitiative | null, list: DirectorItem[]) => ({
    initiative,
    items: list,
    open: list.filter((item) => !["done", "failed", "cancelled"].includes(item.state)).length,
    done: list.filter((item) => item.state === "done").length,
  });
  const groups = board.initiatives
    .filter((initiative) => initiative.status !== "cancelled")
    .filter((initiative) => agentId === null || byInitiative.has(initiative.id))
    .sort(
      (a, b) =>
        Number(a.status !== "active") - Number(b.status !== "active") ||
        PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] ||
        a.createdAt.localeCompare(b.createdAt),
    )
    .map((initiative) => summarize(initiative, byInitiative.get(initiative.id) ?? []));
  // Items whose outcome is gone or cancelled still show, with the loose work.
  const known = new Set(groups.map((group) => group.initiative!.id));
  const loose = items.filter((item) => item.initiativeId === null || !known.has(item.initiativeId));
  return loose.length > 0 ? [...groups, summarize(null, loose)] : groups;
}

export interface ActiveLane {
  readonly agentId: string;
  readonly item: DirectorItem;
}

/** Who is on what right now: one entry per running or checking item, longest-running first. */
export function activeLanes(board: Pick<DirectorBoard, "items">): ReadonlyArray<ActiveLane> {
  return board.items
    .filter(
      (item) =>
        (item.state === "running" || item.state === "verifying") && item.laneAgentId !== null,
    )
    .sort((a, b) => (a.startedAt ?? a.updatedAt).localeCompare(b.startedAt ?? b.updatedAt))
    .map((item) => ({ agentId: item.laneAgentId!, item }));
}

/** Today's one-line summary: "2 things need you. 1 at work." */
export function todayHeadline(needsYou: number, atWork: number): string {
  const needs =
    needsYou === 0
      ? "Nothing needs you."
      : `${needsYou} ${needsYou === 1 ? "thing needs" : "things need"} you.`;
  return atWork > 0 ? `${needs} ${atWork} at work.` : needs;
}

/**
 * What "Add to the list" sends: the first line is the outcome's title (at most 200 characters),
 * and a longer message is kept whole as its detail.
 */
export function outcomeFromText(
  text: string,
): Extract<DirectorCommand, { readonly _tag: "initiative.create" }> {
  const [firstLine = text] = text.split("\n");
  const title = firstLine.length > 200 ? `${firstLine.slice(0, 199)}…` : firstLine;
  return {
    _tag: "initiative.create",
    title,
    ...(text === title ? {} : { detail: text.slice(0, 8000) }),
  };
}

/** How long the Director's chat keeps confirming an outcome it was given. */
const OUTCOME_CHIP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** The confirmation an outcome gets in the Director's chat, placed when it was added. */
export interface OutcomeChip {
  readonly initiativeId: string;
  readonly createdAt: string;
  /** "Added: 3 Items for Acme Studio Marketing and Platform Engineering". */
  readonly label: string;
  readonly title: string;
  /** No item yet: the Director is still breaking it down. */
  readonly planning: boolean;
}

const joinNames = (names: ReadonlyArray<string>): string =>
  names.length <= 2
    ? names.join(" and ")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/**
 * One chip per outcome added in the last week: how many items it became and whose lanes they
 * are in, or that the Director is still planning it. Agent ids show as their names.
 */
export function outcomeChips(
  board: Pick<DirectorBoard, "initiatives" | "items">,
  names: ReadonlyMap<string, string>,
  nowMs: number,
): ReadonlyArray<OutcomeChip> {
  return board.initiatives
    .filter(
      (initiative) =>
        initiative.status !== "cancelled" &&
        nowMs - Date.parse(initiative.createdAt) <= OUTCOME_CHIP_WINDOW_MS,
    )
    .map((initiative) => {
      const items = board.items.filter(
        (item) => item.initiativeId === initiative.id && item.state !== "cancelled",
      );
      const lanes = [
        ...new Set(
          items.flatMap((item) =>
            item.laneAgentId ? [names.get(item.laneAgentId) ?? item.laneAgentId] : [],
          ),
        ),
      ];
      const count = `${items.length} ${items.length === 1 ? "Item" : "Items"}`;
      const label =
        items.length === 0
          ? "Added: Planning Items"
          : lanes.length === 0
            ? `Added: ${count}`
            : `Added: ${count} for ${joinNames(lanes)}`;
      return {
        initiativeId: initiative.id,
        createdAt: initiative.createdAt,
        label,
        title: initiative.title,
        planning: items.length === 0,
      };
    });
}

export function directorHandling(board: Pick<DirectorBoard, "items">): DirectorItem[] {
  return board.items
    .filter((item) => item.handlingReason !== undefined)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function handlingLine(item: DirectorItem): string {
  if (item.handlingReason === "director_triage")
    return "A worker asked a question. The Director is reviewing it first.";
  if (item.handlingReason === "director_review")
    return "The work finished. The Director is reviewing it before asking you.";
  const reason =
    item.handlingReason === "dependency_failed"
      ? "Earlier work did not finish."
      : item.handlingReason === "evidence_blocked"
        ? "The work could not be verified."
        : `Failed ${item.attempts} ${item.attempts === 1 ? "time" : "times"}.`;
  return reason + " The Director is working out another way.";
}

/** Legacy questions can have a diagnostic inserted before their closing question. */
function splitAsk(item: DirectorItem) {
  const question = item.question?.trim() || "";
  const diagnostic =
    /\bLast (?:problem|read):\s*|(?:^|\s)(?=(?:grep:|rg:|(?:ba)?sh:|fatal:|npm ERR!|Traceback \(most recent call last\)|\w*Error:|at (?:\S+ \(|\/)|\x60{3}))/iu.exec(
      question,
    );
  // A source location after a sentence or on its own line starts a diagnostic too.
  const location = /(?:^|\n|[.?!](?=\s))\s*(?=(?:["'\x60]?\/[^/\s]+\/|[A-Z]:\\))/iu.exec(question);
  const locationStart = location && location.index + location[0].length;
  const cut =
    locationStart != null && (!diagnostic || locationStart < diagnostic.index)
      ? { index: locationStart, length: 0 }
      : diagnostic && { index: diagnostic.index, length: diagnostic[0].length };
  const tail = cut ? question.slice(cut.index + cut.length).trim() : "";
  const closing = /\s+((?:Run it again, or cancel it|Approve it, or run it again)\?)$/iu.exec(tail);
  const lead = cut ? question.slice(0, cut.index).trim() : question;
  const details: string[] = [];
  const ask = lead.replace(
    /(^|[\s(])("\/[^"\n]+"|'\/[^'\n]+'|\x60\/[^\x60\n]+\x60|\/(?:[\w.@+-]+\/)*[\w@+-]+(?:\.[\w-]+)*(?=[\s?!.,:;)]|$))/gu,
    (_match, prefix: string, path: string) => {
      details.push(path);
      return prefix + "the file";
    },
  );
  const detail = tail.slice(0, closing?.index ?? tail.length).trim();
  if (detail) details.push(detail);
  return { ask: [ask.trim(), closing?.[1]].filter(Boolean).join(" "), detail: details.join("\n") };
}

export function plainAsk(item: DirectorItem): string {
  const { ask, detail } = splitAsk(item);
  return ask || (detail ? "How would you like to proceed?" : item.title);
}

export function technicalDetail(item: DirectorItem): string | null {
  const { detail } = splitAsk(item);
  const error = item.lastError?.trim() || "";
  const normalized = (value: string) => value.replace(/\.+$/u, "").trim();
  if (normalized(detail).includes(normalized(error))) return detail || null;
  if (normalized(error).includes(normalized(detail))) return error || null;
  return [error, detail].filter(Boolean).join("\n\n") || null;
}

/** Items waiting on the owner, oldest question first. */
export function itemsNeedingYou(board: Pick<DirectorBoard, "items">): ReadonlyArray<DirectorItem> {
  return board.items
    .filter((item) => item.state === "needs_owner" && item.handlingReason === undefined)
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
}

/** How long Not Now hides a Director question before it shows again. */
export const DIRECTOR_NOT_NOW_MS = 3 * 24 * 60 * 60 * 1000;

/** The Not-now entry for a Director question, in the same list task cards use. */
export const directorNotNowKey = (itemId: string): string => `director:${itemId}`;

/**
 * Items waiting on the owner, split by Not Now: `later` holds those put off in the last three
 * days, and each comes back to `shown` once its three days are up.
 */
export function splitDirectorNotNow(
  items: ReadonlyArray<DirectorItem>,
  notNow: ReadonlyArray<{ readonly key: string; readonly at: string }>,
  nowMs: number,
): { readonly shown: DirectorItem[]; readonly later: DirectorItem[] } {
  const putOffAt = new Map(notNow.map((entry) => [entry.key, Date.parse(entry.at)]));
  const shown: DirectorItem[] = [];
  const later: DirectorItem[] = [];
  for (const item of items) {
    const at = putOffAt.get(directorNotNowKey(item.id));
    const snoozed = at !== undefined && !Number.isNaN(at) && nowMs - at < DIRECTOR_NOT_NOW_MS;
    (snoozed ? later : shown).push(item);
  }
  return { shown, later };
}

/**
 * A suggestion: work the Director proposed in suggest mode that Owner has not said yes to. It is a
 * queued item with an agent, in a board that only suggests; "Do it" starts exactly that item.
 */
export function isSuggestion(
  item: Pick<DirectorItem, "state" | "laneAgentId" | "dispatchAcceptedAt" | "handlingReason">,
  board: Pick<DirectorBoard, "mode">,
): boolean {
  return (
    board.mode === "shadow" &&
    item.state === "queued" &&
    item.handlingReason === undefined &&
    item.laneAgentId !== null &&
    item.dispatchAcceptedAt === null
  );
}

/**
 * What "Not now" remembers: the item and a fingerprint of what it asks for. A changed title, spec
 * or agent is a different suggestion, so a stale put-aside never hides a re-proposal. Short, so
 * the list can be kept on the server for every device.
 */
export function suggestionKey(
  item: Pick<DirectorItem, "id" | "title" | "spec" | "laneAgentId">,
): string {
  return `${item.id}:${shortHash(JSON.stringify([item.id, item.title, item.spec, item.laneAgentId]))}`;
}

/**
 * A key a device saved before keys were shortened (the whole item as JSON), as today's
 * `suggestionKey`; null when it is not one.
 */
export function suggestionKeyFromLegacy(stored: string): string | null {
  try {
    const parsed: unknown = JSON.parse(stored);
    return Array.isArray(parsed) && typeof parsed[0] === "string"
      ? `${parsed[0]}:${shortHash(stored)}`
      : null;
  } catch {
    return null;
  }
}

/** Suggestions waiting for a yes, oldest first, split by whether Owner put them aside. */
export function suggestionItems(
  board: Pick<DirectorBoard, "items" | "mode">,
  asideKeys: ReadonlySet<string>,
): { readonly waiting: ReadonlyArray<DirectorItem>; readonly aside: ReadonlyArray<DirectorItem> } {
  const all = board.items
    .filter((item) => isSuggestion(item, board))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return {
    waiting: all.filter((item) => !asideKeys.has(suggestionKey(item))),
    aside: all.filter((item) => asideKeys.has(suggestionKey(item))),
  };
}

export interface AnswerChoice {
  /** Unique on the card, for keys and the busy label. */
  readonly key: string;
  readonly decision: "approve" | "retry" | "cancel";
  readonly label: string;
  /** Sent with the answer; the next run is told it. */
  readonly note?: string;
  /**
   * Only means something with the owner's own words: the card opens its answer box rather than sending
   * this choice bare. Buttons that answer in one press leave it out.
   */
  readonly needsNote?: boolean;
  /** A short line shown under the button when its effect is not obvious from the label. */
  readonly hint?: string;
}

/**
 * What a waiting question really needs, so the card's buttons say it. The server files every
 * worker question as `run_again` (its answer re-queues the work with the owner's note), so the kind
 * alone cannot tell a failed run from a question or an approval:
 * - `allow`: a hard stop's yes or no (only `allow` sets `hardStopApprovedAt`).
 * - `confirm_done`: judge whether finished work is done.
 * - `choices`: the worker offered its own answers.
 * - `failed_run`: a run that failed, asking whether to try again.
 * - `rerun`: the requirements changed and the work would run again.
 * - `approval`: a yes or no. Approve goes back to the worker as the answer; Decline cancels the item
 *   (re-queueing it would also mark it owner-approved, which can run it past a budget cap).
 * - `question`: anything else needs the owner's words, sent with Answer and Continue.
 */
export type DecisionShape =
  | "allow"
  | "confirm_done"
  | "choices"
  | "failed_run"
  | "rerun"
  | "approval"
  | "question";

/** The kernel's closing phrase on a failed or stuck run (see migration 108). */
const FAILED_RUN_ASK = /Run it again, or cancel it\?\s*$/u;
const RERUN_ASK = /\b(?:Should this item run again|Run this item with the handoff note)\?/iu;
const APPROVAL_ASK =
  /^(?:(?:please\s+)?(?:approve|allow)\b|may\s+(?:i|we|the|it|this|they)\b|ok(?:ay)?\s+to\b|(?:should|shall|can|could)\s+(?:i|we|the\s+worker|it)\s+(?:go ahead|proceed|merge|ship|release|publish|deploy)\b|do you approve\b)|\b(?:approve|allow)\b[^.?!]*\?\s*$|\bAllow more\?\s*$/iu;

const OPEN_ASK = /^(?:which|what|how|who|when)\b/iu;

export function decisionShape(
  item: Pick<DirectorItem, "questionKind" | "questionChoices"> & {
    readonly question?: string | null;
  },
): DecisionShape {
  if (item.questionKind === "allow") return "allow";
  if (item.questionKind === "confirm_done") return "confirm_done";
  if ((item.questionChoices?.length ?? 0) > 0) return "choices";
  const question = item.question?.trim() ?? "";
  if (FAILED_RUN_ASK.test(question)) return "failed_run";
  if (RERUN_ASK.test(question)) return "rerun";
  // Approval wording is judged on the last sentence, where the ask is. Anything that offers a
  // choice, asks for a detail or asks more than one thing needs words, not a yes or no.
  const last = question.split(/(?<=[.!?])\s+/u).at(-1) ?? "";
  if ((question.match(/\?/gu)?.length ?? 0) > 1) return "question";
  if (/, or\b/iu.test(last) || OPEN_ASK.test(last)) return "question";
  return APPROVAL_ASK.test(last) ? "approval" : "question";
}

/**
 * The answers a Needs you card offers. A worker's own choices come first, each sent back to it as
 * the owner's answer; a question whose problem went away can be closed as handled. Pass `question` to
 * get labels that match what the item needs (see `decisionShape`); without it a bare question
 * keeps the old Run It Again.
 */
export function answerChoices(
  item: Pick<DirectorItem, "questionKind" | "questionChoices" | "sourceClearedAt"> & {
    readonly question?: string | null;
  },
): ReadonlyArray<AnswerChoice> {
  const handled: AnswerChoice[] = item.sourceClearedAt
    ? [{ key: "handled", decision: "approve", label: "Already Handled" }]
    : [];
  const offered = item.questionChoices ?? [];
  if (offered.length > 0 && item.questionKind !== "allow")
    return [
      ...offered.map((choice, index): AnswerChoice => ({
        key: `choice-${index}`,
        decision: "retry",
        label: choice,
        note: choice,
      })),
      ...handled,
      { key: "cancel", decision: "cancel", label: "Cancel" },
    ];
  switch (item.questionKind) {
    case "confirm_done":
      return [
        { key: "approve", decision: "approve", label: "Looks Done" },
        { key: "retry", decision: "retry", label: "Run It Again" },
        { key: "cancel", decision: "cancel", label: "Cancel" },
      ];
    case "allow":
      return [
        { key: "approve", decision: "approve", label: "Allow It" },
        ...handled,
        { key: "cancel", decision: "cancel", label: "Don't" },
      ];
  }
  const cancel: AnswerChoice = { key: "cancel", decision: "cancel", label: "Cancel" };
  if (item.question == null)
    return [...handled, { key: "retry", decision: "retry", label: "Run It Again" }, cancel];
  switch (decisionShape(item)) {
    case "failed_run":
      return [...handled, { key: "retry", decision: "retry", label: "Retry Failed Run" }, cancel];
    case "approval":
      // Approve goes back to the worker as the owner's answer; it never touches a hard stop's approval,
      // which only `allow` items carry. Decline ends the item: a re-queue would mark it
      // owner-approved, and DirectorDecide treats that as run it anyway. A nuanced no goes through
      // Answer and Continue.
      return [
        ...handled,
        { key: "approve-yes", decision: "retry", label: "Approve", note: "Approved." },
        { key: "decline", decision: "cancel", label: "Decline", hint: "Cancels This Item" },
        { key: "answer", decision: "retry", label: "Answer and Continue", needsNote: true },
      ];
    case "question":
      return [
        ...handled,
        { key: "answer", decision: "retry", label: "Answer and Continue", needsNote: true },
        cancel,
      ];
    default:
      return [...handled, { key: "retry", decision: "retry", label: "Run It Again" }, cancel];
  }
}

/** Whether Owner can answer in his own words: anything but a hard stop's yes or no. */
export function canReply(item: Pick<DirectorItem, "questionKind">): boolean {
  return item.questionKind !== "allow";
}

const DAY_MS = 24 * 60 * 60_000;

/** Work that stopped in the last day without finishing, newest first, for Retry. */
export function stoppedRecently(
  board: Pick<DirectorBoard, "items">,
  nowMs: number,
): ReadonlyArray<DirectorItem> {
  return board.items
    .filter((item) => item.state === "failed" && nowMs - Date.parse(item.updatedAt) <= DAY_MS)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * The Not-now entry that closes a stopped card on Today. It carries the revision, so a retry that
 * stops again shows a fresh card, and it never hides the item's later questions.
 */
export const directorClosedKey = (item: Pick<DirectorItem, "id" | "revision">): string =>
  `director-closed:${item.id}:${item.revision}`;

/** `items` without the stopped cards closed on Today. */
export function withoutClosed<T extends Pick<DirectorItem, "id" | "revision">>(
  items: ReadonlyArray<T>,
  notNowKeys: ReadonlySet<string>,
): ReadonlyArray<T> {
  return items.filter((item) => !notNowKeys.has(directorClosedKey(item)));
}

export interface AgentCardGroup<T> {
  /** The agent the work is on, else the one that asked for it; null when it has neither yet. */
  readonly agentId: string | null;
  readonly items: ReadonlyArray<T>;
}

/**
 * Today's cards by agent: each agent once, in the order its first card came, keeping each agent's
 * cards in their order. Work with no agent yet comes last.
 */
export function groupItemsByAgent<
  T extends Pick<DirectorItem, "laneAgentId" | "requestedByAgentId">,
>(items: ReadonlyArray<T>): ReadonlyArray<AgentCardGroup<T>> {
  const groups = new Map<string | null, T[]>();
  for (const item of items) {
    const agentId = item.laneAgentId ?? item.requestedByAgentId ?? null;
    const group = groups.get(agentId) ?? [];
    group.push(item);
    groups.set(agentId, group);
  }
  const ordered = [...groups].map(([agentId, members]) => ({ agentId, items: members }));
  return [
    ...ordered.filter((group) => group.agentId !== null),
    ...ordered.filter((group) => group.agentId === null),
  ];
}

/**
 * The one answer a Needs You card leads with: the first choice that is not Cancel (Close sends
 * that). Null when the card offers nothing else.
 */
export function primaryAnswerKey(choices: ReadonlyArray<AnswerChoice>): string | null {
  return choices.find((choice) => choice.decision !== "cancel")?.key ?? null;
}

export interface LiveDay {
  /** Finished in the last day, newest first. */
  readonly done: ReadonlyArray<DirectorItem>;
  readonly doing: ReadonlyArray<DirectorItem>;
  readonly questions: number;
  readonly stopped: number;
  /** Null until the server has scanned pull requests, or for servers that predate it. */
  readonly pullRequests: number | null;
  readonly found: number;
}

/**
 * The Director's day from the live board, so its numbers always match the lists below it. The
 * daily digest is a morning snapshot and goes stale within hours.
 */
export function liveDay(
  board: Pick<DirectorBoard, "items" | "waitingOnYou">,
  nowMs: number,
): LiveDay {
  return {
    done: board.items
      .filter((item) => item.state === "done" && nowMs - Date.parse(item.updatedAt) <= DAY_MS)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    doing: board.items.filter((item) => item.state === "running" || item.state === "verifying"),
    questions: itemsNeedingYou(board).length,
    stopped: stoppedRecently(board, nowMs).length,
    pullRequests: board.waitingOnYou?.pullRequests?.length ?? null,
    found: board.waitingOnYou?.deferred.length ?? 0,
  };
}

/** Timeline kinds that say nothing to a person: wakes and lease renewals. */
const QUIET_EVENT_KINDS = new Set(["kernel.wake", "kernel.heartbeat", "item.renewed"]);

export interface FeedEntry {
  readonly sequence: number;
  readonly at: string;
  readonly actor: DirectorEvent["actor"];
  readonly text: string;
  readonly itemId: string | null;
  /** What suggest mode would have done; nothing happened. */
  readonly suggestion: boolean;
  /** The same line happened this many times in a row; the newest is shown. */
  readonly count: number;
}

const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})/g;

/** Shows a time from the timeline the way people read it, in their own time zone. */
const localTime = (iso: string) =>
  // @effect-diagnostics-next-line globalDate:off -- a stored ISO time read for display in the viewer's zone.
  new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/**
 * One timeline summary in plain words: agent ids become names, times become local clock times,
 * and the server's internal phrasing (the "Would:" prefix of suggest mode, "Director 2.0", who
 * "plans for the Director") becomes what a person would say.
 */
function plainSummary(
  summary: string,
  names: ReadonlyMap<string, string>,
  formatTime: (iso: string) => string = localTime,
): { readonly text: string; readonly suggestion: boolean } {
  const suggestion = summary.startsWith("Would: ");
  let text = nameAgents(suggestion ? summary.slice("Would: ".length) : summary, names);
  text = text.replace(ISO_TIME, (iso) => formatTime(iso));
  const planner = /^(.+) now plans for the Director\.$/.exec(text);
  if (planner)
    text =
      planner[1]!.trim().toLowerCase() === "director"
        ? "The Director agent now does the planning."
        : `${planner[1]} now does the Director's planning.`;
  if (text === "No agent plans for the Director now.")
    text = "No agent does the Director's planning now.";
  text = text
    .replace(
      /^Director 2\.0 is in shadow mode: it records what it would do and starts nothing\.$/,
      "The Director is in suggest mode: it proposes work and starts only what you say yes to.",
    )
    .replace(/starts only what Owner says yes to\.$/, "starts only what you say yes to.")
    .replace(/^Director 2\.0 is off\./, "The Director is off.")
    .replace(/^Director 2\.0 is on\b/, "The Director is on")
    .replaceAll("Director 2.0", "the Director");
  return { text: text.charAt(0).toUpperCase() + text.slice(1), suggestion };
}

/**
 * The Today feed from the Director's timeline: newest first, without the bookkeeping, in plain
 * words (see `plainSummary`), with a run of identical lines folded into one with a count.
 */
export function feedEntries(
  events: ReadonlyArray<DirectorEvent>,
  names: ReadonlyMap<string, string>,
  formatTime?: (iso: string) => string,
): ReadonlyArray<FeedEntry> {
  const seen = new Set<number>();
  const out: FeedEntry[] = [];
  for (const event of events
    .filter((event) => !QUIET_EVENT_KINDS.has(event.kind))
    .filter((event) => (seen.has(event.sequence) ? false : (seen.add(event.sequence), true)))
    .sort((a, b) => b.sequence - a.sequence)) {
    const { text, suggestion } = plainSummary(event.summary, names, formatTime);
    const previous = out.at(-1);
    if (
      previous &&
      previous.text === text &&
      previous.suggestion === suggestion &&
      previous.actor === event.actor
    ) {
      out[out.length - 1] = { ...previous, count: previous.count + 1 };
      continue;
    }
    out.push({
      sequence: event.sequence,
      at: event.at,
      actor: event.actor,
      itemId: event.itemId,
      text,
      suggestion,
      count: 1,
    });
  }
  return out;
}

/** Replaces each known agent id in `text` with that agent's name. */
export function nameAgents(text: string, names: ReadonlyMap<string, string>): string {
  let out = text;
  for (const [id, name] of names) if (id.length > 0) out = out.replaceAll(id, name);
  return out;
}

/** Money as people say it: "$0", "$4.50", "$12". */
export function formatUsd(value: number): string {
  if (value === 0) return "$0";
  return Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`;
}

export interface OutcomeSuggestion {
  readonly title: string;
  /** Where the suggestion came from, in plain words. */
  readonly source: string;
}

/**
 * First-run suggestions for what the Director should own: active agent goals, then enabled
 * schedules (a schedule whose last run failed first, since that is work going undone), skipping
 * anything already an outcome. At most six, no repeats.
 */
export function outcomeSuggestions(input: {
  readonly goals: ReadonlyArray<{ readonly title: string; readonly status: string }>;
  readonly schedules: ReadonlyArray<{
    readonly title: string;
    readonly enabled: boolean;
    readonly lastRunStatus?: string | null;
  }>;
  readonly existing: ReadonlyArray<string>;
}): ReadonlyArray<OutcomeSuggestion> {
  const taken = new Set(input.existing.map((title) => title.trim().toLowerCase()));
  const out: OutcomeSuggestion[] = [];
  const add = (title: string, source: string) => {
    const key = title.trim().toLowerCase();
    if (key.length === 0 || taken.has(key) || out.length >= 6) return;
    taken.add(key);
    out.push({ title: title.trim(), source });
  };
  for (const goal of input.goals) if (goal.status === "active") add(goal.title, "From a goal");
  const schedules = input.schedules
    .filter((schedule) => schedule.enabled)
    .sort(
      (a, b) =>
        Number(b.lastRunStatus === "failed" || b.lastRunStatus === "blocked") -
        Number(a.lastRunStatus === "failed" || a.lastRunStatus === "blocked"),
    );
  for (const schedule of schedules)
    add(
      schedule.title,
      schedule.lastRunStatus === "failed" || schedule.lastRunStatus === "blocked"
        ? "From a schedule that is stuck"
        : "From a schedule",
    );
  return out;
}

/** The outcomes typed on the first-run screen: trimmed, no blanks or repeats, at most five. */
export function cleanOutcomes(lines: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const title = line.trim().slice(0, 200);
    const key = title.toLowerCase();
    if (title.length === 0 || seen.has(key)) continue;
    seen.add(key);
    out.push(title);
  }
  return out.slice(0, 5);
}

/** Today's spend as a share of the daily budget, 0-100, or null with no budget. */
export function budgetUsedPercent(
  board: Pick<DirectorBoard, "spentTodayUsd" | "limits">,
): number | null {
  const cap = board.limits.dailyBudgetUsd;
  if (cap === null || cap <= 0) return null;
  return Math.min(100, Math.round((board.spentTodayUsd / cap) * 100));
}

export interface VoiceAsk {
  readonly sequence: number;
  readonly at: string;
  /** What was said, in the owner's words. */
  readonly text: string;
  /** Why the voice would not do it, when it said. */
  readonly why: string | null;
}

const VOICE_ASK_SHOWN_MS = 24 * 60 * 60_000;

/**
 * Things asked by voice that the voice will not do (spending, deleting, client messages,
 * secrets, hard stops): each is a Needs you card until it is marked done, for a day at most.
 */
export function voiceAsks(
  events: ReadonlyArray<DirectorEvent>,
  done: ReadonlySet<number>,
  nowMs: number,
): ReadonlyArray<VoiceAsk> {
  const seen = new Set<number>();
  return events
    .filter((event) => event.kind === "voice.needs_screen" && !done.has(event.sequence))
    .filter((event) => nowMs - Date.parse(event.at) < VOICE_ASK_SHOWN_MS)
    .filter((event) => (seen.has(event.sequence) ? false : (seen.add(event.sequence), true)))
    .sort((a, b) => a.sequence - b.sequence)
    .map((event) => {
      let detail: { utterance?: unknown; why?: unknown } = {};
      try {
        detail = event.detail ? (JSON.parse(event.detail) as typeof detail) : {};
      } catch {
        detail = {};
      }
      return {
        sequence: event.sequence,
        at: event.at,
        text:
          typeof detail.utterance === "string" && detail.utterance
            ? detail.utterance
            : event.summary,
        why: typeof detail.why === "string" && detail.why ? detail.why : null,
      };
    });
}

export interface DirectorNeed {
  /** Stays the same while the need stands, so "read" sticks to it. */
  readonly key: string;
  readonly kind:
    | "question"
    | "suggestion"
    | "stopped"
    | "pull_request"
    | "external_question"
    | "voice";
  /** What kind of thing it is, in plain words: "Director asks". */
  readonly label: string;
  readonly text: string;
  readonly at: string;
  /** Changes when the need has news (a new question, another try), so it shows as unread again. */
  readonly signature: string;
}

/**
 * Everything on the Director's board that needs the owner, oldest first: its questions,
 * suggestions waiting for a yes, work that stopped, pull requests left for the owner, and things
 * asked by voice. Today's count and the bell both read this, so they always agree.
 */
export function directorNeeds(
  board: Pick<DirectorBoard, "items" | "mode" | "waitingOnYou" | "recentEvents" | "generatedAt">,
  input: {
    readonly asideKeys: ReadonlySet<string>;
    readonly voiceDone: ReadonlySet<number>;
    readonly nowMs: number;
    /** Not-now keys, so a stopped card closed on Today leaves the bell too. */
    readonly notNowKeys?: ReadonlySet<string>;
  },
): ReadonlyArray<DirectorNeed> {
  const scannedAt = board.waitingOnYou?.scannedAt ?? board.generatedAt;
  return [
    ...voiceAsks(board.recentEvents, input.voiceDone, input.nowMs).map((ask): DirectorNeed => ({
      key: `voice:${ask.sequence}`,
      kind: "voice",
      label: "Finish this on screen",
      text: ask.text,
      at: ask.at,
      signature: String(ask.sequence),
    })),
    ...suggestionItems(board, input.asideKeys).waiting.map((item): DirectorNeed => ({
      key: `suggestion:${item.id}`,
      kind: "suggestion",
      label: "Director suggests",
      text: item.title,
      at: item.createdAt,
      signature: suggestionKey(item),
    })),
    ...itemsNeedingYou(board).map((item): DirectorNeed => ({
      key: `question:${item.id}`,
      kind: "question",
      label: item.questionKind === "allow" ? "Director needs your OK" : "Director asks",
      text: plainAsk(item),
      at: item.updatedAt,
      signature: `${item.question ?? ""}:${item.attempts}`,
    })),
    ...withoutClosed(stoppedRecently(board, input.nowMs), input.notNowKeys ?? new Set()).map(
      (item): DirectorNeed => ({
        key: `stopped:${item.id}`,
        kind: "stopped",
        label: "Stopped, can run again",
        text: item.title,
        at: item.updatedAt,
        signature: `${item.attempts}:${item.updatedAt}`,
      }),
    ),
    ...(board.waitingOnYou?.pullRequests ?? []).map((pr): DirectorNeed => ({
      key: `pr:${pr.url}`,
      kind: "pull_request",
      label: "Pull request waits on you",
      text: `${pr.title} (${pr.repo} #${pr.number})`,
      at: scannedAt,
      signature: pr.url,
    })),
    ...(board.waitingOnYou?.externalQuestions ?? []).map((q): DirectorNeed => ({
      key: `externalInbox:${q.id}`,
      kind: "external_question",
      label: q.clientName ? `Team Inbox asks about ${q.clientName}` : "Team Inbox asks",
      text: q.question,
      at: q.createdAt,
      signature: q.id,
    })),
  ];
}

const COMMAND_REASON_TEXT: Readonly<Record<string, string>> = {
  not_found:
    "It is no longer on the board. It may have finished or been removed on another device.",
  invalid_state: "It has moved on since this screen loaded. Check the latest state and try again.",
  invalid_agent: "That agent cannot take work. Pick another one.",
  invalid_dependency: "It depends on work that cannot run.",
  invalid_evidence:
    "A merged pull request line needs the pull request's link, such as https://github.com/owner/repo/pull/123.",
  fan_out_limit: "It already has as many helpers as it may have.",
  model_not_allowed: "That lane's work runs only on the Claude accounts. Pick a Claude model.",
  conflict: "Someone changed it at the same time. Try again.",
  storage: "The server could not save it. Try again.",
};

/** Why a `director.command` failed, in plain words. */
export function directorCommandErrorText(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  if (error && typeof error === "object" && "reason" in error) {
    const text = COMMAND_REASON_TEXT[String((error as { reason: unknown }).reason)];
    if (text) return text;
  }
  return "The server did not answer. Check your connection and try again.";
}

/** The put-aside list a device saved before it moved to the server, as today's keys. */
export function legacySuggestionsAside(stored: unknown): ReadonlyArray<string> {
  let value = stored;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  return (value as ReadonlyArray<unknown>).flatMap((key) => {
    const current = typeof key === "string" ? suggestionKeyFromLegacy(key) : null;
    return current === null ? [] : [current];
  });
}

export interface DirectorDigestView {
  readonly at: string;
  readonly summary: string;
  readonly done: ReadonlyArray<string>;
  readonly doing: ReadonlyArray<string>;
  readonly dryRun: boolean;
}

const strings = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];

/**
 * The Director's daily digest for Today: what it did, what it is doing; what needs Owner is the
 * Needs you list itself. Only today's (within a day), so an old digest never reads as current.
 */
export function directorDigest(
  board: Pick<DirectorBoard, "digest">,
  nowMs: number,
): DirectorDigestView | null {
  const event = board.digest;
  if (!event || nowMs - Date.parse(event.at) > 24 * 60 * 60_000) return null;
  let detail: { done?: unknown; doing?: unknown; dryRun?: unknown } = {};
  try {
    detail = event.detail ? (JSON.parse(event.detail) as typeof detail) : {};
  } catch {
    detail = {};
  }
  return {
    at: event.at,
    summary: event.summary,
    done: strings(detail.done),
    doing: strings(detail.doing),
    dryRun: detail.dryRun === true,
  };
}

/** The heading for agents and questions with no place in the organisation file. */
export const NO_DEPARTMENT = "No Department";

export type OrgProfile = Pick<WorkbenchAgentProfile, "id" | "org">;

export interface DepartmentGroup<T> {
  readonly company: string | null;
  readonly department: string;
  readonly members: ReadonlyArray<T>;
}

/**
 * Agents by company, then department, in name order, keeping each department's input order. With
 * a company chosen only its departments are kept. The agents without a place come last under
 * "No Department", and only while no company is chosen; `keep` (the Director) is never filtered
 * out, so the agent everything reports to stays on screen.
 */
export function groupByDepartment<T extends { readonly profile: OrgProfile }>(
  agents: ReadonlyArray<T>,
  company: string | null,
  keep: string | null = null,
): ReadonlyArray<DepartmentGroup<T>> {
  const groups = new Map<string, { company: string | null; department: string; members: T[] }>();
  for (const agent of agents) {
    const org = agent.profile.org;
    const kept = agent.profile.id === keep;
    if (company !== null && org?.company !== company && !kept) continue;
    const place = org && (company === null || org.company === company) ? org : null;
    const key = place ? JSON.stringify([place.company, place.department]) : "";
    const group = groups.get(key) ?? {
      company: place?.company ?? null,
      department: place?.department ?? NO_DEPARTMENT,
      members: [],
    };
    group.members.push(agent);
    groups.set(key, group);
  }
  return [...groups.values()].sort(
    (a, b) =>
      Number(a.company === null) - Number(b.company === null) ||
      (a.company ?? "").localeCompare(b.company ?? "") ||
      a.department.localeCompare(b.department),
  );
}

/**
 * Questions waiting on the owner by the department of the agent the work is on (or, with no
 * agent yet, the one that asked for it). A chosen company keeps only its own departments.
 */
export function needsByDepartment(
  items: ReadonlyArray<DirectorItem>,
  profiles: ReadonlyMap<string, OrgProfile>,
  company: string | null,
): ReadonlyArray<DepartmentGroup<DirectorItem>> {
  const placed = items.map((item) => {
    const owner = item.laneAgentId ?? item.requestedByAgentId ?? null;
    return { profile: { id: item.id, org: owner ? profiles.get(owner)?.org : undefined }, item };
  });
  return groupByDepartment(placed, company).map((group) => ({
    ...group,
    members: group.members.map((entry) => entry.item),
  }));
}

/**
 * What makes two questions answerable together: the same kind and the same offered choices, so
 * one answer means the same thing on each.
 */
export function batchKey(item: Pick<DirectorItem, "questionKind" | "questionChoices">): string {
  return JSON.stringify([item.questionKind, item.questionChoices ?? []]);
}

/**
 * The answers a batch offers: the ones every selected question shares. "Already Handled" is left
 * out, since it only fits a question whose problem went away.
 */
export function batchChoices(
  items: ReadonlyArray<Pick<DirectorItem, "questionKind" | "questionChoices">>,
): ReadonlyArray<AnswerChoice> {
  const first = items[0];
  if (!first || items.some((item) => batchKey(item) !== batchKey(first))) return [];
  // Labels stay generic: the questions in a batch can each need something different.
  return answerChoices({
    questionKind: first.questionKind,
    questionChoices: first.questionChoices,
    sourceClearedAt: null,
  });
}
