import type {
  AgentApproval,
  AgentTaskItem,
  DirectorBoard,
  DirectorItem,
  DirectorWaitingPullRequest,
  DirectorWaitingExternalQuestion,
} from "@t3tools/contracts";
import {
  DIRECTOR_NOT_NOW_MS,
  decisionShape,
  directorHandling,
  itemsNeedingYou,
  splitDirectorNotNow,
  stoppedRecently,
  suggestionItems,
  withoutClosed,
  type VoiceAsk,
} from "./director2Board.ts";
import { inboxKeys, shortHash } from "./inboxState.ts";
export type OtherDecisionSource =
  | { kind: "approval"; approval: AgentApproval }
  | { kind: "task"; task: AgentTaskItem }
  | { kind: "voice"; ask: VoiceAsk }
  | { kind: "pr"; pr: DirectorWaitingPullRequest }
  | { kind: "externalInbox"; question: DirectorWaitingExternalQuestion };

const minorWords = new Set("a an and as at but by for in of on or the to vs via".split(" "));

/**
 * The reply marker, only when it counts: a reply strictly after the shown question was asked.
 * The portal attaches the newest outbound reply to a folded card, which can predate the newest
 * question (Q1 Monday, reply Tuesday, Q2 Wednesday): that reply does not answer Q2, so the card
 * stays as urgent as it was. Unparseable dates count as not replied.
 */
export function externalRepliedSinceAsked<
  T extends { readonly at: string; readonly by: string },
>(question: {
  readonly createdAt: string;
  readonly repliedSinceAsked?: T | null | undefined;
}): T | null {
  const replied = question.repliedSinceAsked;
  if (!replied) return null;
  const repliedAt = Date.parse(replied.at);
  const askedAt = Date.parse(question.createdAt);
  if (!Number.isFinite(repliedAt) || !Number.isFinite(askedAt)) return null;
  return repliedAt > askedAt ? replied : null;
}

export function titleCaseLabel(text: string) {
  const words = [...text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}’']*/gu)];
  let index = 0;
  return text.replace(/[\p{L}\p{N}][\p{L}\p{N}’']*/gu, (word) => {
    const inner = ++index > 1 && index < words.length;
    if (inner && minorWords.has(word.toLowerCase())) return word.toLowerCase();
    return word.charAt(0).toUpperCase() + word.slice(1);
  });
}

/**
 * Maps a bell / notification key (`director:question:<id>`, `director:externalInbox:<id>`,
 * `director:pr:<url>`, `director:voice:<seq>`, `approval:<kind>:<id>`, or an already-normalized
 * decision key) to the matching `calmInbox` decision key (`<id>`, `externalInbox:<id>`, `pr:<url>`,
 * `voice:<seq>`, `approval:<id>`, `task:<key>`). Returns null for unknown keys.
 */
export function directorNoticeTarget(key: string): string | null {
  const trimmed = key.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("director:")) {
    const rest = trimmed.slice("director:".length);
    for (const prefix of ["question:", "suggestion:", "stopped:"]) {
      if (rest.startsWith(prefix)) {
        const id = rest.slice(prefix.length).trim();
        return id || null;
      }
    }
    for (const prefix of ["externalInbox:", "pr:", "voice:"]) {
      if (rest.startsWith(prefix)) {
        const value = rest.slice(prefix.length).trim();
        return value ? `${prefix}${value}` : null;
      }
    }
    return null;
  }
  if (trimmed.startsWith("approval:")) {
    const rest = trimmed.slice("approval:".length);
    const secondColon = rest.indexOf(":");
    const id = (secondColon >= 0 ? rest.slice(secondColon + 1) : rest).trim();
    return id ? `approval:${id}` : null;
  }
  if (
    trimmed.startsWith("externalInbox:") ||
    trimmed.startsWith("pr:") ||
    trimmed.startsWith("voice:") ||
    trimmed.startsWith("task:")
  ) {
    const value = trimmed.slice(trimmed.indexOf(":") + 1).trim();
    return value ? trimmed : null;
  }
  if (trimmed.startsWith("item_")) return trimmed;
  return null;
}

// Non-board sources (thread titles, voice transcripts, task summaries) can contain tool output too.
const diagnostic =
  /\b(?:\w*Error:|fatal:|grep:|rg:|Traceback|ENOENT|EACCES|ECONNREFUSED|SQLITE_\w+|exit(?:ed)? (?:code|status)|command failed)|(?:^|\s)at (?:async )?\S+\s*\(|&&|\|\|/i;
const hostPath =
  /(?:^|[\s="'([])(?:~\/|\/(?:Users|home|var|tmp|etc|opt|private|proc|sys|dev|usr|root|srv|mnt)\b|file:\/\/\/|[A-Za-z]:\\|\.\.?\/|~\w+\/|\/[\w.-]+\/[\w.-])|\S+:\d+:\d+/;
// An environment assignment (`PORTAL_KEY=abc`) can carry a secret once inline code is unwrapped.
const envAssignment = /\b[A-Z][A-Z0-9_]{2,}=\S/;
const shellCommand =
  /(?:^\s*(?:[$>]\s+|(?:cat|ls|cd|rg|grep|sed|awk|bash|sh|curl|jq|sqlite3)\s+|(?:git|pnpm|npm|bun|vp|node|python3?|gh)\s+(?:-[a-zA-Z-]|status\b|diff\b|reset\b|rebase\b|fetch\b|merge\b|stash\b|log\b|checkout\b|commit\b|push\b|pull\b|worktree\b|install\b|run\b|exec\b|test\b|pr\b|\S*\/))|\b(?:rg|grep|sed|awk|bash|sh|git|curl|pnpm|npm|bun|vp|node|python3?)\s+-[a-zA-Z-])/i;

export function calmText(value: string | null | undefined, fallback: string): string {
  const withoutFences = (value ?? "").replace(/(?:`{3}|~{3})[\s\S]*?(?:`{3}|~{3}|$)/gu, "\n");
  const prose: string[] = [];
  for (const raw of withoutFences.trim().split(/\r?\n/)) {
    const line = raw
      .trim()
      .replace(/^[-*•]\s+/u, "")
      .replace(/^#+\s+/u, "")
      .replace(/`([^`\n]+)`/gu, "$1")
      .replace(/`/gu, "")
      .trim();
    if (!line) continue;
    if (
      diagnostic.test(line) ||
      hostPath.test(line) ||
      shellCommand.test(line) ||
      envAssignment.test(line)
    )
      continue;
    prose.push(line);
  }
  return prose.join(" ").replace(/\s+/g, " ").trim() || fallback;
}

type BoardDecision = {
  kind: "question" | "suggestion" | "stopped";
  item: DirectorItem;
  /** Check-ins whose ask only points at this item, shown on it as context instead of a card. */
  checkIns?: ReadonlyArray<AgentTaskItem>;
};

/** The Decide list's sections, in the order they show. */
const DECISION_GROUPS = [
  { group: "client-replies", label: "Client Replies" },
  { group: "approvals", label: "Approvals" },
  { group: "questions", label: "Questions" },
  { group: "access", label: "Access and Sign-Ins" },
  { group: "other", label: "Other" },
] as const;
export type DecisionGroup = (typeof DECISION_GROUPS)[number]["group"];

/** An ask waiting longer than this is marked Stale and sorts after fresh ones in its group. */
const DECISION_STALE_AFTER_MS = 5 * 86_400_000;

export type DecisionUrgencyReason = "client_waiting" | "money" | "outage" | "sign_in" | "urgent";

export type DecisionFilter = "all" | "urgent" | "approvals" | "prs" | "questions";

export const DECISION_FILTERS: ReadonlyArray<{
  readonly id: DecisionFilter;
  readonly label: string;
}> = [
  { id: "all", label: "All" },
  { id: "urgent", label: "Urgent" },
  { id: "approvals", label: "Approvals" },
  { id: "prs", label: "PRs" },
  { id: "questions", label: "Questions" },
];

type Decision = (BoardDecision | OtherDecisionSource) & {
  key: string;
  rank: number;
  at: string;
  group: DecisionGroup;
  stale: boolean;
  urgent: boolean;
  urgencyReason: DecisionUrgencyReason | null;
  urgencyLabel: string | null;
};
export type CalmDecisionEntry = Decision;
const priority = { urgent: 0, high: 1, normal: 2, low: 3 };

/** How long something has waited, short: "Under 1m", "12m", "3h", "4d". */
function formatWaitAge(ageMinutes: number): string {
  if (ageMinutes < 1) return "Under 1m";
  if (ageMinutes < 60) return `${ageMinutes}m`;
  const hours = Math.floor(ageMinutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** The age chip for a decision, or null when it carries no usable time. */
export function decisionAge(at: string, nowMs: number): string | null {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return null;
  return formatWaitAge(Math.max(0, Math.floor((nowMs - ms) / 60_000)));
}

// "Reconnect" counts only next to an account ("reconnect Google"), and an expired session or token
// only after a sign-in word, so "reconnect with the couple" and "the promo token expired" stay out.
const ACCESS_ASK =
  /\b(?:sign[- ]?ins?|log[- ]?ins?|re-?auth\w*|reconnect(?:s|ed|ing)?(?: (?:the|your|my|its|our|their))? (?:google|gmail|accounts?|integrations?|search console|stripe|missive|github|vercel)|credentials?|passwords?|api keys?|oauth|two-step|2fa|verification codes?|(?:sign[- ]?in|log[- ]?in|access|auth\w*) (?:session|token) (?:has )?expired|expired (?:sign[- ]?in|log[- ]?in|access|auth\w*) (?:session|token))\b/iu;
const CLIENT_SUBJECT =
  /\b(?:clients?|client's|couples?|couple's|leads?|inquir(?:y|ies|ed)|re-inquired|brides?|grooms?)\b/iu;
const CLIENT_ACT =
  /\b(?:repl(?:y|ies|ied)|drafts?|messages?|emails?|texts?|quote|decline|respond|send|sent)\b/iu;

function textGroup(text: string, approval: boolean): DecisionGroup {
  if (CLIENT_SUBJECT.test(text) && CLIENT_ACT.test(text)) return "client-replies";
  if (ACCESS_ASK.test(text)) return "access";
  return approval ? "approvals" : "questions";
}

/** True when Decide files this board question under Access and Sign-Ins. */
export function isAccessQuestion(item: DirectorItem): boolean {
  return decisionGroup({ kind: "question", item }) === "access";
}

/** Which Decide section a decision belongs in. Unsure goes to Questions, then Other. */
function decisionGroup(decision: BoardDecision | OtherDecisionSource): DecisionGroup {
  switch (decision.kind) {
    case "externalInbox":
      return "client-replies";
    case "pr":
    case "approval":
    case "suggestion":
      return "approvals";
    case "voice":
      return "questions";
    case "stopped":
      return "other";
    case "task": {
      const { task } = decision;
      if (task.access) return task.access.kind === "spend" ? "approvals" : "access";
      if (task.need === "approval" || task.need === "plan") return "approvals";
      if (task.need === "failed" || task.need === "uncertain") return "other";
      return textGroup(`${task.title} ${task.detail ?? ""}`, false);
    }
    case "question": {
      const { item } = decision;
      const text = `${item.title} ${item.question ?? ""}`;
      if (item.questionKind === "allow") {
        return CLIENT_SUBJECT.test(text) && CLIENT_ACT.test(text) ? "client-replies" : "approvals";
      }
      return textGroup(text, decisionShape(item) === "approval");
    }
  }
}

const URGENCY_SIGN_IN =
  /\b(sign(?:ed)?[ -]?(?:in|out)|log(?:ged)?[ -]?(?:in|out)|re-?authenticate|expired (?:sign-in|login|token|session|credentials?))\b/i;
const URGENCY_MONEY = /\b(payments?|refunds?|invoices?|purchases?|billing)\b/i;
const URGENCY_OUTAGE =
  /\b(outages?|site down|not answering|health probe|failure spike|service unavailable|502|503)\b/i;
const PR_MENTION = /\b(?:PR|pull request)\s*#?\d+/i;

function classifyDecisionUrgency(decision: BoardDecision | OtherDecisionSource): {
  urgent: boolean;
  urgencyReason: DecisionUrgencyReason | null;
  urgencyLabel: string | null;
} {
  const none = { urgent: false, urgencyReason: null, urgencyLabel: null };
  switch (decision.kind) {
    case "externalInbox":
      return decision.question.urgent
        ? { urgent: true, urgencyReason: "client_waiting", urgencyLabel: "Client waiting" }
        : none;
    case "approval":
      if (decision.approval._tag === "spend")
        return { urgent: true, urgencyReason: "money", urgencyLabel: "Money" };
      if (decision.approval._tag === "sign_in")
        return { urgent: true, urgencyReason: "sign_in", urgencyLabel: "Sign-in" };
      return none;
    case "task":
      if (decision.task.access?.kind === "spend")
        return { urgent: true, urgencyReason: "money", urgencyLabel: "Money" };
      if (decision.task.access?.kind === "sign-in")
        return { urgent: true, urgencyReason: "sign_in", urgencyLabel: "Sign-in" };
      if (decision.task.runaway)
        return { urgent: true, urgencyReason: "urgent", urgencyLabel: "Urgent" };
      return none;
    case "pr":
    case "voice":
      return none;
    case "question":
    case "suggestion":
    case "stopped": {
      const { item } = decision;
      const error = item.lastError ?? "";
      const question = item.question ?? "";
      if (error === "Hard stop: client message.")
        return { urgent: true, urgencyReason: "client_waiting", urgencyLabel: "Client waiting" };
      if (
        error === "Hard stop: purchase." ||
        error === "Hard stop: pricing billing." ||
        error === "Item budget reached."
      )
        return { urgent: true, urgencyReason: "money", urgencyLabel: "Money" };
      if (
        URGENCY_OUTAGE.test(question) ||
        URGENCY_OUTAGE.test(error) ||
        URGENCY_OUTAGE.test(item.title)
      )
        return { urgent: true, urgencyReason: "outage", urgencyLabel: "Outage" };
      if (URGENCY_SIGN_IN.test(question))
        return { urgent: true, urgencyReason: "sign_in", urgencyLabel: "Sign-in" };
      if (URGENCY_MONEY.test(question))
        return { urgent: true, urgencyReason: "money", urgencyLabel: "Money" };
      if (item.priority === "urgent")
        return { urgent: true, urgencyReason: "urgent", urgencyLabel: "Urgent" };
      return none;
    }
  }
}

/** Whether a calmInbox decision matches a Today triage filter chip. */
export function matchesDecisionFilter(entry: CalmDecisionEntry, filter: DecisionFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "urgent":
      return entry.urgent;
    case "approvals":
      return (entry.group === "approvals" && entry.kind !== "pr") || entry.kind === "approval";
    case "prs":
      return (
        entry.kind === "pr" ||
        ((entry.kind === "question" || entry.kind === "suggestion") &&
          PR_MENTION.test(`${entry.item.title} ${entry.item.question ?? ""}`))
      );
    case "questions":
      return (
        entry.group === "questions" ||
        entry.group === "client-replies" ||
        entry.kind === "externalInbox" ||
        entry.kind === "voice"
      );
  }
}

const NOT_NOW_TASK_KEY_MAX = 160;
const NOT_NOW_OTHER_KEY_MAX = 180;

function taskNotNowKey(task: AgentTaskItem): string {
  const key = `${task.key}|${task.request?.id ?? task.checkInId ?? task.updatedAt ?? ""}`.trim();
  return key.length > NOT_NOW_TASK_KEY_MAX ? `${key.slice(0, 120)}~${shortHash(key)}` : key;
}

/** Shared server-persisted Not Now key for non-board Today decisions (synced across Web & Mobile). */
export function otherDecisionNotNowKey(source: OtherDecisionSource): string {
  let key: string;
  switch (source.kind) {
    case "approval": {
      const kind =
        source.approval._tag === "secret_use"
          ? "secret"
          : source.approval._tag === "sign_in"
            ? "sign-in"
            : "spend";
      key = `access:${kind}:${source.approval.id}`;
      break;
    }
    case "task":
      if (source.task.section === "working") {
        key = `working:${source.task.key}|${source.task.startedAt ?? ""}`;
        break;
      }
      key = source.task.access
        ? `access:${source.task.access.kind}:${source.task.access.requestId}`
        : taskNotNowKey(source.task);
      break;
    case "pr":
      key = `pr:${source.pr.url}`;
      break;
    case "externalInbox":
      key = `externalInbox:${source.question.id}`;
      break;
    case "voice":
      key = `voice:${source.ask.sequence}`;
      break;
  }
  return key.length > NOT_NOW_OTHER_KEY_MAX ? `${key.slice(0, 160)}~${shortHash(key)}` : key;
}

/** The stored key to remove with Bring Back, or null when this non-board request belongs on Today. */
export function otherDecisionHiddenKey(
  source: OtherDecisionSource,
  entries: ReadonlyArray<{ readonly key: string; readonly at: string }>,
  nowMs: number,
): string | null {
  const key = otherDecisionNotNowKey(source);
  const closed = `closed:${key}`;
  if (entries.some((entry) => entry.key === closed)) return closed;
  return entries.some(
    (entry) => entry.key === key && nowMs - Date.parse(entry.at) < DIRECTOR_NOT_NOW_MS,
  )
    ? key
    : null;
}

const FOLD_STOP_WORDS = new Set(
  "the and for you your please before after this that with from into have has can could would should will need needs item items board tracks tracked filed question".split(
    " ",
  ),
);
const contentWords = (text: string) =>
  (text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(
    (word) => !FOLD_STOP_WORDS.has(word),
  );

// Words match when one is the other or starts it ("renew" and "renewal"), from four letters.
const sameWord = (a: string, b: string) =>
  a === b || (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a)));

/**
 * A pure reminder/status meta-sentence that carries no new ask of its own (e.g.
 * "This was already asked on Dec 2 and is unchanged.", "Still waiting.", "Unchanged since Dec 2.").
 */
const STATUS_POINTER_SENTENCE =
  /^(?:(?:this|it|that|the\s+(?:ask|question|item|request))\s+)?(?:(?:was|is|has\s+been)\s+)?(?:already\s+(?:asked|filed|raised|logged|noted|tracked)|unchanged|still\s+(?:waiting|pending|open|unchanged|stands?)|same\s+as\s+(?:before|yesterday|earlier|previous)|no\s+(?:change|updates?|new\s+updates?)|nothing\s+new)(?:\s+(?:on|since|from|as\s+of)\s+[A-Za-z0-9,.\-/ ]{1,30})?(?:\s+and\s+(?:is\s+)?(?:still\s+)?(?:unchanged|open|pending|waiting|stands?))?[.!]?$/iu;

const STATUS_EXTRA_ASK_GUARD =
  /\?|(?:\b(?:also|plus|approve|send|pay|close|cancel|switch|rotate|renew|confirm|review|reply|quote|decline)\b)/iu;

function isStatusPointerSentence(sentence: string): boolean {
  const clean = sentence.replace(/\s+/g, " ").trim();
  if (!clean || STATUS_EXTRA_ASK_GUARD.test(clean)) return false;
  return STATUS_POINTER_SENTENCE.test(clean);
}

/**
 * True when every sentence in a check-in ask explicitly references one of `itemIds` (or is a
 * pure status-pointer meta-sentence with no extra ask). Used to safely auto-dismiss stale
 * check-ins whose referenced board items are all already `done`.
 */
export function checkInOnlyRefersToItems(text: string, itemIds: ReadonlySet<string>): boolean {
  const ask = text.trim();
  if (!ask || itemIds.size === 0) return false;
  const known = [...itemIds].map((id) => id.toLowerCase());
  const sentences = ask
    .split(/(?<=[.!?])\s+|\n+/u)
    .map((s) => s.trim())
    .filter(Boolean);
  if (sentences.length === 0) return false;
  let sawSubstantiveMatch = false;
  for (const sentence of sentences) {
    const lower = sentence.toLowerCase();
    const refsInSentence = lower.match(/\bitem_[a-z0-9_-]+\b/g) ?? [];
    if (refsInSentence.length > 0) {
      if (!refsInSentence.every((ref) => known.some((id) => id.startsWith(ref)))) return false;
      sawSubstantiveMatch = true;
      continue;
    }
    if (isStatusPointerSentence(sentence)) continue;
    return false;
  }
  return sawSubstantiveMatch;
}

/**
 * Whether a check-in's ask is only a pointer at one waiting board item, so the item's card can
 * carry it. It is judged on the whole ask (`askText`), never the one-sentence `detail`, and every
 * sentence, with the item's id taken out, must repeat the item's own title or question (or be a
 * pure status-pointer sentence like "This was already asked on Dec 2 and is unchanged."). An ask
 * that names a second item, was too long to send whole, or asks for anything else stays a card.
 */
export function checkInFoldsInto(
  task: Pick<AgentTaskItem, "itemRefs" | "askText">,
  item: DirectorItem,
): boolean {
  const refs = task.itemRefs ?? [];
  const ref = refs[0];
  if (refs.length !== 1 || ref === undefined || !item.id.toLowerCase().startsWith(ref))
    return false;
  const ask = task.askText?.trim() ?? "";
  if (!ask) return false;
  const itemWords = contentWords(`${item.title} ${item.question ?? ""}`);
  const refPattern = new RegExp(`\\b${ref}(?:-[0-9a-f-]+)?\\b`, "giu");
  let sawSubstantiveMatch = false;
  for (const sentence of ask.split(/(?<=[.!?])\s+/u)) {
    const stripped = sentence.replace(refPattern, " ").trim();
    if (isStatusPointerSentence(stripped)) continue;
    const words = contentWords(stripped);
    if (words.length === 0) continue;
    const shared = words.filter((word) => itemWords.some((other) => sameWord(word, other)));
    if (shared.length / words.length < 0.6) return false;
    sawSubstantiveMatch = true;
  }
  return sawSubstantiveMatch;
}

/**
 * Folds check-ins into the waiting question they point at. A folded card with earlier asks from
 * the same goal checks each earlier ask too: any earlier ask that also points at a waiting item
 * folds alongside it, and the newest non-folding earlier ask takes the card so nothing distinct is
 * lost.
 */
function foldCheckIns(
  tasks: ReadonlyArray<AgentTaskItem>,
  questions: ReadonlyArray<DirectorItem>,
  putOff: ReadonlySet<string>,
): { tasks: AgentTaskItem[]; folded: Map<string, AgentTaskItem[]> } {
  const folded = new Map<string, AgentTaskItem[]>();
  const kept: AgentTaskItem[] = [];
  const recordFold = (itemId: string, entry: AgentTaskItem) => {
    folded.set(itemId, [...(folded.get(itemId) ?? []), entry]);
  };
  for (const task of tasks) {
    const target =
      task.source === "check-in"
        ? questions.find((item) => checkInFoldsInto(task, item))
        : undefined;
    if (!target) {
      kept.push(task);
      continue;
    }
    recordFold(target.id, task);
    // Walk earlier asks from newest to oldest: fold any that also point at a waiting question,
    // skip any put off from their own card, and promote the first remaining distinct ask.
    const earlier = task.earlierAsks ?? [];
    const {
      itemRefs: _refs,
      askText: _ask,
      earlierAsks: _earlier,
      earlierAsksTotal: _total,
      ...base
    } = task;
    for (let index = 0; index < earlier.length; index++) {
      const next = earlier[index]!;
      const nextKey = `check-in:${next.checkInId}`;
      if (putOff.has(`${nextKey}|${next.checkInId}`)) continue;
      const promoted: AgentTaskItem = {
        ...base,
        key: nextKey,
        checkInId: next.checkInId,
        detail: next.detail,
        updatedAt: next.createdAt,
        ...(next.itemRefs && next.itemRefs.length > 0 ? { itemRefs: next.itemRefs } : {}),
        ...(next.askText ? { askText: next.askText } : {}),
      };
      const earlierTarget = questions.find((item) => checkInFoldsInto(promoted, item));
      if (earlierTarget) {
        recordFold(earlierTarget.id, promoted);
        continue;
      }
      const rest = earlier.slice(index + 1);
      const total = (task.earlierAsksTotal ?? earlier.length) - index - 1;
      kept.push({
        ...promoted,
        ...(rest.length > 0 ? { earlierAsks: rest, earlierAsksTotal: total } : {}),
      });
      break;
    }
  }
  return { tasks: kept, folded };
}

export function calmInbox(input: {
  board: DirectorBoard | null;
  nowMs: number;
  notNow: ReadonlyArray<{ key: string; at: string }>;
  aside: ReadonlySet<string>;
  approvals: ReadonlyArray<AgentApproval>;
  tasks: ReadonlyArray<AgentTaskItem>;
  voice: ReadonlyArray<VoiceAsk>;
  /**
   * Fold check-ins that only point at a waiting board item into that item. Only a client that
   * shows the item's `checkIns` may turn this on; otherwise the check-in would vanish.
   */
  foldCheckIns?: boolean;
}) {
  const { board, nowMs, notNow } = input;
  const decisions: Decision[] = [];
  const entry = (
    source: BoardDecision | OtherDecisionSource,
    key: string,
    rank: number,
    at: string,
  ): Decision => {
    const ms = Date.parse(at);
    return {
      ...source,
      key,
      rank,
      at,
      group: decisionGroup(source),
      stale: Number.isFinite(ms) && nowMs - ms > DECISION_STALE_AFTER_MS,
      ...classifyDecisionUrgency(source),
    };
  };
  let tasks: ReadonlyArray<AgentTaskItem> = input.tasks;
  let folded = new Map<string, AgentTaskItem[]>();
  const later: DirectorItem[] = [];
  const laterOther: Array<{
    readonly source: OtherDecisionSource;
    readonly key: string;
    readonly notNowKey: string;
    readonly closed: boolean;
  }> = [];
  const pushOther = (source: OtherDecisionSource, key: string, rank: number, at: string) => {
    const hidden = otherDecisionHiddenKey(source, notNow, nowMs);
    if (hidden) {
      laterOther.push({ source, key, notNowKey: hidden, closed: hidden.startsWith("closed:") });
      return;
    }
    decisions.push(entry(source, key, rank, at));
  };
  const handling = board ? directorHandling(board) : [];
  if (board) {
    const handledIds = new Set(handling.map((item) => item.id));
    const add = (kind: BoardDecision["kind"], items: ReadonlyArray<DirectorItem>) => {
      const split = splitDirectorNotNow(
        items.filter((item) => !handledIds.has(item.id)),
        notNow,
        nowMs,
      );
      later.push(...split.later);
      if (kind === "question" && input.foldCheckIns)
        ({ tasks, folded } = foldCheckIns(tasks, split.shown, inboxKeys(notNow)));
      for (const item of split.shown) {
        const checkIns = folded.get(item.id);
        decisions.push(
          entry(
            { kind, item, ...(kind === "question" && checkIns ? { checkIns } : {}) },
            item.id,
            priority[item.priority],
            // A job may run for days before it asks. Repeated asks retain their first timestamp.
            kind === "question"
              ? (item.questionFirstAskedAt ?? item.createdAt)
              : kind === "stopped"
                ? item.updatedAt
                : item.createdAt,
          ),
        );
      }
    };
    add("question", itemsNeedingYou(board));
    add("suggestion", suggestionItems(board, input.aside).waiting);
    add("stopped", withoutClosed(stoppedRecently(board, nowMs), inboxKeys(notNow)));
    for (const pr of board.waitingOnYou?.pullRequests ?? []) {
      pushOther(
        { kind: "pr", pr },
        "pr:" + pr.url,
        2,
        // The scan time is not how long a pull request has waited, so it carries no age.
        "",
      );
    }
    for (const question of board.waitingOnYou?.externalQuestions ?? []) {
      pushOther(
        { kind: "externalInbox", question },
        "externalInbox:" + question.id,
        // Someone already replied to the client: it sorts below the questions still waiting.
        externalRepliedSinceAsked(question) ? 2 : question.urgent ? 0 : 1,
        question.createdAt,
      );
    }
  }
  for (const approval of input.approvals) {
    pushOther({ kind: "approval", approval }, "approval:" + approval.id, 1, approval.createdAt);
  }
  for (const task of tasks) {
    pushOther(
      { kind: "task", task },
      "task:" + task.key,
      2,
      task.updatedAt ?? task.startedAt ?? "",
    );
  }
  for (const ask of input.voice) {
    pushOther({ kind: "voice", ask }, "voice:" + ask.sequence, 2, ask.at);
  }
  // Urgent items first, then by priority, then fresh before stale, then oldest first.
  decisions.sort(
    (a, b) =>
      Number(b.urgent) - Number(a.urgent) ||
      a.rank - b.rank ||
      Number(a.stale) - Number(b.stale) ||
      a.at.localeCompare(b.at) ||
      a.key.localeCompare(b.key),
  );
  const groups = DECISION_GROUPS.map(({ group, label }) => ({
    group,
    label,
    decisions: decisions.filter((decision) => decision.group === group),
  })).filter((section) => section.decisions.length > 0);
  return { decisions, groups, later, laterOther, handling };
}

export type CalmInbox = ReturnType<typeof calmInbox>;

export interface NeedsTriage {
  /** Waiting on an answer from you now. */
  readonly decide: ReadonlyArray<AgentTaskItem>;
  /** Runs that ended on an error: nothing is waiting, and Retry starts them again. */
  readonly stopped: ReadonlyArray<AgentTaskItem>;
  /** Questions nobody has answered for longer than the Older setting (a week by default). */
  readonly older: ReadonlyArray<AgentTaskItem>;
}

const isStopped = (item: AgentTaskItem) => item.need === "failed" || item.need === "uncertain";

/**
 * Sorts Needs you so one screen shows what is really waiting on you. Past `olderAfterDays` (the
 * server's `staleRequestOlderAfterDays`) a card is history rather than something to act on today.
 */
export function triageNeeds(
  items: ReadonlyArray<AgentTaskItem>,
  nowMs: number,
  olderAfterDays = 7,
): NeedsTriage {
  const olderAfterMs = olderAfterDays * 86_400_000;
  const decide: AgentTaskItem[] = [];
  const stopped: AgentTaskItem[] = [];
  const older: AgentTaskItem[] = [];
  for (const item of items) {
    const at = Date.parse(item.updatedAt ?? item.startedAt ?? "");
    if (!item.runaway && Number.isFinite(at) && nowMs - at > olderAfterMs) older.push(item);
    else if (isStopped(item)) stopped.push(item);
    else decide.push(item);
  }
  return { decide, stopped, older };
}

export interface ResolvedInlineThreadContext {
  readonly threadTitle: string | null;
  readonly latestAssistantPreview: string | null;
}

/**
 * Normalizes optional inline thread context for approval and decision cards.
 * Returns null when neither a thread title nor an assistant preview should be shown.
 */
export function resolveInlineThreadContext(input: {
  readonly threadTitle?: string | null | undefined;
  readonly latestAssistantPreview?: string | null | undefined;
  readonly calm?: boolean | undefined;
  readonly dedupeAgainst?: string | null | undefined;
}): ResolvedInlineThreadContext | null {
  const clean = (value: string | null | undefined): string | null => {
    const trimmed = value?.trim() ?? "";
    if (!trimmed) return null;
    if (input.calm) {
      const calmed = calmText(trimmed, "").trim();
      return calmed || null;
    }
    return trimmed;
  };
  const threadTitle = clean(input.threadTitle);
  let latestAssistantPreview = clean(input.latestAssistantPreview);
  if (latestAssistantPreview && input.dedupeAgainst) {
    const against = input.dedupeAgainst.replace(/\s+/g, " ").trim().toLowerCase();
    const previewNorm = latestAssistantPreview
      .replace(/…$/u, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    if (previewNorm.length > 0 && (against === previewNorm || against.startsWith(previewNorm))) {
      latestAssistantPreview = null;
    }
  }
  if (!threadTitle && !latestAssistantPreview) return null;
  return { threadTitle, latestAssistantPreview };
}

/** Last activity, distinct from total time spent working. */
export function sessionAge(iso: string, nowMs: number): string {
  const minutes = Math.floor((nowMs - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return "Just now";
  if (minutes < 60) return minutes + "m ago";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h ago";
  return Math.floor(minutes / 1440) + "d ago";
}
