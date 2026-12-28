import {
  type AgentApproval,
  type DirectorBoard,
  type DirectorItem,
  type DirectorItemId,
  SHARED_BROWSER_AGENT_ID,
  ThreadId,
  type VoiceDirectorAgendaItem,
  type VoiceDirectorScreenAction,
  type VoiceDirectorTriageState,
} from "@t3tools/contracts";
import { clientQuestionTitle } from "@t3tools/shared/clientQuestions";

import { cardDetail, cardTitle } from "./directorFocus.ts";
import { leftover } from "./voiceWholeSentence.ts";

const PROVIDER_AUTH_PATTERN =
  /\b(codex|openai|claude|anthropic|gemini|google|cursor|copilot|model provider|provider account)\b/i;
const SIGN_IN_PATTERN =
  /\b(sign[- ]?in|signed out|log[- ]?in|logged out|re-?auth|reconnect|oauth|credentials?|expired session|renew)\b/i;
const URL_PATTERN = /https?:\/\/[^\s<>()[\]"']+/i;

const OPEN_SCREEN_PREFIX =
  /^(?:please\s+)?(?:can you\s+|could you\s+|go ahead and\s+|let'?s\s+)?(?:open|show(?:\s+me)?|(?:pull|bring)\s+(?:(?:it|that|this)\s+)?up|take\s+me\s+to|launch|go\s+to|display|view|inspect|sign\s+(?:in|into))\b/i;
/** What people say before asking to see something. Anything else first is not a plain request. */
const SHOW_LEAD_IN =
  "^(?:(?:ok(?:ay)?|yes|yeah|sure|so|and|now|hey|hi|please|just|also|director|go ahead and|let'?s|let me|(?:can|could|would|will) you|(?:can|could|may) (?:i|we)|are you able to|is it possible to|i want to|i wanna|i(?:'d| would) like to|i need to)[,.]?\\s+)*";
const SHOW_VERB =
  "(?:open|show|see|view|watch|look at|display|launch|start|inspect|pull up|bring up|go to|take me to)(?:\\s+(?:up|me|us))*";
/** "Open the shared browser", but never "have an agent open a page in the shared browser". */
const SHARED_BROWSER_REQUEST = new RegExp(
  `${SHOW_LEAD_IN}${SHOW_VERB}\\s+(?:what(?:'?s| is) (?:(?:happening|going on|open) )?(?:in|on) )?(?:(?:the|a|an|your|our|my|that|this)\\s+)?(?:live\\s+)?shared?\\s+browser\\b(.*)$`,
  "i",
);
const PLAIN_BROWSER_REQUEST = new RegExp(
  `${SHOW_LEAD_IN}${SHOW_VERB}\\s+(?:(?:the|a|your|our)\\s+)?(?:live\\s+)?browser\\b(.*)$`,
  "i",
);
/** What may follow the request without asking for anything more. */
const NOTHING_MORE =
  /^(?:\s*,?\s*(?:up|now|again|please|for me|for us|too|as well|right now|real quick|director|window|screen|view|on (?:my|the|this) (?:screen|phone|iphone|computer|mac|laptop)|so (?:i|we) can (?:see|watch|look)(?: (?:it|this|that))?))*\s*[.!?]*$/i;
/** "Open it on my phone": every screen of the call shows it, so where adds nothing. */
const ON_THIS_SCREEN =
  /[,\s]+on\s+(?:my|the|this|our)\s+(?:screen|phone|iphone|computer|mac|macbook|laptop|ipad|tablet|desktop|pc|monitor)(?:[,\s]+(?:please|now|right now|for me|too|as well|again))*\s*[.!?]*$/i;
const WALKTHROUGH_PATTERN =
  /\b(start\s+triage|triage(?:\s+mode|\s+my\s+queue)?|walk\s+me\s+through|go\s+through\s+(?:what'?s\s+open|the\s+list|everything)|what(?:'s|\s+is)\s+(?:open|waiting|on\s+my\s+plate|left)|what\s+needs\s+(?:me|my\s+attention)|what\s+do\s+(?:we|i)\s+need\s+to\s+(?:do|tackle|handle)|show\s+(?:me\s+)?(?:today|my\s+queue|the\s+issues|what'?s\s+open))\b/i;
/**
 * "What needs Sam?" from Sam means "What needs me?". Only for reading the question: the words
 * themselves may go on to somebody for whom that is not the same thing.
 */
export const askedAsMe = (text: string, owner: string | null | undefined): string => {
  const first = owner?.trim().split(/\s+/)[0];
  if (!first) return text;
  const name = first.replace(/[$()*+./?[\\\]^{|}]/g, "\\$&");
  return text.replace(
    new RegExp(`\\b(need(?:s|ing)?)\\s+${name}(['’]s)?(?![\\p{L}\\p{M}\\p{N}'’])`, "giu"),
    (_, need: string, whose?: string) => `${need} ${whose ? "my" : "me"}`,
  );
};
/** What may stand around those words. "What do I need to do for the wedding" asks something else. */
const WALKTHROUGH_WORDS =
  /^(?:tell|show|give|see|what|what's|which|is|are|do|open|waiting|left|needs?|attention|my|our|on|in|with|today|today's|tonight|tomorrow|morning|afternoon|day|week|first|next|still|all|everything|anything|pending|approvals?|approve|it|that|that's|them|this|list|board|agenda|queue|items?|issues?|decisions?|mode|triage|start|by|one|before|call)$/;
const asksForWalkthrough = (text: string): boolean => {
  const found = WALKTHROUGH_PATTERN.exec(text);
  return (
    found !== null &&
    leftover(text.slice(0, found.index), WALKTHROUGH_WORDS).length === 0 &&
    leftover(text.slice(found.index + found[0].length), WALKTHROUGH_WORDS).length === 0
  );
};
const TRIAGE_NEXT_PATTERN =
  /^(?:please\s+)?(?:next(?:\s+(?:item|one|please))?|skip(?:\s+(?:this|it|to\s+next))?|move\s+on|what'?s\s+next|keep\s+going|continue(?:\s+triage)?)[.!?]*$/i;
const TRIAGE_PREV_PATTERN =
  /^(?:please\s+)?(?:previous(?:\s+(?:item|one))?|go\s+back|back(?:\s+one)?|last\s+one)[.!?]*$/i;
const TRIAGE_STOP_PATTERN =
  /^(?:please\s+)?(?:stop\s+triage|exit\s+triage|finish\s+triage|end\s+triage|done\s+with\s+triage|that'?s\s+enough)[.!?]*$/i;
const VISUAL_WORDS = /\b(visual|preview|screenshot|browser|website|page|site|mockup|design|ui)\b/i;
const THREAD_WORDS = /\b(thread|conversation|transcript|chat|logs?)\b/i;
const PR_WORDS = /\b(pr|pull\s+request|diff|github)\b/i;
/** The words each kind of "open that" is made of. Any other word names something else to look for. */
const SHOWING =
  "open|show|see|view|display|inspect|pull|bring|take|launch|start|look|at|screen|window|live|full";
const POINTING = "it|its|it's|that|that's|this|these|those|one";
const SIGN_IN_WORDS = new RegExp(
  `^(?:${SHOWING}|${POINTING}|do|sign|signin|in|into|log|login|auth|model|provider|providers|accounts?|page|codex|claude|gemini|openai|anthropic|my|your|our|with)$`,
);
const SEEING_WORDS = new RegExp(
  `^(?:${SHOWING}|${POINTING}|visual|visuals|preview|screenshots?|browser|website|page|site|mockups?|designs?|ui|agent's|agent|of)$`,
);
const READING_WORDS = new RegExp(
  `^(?:${SHOWING}|${POINTING}|thread|conversation|transcript|chat|logs?|director's|your|my|our|of)$`,
);
const ENTRY_WORDS = new RegExp(
  `^(?:${SHOWING}|${POINTING}|sign|in|into|log|login|pr|pull|request|diff|github|my|our|on|item|card)$`,
);
/** Whether every word beyond `known` is in what is about to open. */
const allNamed = (text: string, known: RegExp, title: string | null | undefined): boolean => {
  const names = leftover(title ?? "", /^$/);
  return leftover(text, known).every((word) => names.includes(word.replace(/'s$/, "")));
};

function firstUrl(text: string | null | undefined): string | null {
  if (!text) return null;
  const match = URL_PATTERN.exec(text);
  if (!match) return null;
  return match[0].replace(/[.,;:!?)]+$/, "");
}

function detectProviderId(text: string): string | null {
  const lower = text.toLowerCase();
  if (/\bcodex\b/.test(lower)) return "codex";
  if (/\bclaude\b/.test(lower)) return "claude";
  if (/\bgemini\b/.test(lower)) return "gemini";
  if (/\bopenai\b/.test(lower)) return "openai";
  if (/\banthropic\b/.test(lower)) return "anthropic";
  return null;
}

function isProviderSignInItem(item: DirectorItem): boolean {
  const combined = `${item.title} ${item.question ?? ""} ${item.lastError ?? ""}`;
  return SIGN_IN_PATTERN.test(combined) && PROVIDER_AUTH_PATTERN.test(combined);
}

function isWebSignInItem(item: DirectorItem): boolean {
  const combined = `${item.title} ${item.question ?? ""} ${item.lastError ?? ""}`;
  return SIGN_IN_PATTERN.test(combined) && !PROVIDER_AUTH_PATTERN.test(combined);
}

function actionForApproval(approval: AgentApproval, autoOpen = false): VoiceDirectorScreenAction {
  if (approval._tag === "sign_in") {
    return {
      kind: "open_sign_in",
      label: `Sign in to ${approval.host}`,
      detail: `${approval.agentLabel} hit a ${approval.wall.replace("_", " ")} wall`,
      autoOpen,
      requestId: approval.id,
      threadId: approval.threadId,
      tabId: approval.tabId,
      host: approval.host,
      url: approval.url,
    };
  }
  return {
    kind: "open_thread",
    label:
      approval._tag === "spend"
        ? `Review Spend (${approval.agentLabel})`
        : `Review Secret (${approval.agentLabel})`,
    detail:
      approval._tag === "spend"
        ? `${approval.amount} ${approval.currency} to ${approval.payee} · ${approval.purpose}`
        : `${approval.secretName}${approval.purpose ? ` · ${approval.purpose}` : ""}`,
    autoOpen,
    requestId: approval.id,
    threadId: approval.threadId,
    ...(approval._tag === "spend" && approval.link ? { url: approval.link } : {}),
  };
}

export function actionsForItem(
  item: DirectorItem,
  approvals: ReadonlyArray<AgentApproval>,
  autoOpen = false,
): ReadonlyArray<VoiceDirectorScreenAction> {
  const actions: VoiceDirectorScreenAction[] = [];
  const combined = `${item.title} ${item.question ?? ""} ${item.spec} ${item.lastError ?? ""}`;
  const url = firstUrl(combined);

  if (isProviderSignInItem(item)) {
    const providerId = detectProviderId(combined);
    actions.push({
      kind: "open_provider_auth",
      label: providerId
        ? `Sign Into ${providerId[0]!.toUpperCase()}${providerId.slice(1)}`
        : "Open Provider Sign-In",
      detail: item.question ?? item.title,
      autoOpen,
      providerId,
      itemId: item.id,
      threadId: item.threadId,
    });
  } else if (isWebSignInItem(item)) {
    const matchingSignIn = approvals.find(
      (entry) =>
        entry._tag === "sign_in" &&
        (entry.threadId === item.threadId ||
          combined.toLowerCase().includes(entry.host.toLowerCase())),
    );
    if (matchingSignIn && matchingSignIn._tag === "sign_in") {
      actions.push(actionForApproval(matchingSignIn, autoOpen));
    } else if (url) {
      actions.push({
        kind: "open_sign_in",
        label: `Sign In · ${item.title.slice(0, 32)}`,
        detail: item.question ?? item.title,
        autoOpen,
        itemId: item.id,
        threadId: item.threadId,
        url,
      });
    }
  }

  if (url && !actions.some((action) => action.url === url)) {
    actions.push({
      kind: VISUAL_WORDS.test(combined) ? "open_visual" : "open_url",
      label: VISUAL_WORDS.test(combined) ? "Open Visual Preview" : "Open Link",
      detail: item.title,
      autoOpen: autoOpen && actions.length === 0,
      itemId: item.id,
      threadId: item.threadId,
      url,
    });
  }

  actions.push({
    kind: "open_item",
    label: item.state === "needs_owner" ? "Open Decision Card" : "Open Item",
    detail: item.title,
    autoOpen: autoOpen && actions.length === 0,
    itemId: item.id,
    threadId: item.threadId,
    state: item.state,
    question: item.question,
  });

  if (item.threadId) {
    actions.push({
      kind: "open_thread",
      label: "Open Agent Thread",
      detail: item.title,
      autoOpen: false,
      itemId: item.id,
      threadId: item.threadId,
    });
  }

  return actions;
}

export function buildDirectorAgenda(
  board: DirectorBoard,
  names: ReadonlyMap<string, string>,
  approvals: ReadonlyArray<AgentApproval>,
  nowMs: number,
  /** What the call was opened about comes first, as long as it is still on the list. */
  topicId: string | null = null,
): ReadonlyArray<VoiceDirectorAgendaItem> {
  const agenda: VoiceDirectorAgendaItem[] = [];
  const seenIds = new Set<string>();

  // 1. Live agent sign-in / spend / secret approvals (highest urgency)
  for (const approval of approvals) {
    if (seenIds.has(approval.id)) continue;
    seenIds.add(approval.id);
    const kind = approval._tag === "sign_in" ? "sign_in" : "approval";
    agenda.push({
      id: approval.id,
      kind,
      title:
        approval._tag === "sign_in"
          ? `Sign in to ${approval.host}`
          : approval._tag === "spend"
            ? `Spend approval: ${approval.payee}`
            : `Secret access: ${approval.secretName}`,
      detail:
        approval._tag === "sign_in"
          ? `${approval.agentLabel} needs ${approval.wall.replace("_", " ")} on ${approval.host}`
          : approval._tag === "spend"
            ? `${approval.amount} ${approval.currency} for ${approval.purpose} (${approval.agentLabel})`
            : `${approval.purpose ?? "Credential access"} (${approval.agentLabel})`,
      urgent: true,
      action: actionForApproval(approval),
    });
  }

  // 2. Board items waiting on the owner (provider sign-ins first, then urgent, then others)
  const needsYou = board.items
    .filter((item) => item.state === "needs_owner")
    .sort((a, b) => {
      const aSignIn = isProviderSignInItem(a) || isWebSignInItem(a) ? 0 : 1;
      const bSignIn = isProviderSignInItem(b) || isWebSignInItem(b) ? 0 : 1;
      if (aSignIn !== bSignIn) return aSignIn - bSignIn;
      const aUrgent = a.priority === "urgent" ? 0 : 1;
      const bUrgent = b.priority === "urgent" ? 0 : 1;
      if (aUrgent !== bUrgent) return aUrgent - bUrgent;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

  for (const item of needsYou) {
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    const itemActions = actionsForItem(item, approvals);
    const primaryAction = itemActions[0]!;
    const agent = item.laneAgentId ? names.get(item.laneAgentId) : null;
    agenda.push({
      id: item.id,
      kind: isProviderSignInItem(item) || isWebSignInItem(item) ? "sign_in" : "question",
      title: item.title,
      detail: (
        item.question ??
        item.lastError ??
        (agent ? `Waiting on ${agent}` : "Waiting on your decision")
      ).slice(0, 180),
      urgent:
        item.priority === "urgent" ||
        isProviderSignInItem(item) ||
        isWebSignInItem(item) ||
        SIGN_IN_PATTERN.test(item.question ?? ""),
      action: primaryAction,
    });
  }

  // 3. Client questions
  for (const q of board.waitingOnYou?.externalQuestions ?? []) {
    const id = `externalInbox:${q.id}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    agenda.push({
      id,
      kind: "externalInbox",
      title: clientQuestionTitle(q),
      detail: q.question.slice(0, 180),
      urgent: q.urgent,
      action: {
        kind: "open_today",
        label: "Open Client Reply",
        detail: q.question.slice(0, 140),
        itemId: id,
      },
    });
  }

  // 4. Open Pull Requests waiting on review
  for (const pr of board.waitingOnYou?.pullRequests ?? []) {
    const id = `pr:${pr.url}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    agenda.push({
      id,
      kind: "pr",
      title: `PR #${pr.number}: ${pr.title}`,
      detail: pr.repo,
      urgent: false,
      action: {
        kind: "open_url",
        label: `Open PR #${pr.number}`,
        detail: pr.title,
        url: pr.url,
        itemId: id,
      },
    });
  }

  // 5. Recently stopped items (last 24h)
  const dayMs = 24 * 60 * 60_000;
  for (const item of board.items) {
    if (item.state !== "failed") continue;
    if (nowMs - Date.parse(item.updatedAt) > dayMs) continue;
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    agenda.push({
      id: item.id,
      kind: "stopped",
      title: item.title,
      detail: (item.lastError ?? "Stopped without finishing").slice(0, 180),
      urgent: false,
      action: {
        kind: "open_item",
        label: "Inspect Stopped Item",
        detail: item.title,
        itemId: item.id,
        threadId: item.threadId,
        state: item.state,
      },
    });
  }

  // Keep the source order inside each tier. A long queue of routine
  // decisions must not hide an urgent client question beyond the card limit.
  return agenda
    .sort(
      (a, b) =>
        Number(b.id === topicId) - Number(a.id === topicId) || Number(b.urgent) - Number(a.urgent),
    )
    .slice(0, 12);
}

/** Work asked for on earlier calls that has ended, as sentences, and how many are left out. */
export interface CallResults {
  readonly sentences: ReadonlyArray<string>;
  readonly more: number;
}

export function moreResultsSentence(more: number): string {
  if (more <= 0) return "";
  return more === 1
    ? "One more thing you asked for has news. Ask me what else finished."
    : `${more} more things you asked for have news. Ask me what else finished.`;
}

export const UPDATE_OFFER = "Want an update on what's running?";

/** What waited for the owner when the last call opened, so this one can lead with what is new. */
export type LastCallAgenda = ReadonlySet<string>;
const headlineKey = (entry: VoiceDirectorAgendaItem) => `${entry.kind}:${entry.id}`;
export const agendaOfCall = (agenda: ReadonlyArray<VoiceDirectorAgendaItem>): LastCallAgenda =>
  new Set(agenda.map(headlineKey));

/** The agenda with what a call should open on first. What the call was opened about stays first. */
export function newestFirst(
  agenda: ReadonlyArray<VoiceDirectorAgendaItem>,
  topicId: string | null,
  last: LastCallAgenda | null,
): ReadonlyArray<VoiceDirectorAgendaItem> {
  if (!last || !agenda[0] || agenda[0].id === topicId) return agenda;
  const fresh = agenda.find((entry) => entry.kind !== "stopped" && !last.has(headlineKey(entry)));
  return fresh ? [fresh, ...agenda.filter((entry) => entry !== fresh)] : agenda;
}

export function buildCallStartGreeting(
  directorName: string,
  board: DirectorBoard,
  agenda: ReadonlyArray<VoiceDirectorAgendaItem>,
  topicId: string | null = null,
  results: CallResults = { sentences: [], more: 0 },
  last: LastCallAgenda | null = null,
): string {
  const running = board.items.filter(
    (item) => item.state === "running" || item.state === "verifying",
  );
  const top =
    agenda[0]?.id === topicId && agenda[0]?.kind === "stopped"
      ? undefined
      : agenda.find((entry) => entry.kind !== "stopped");
  const hello = [
    `Hey, ${directorName} here.`,
    ...results.sentences,
    moreResultsSentence(results.more),
  ]
    .filter(Boolean)
    .join(" ");
  if (!top) {
    if (agenda[0])
      return `${hello} ${cardTitle(agenda[0])} stopped before finishing. Want me to open it?`;
    if (board.paused) return hello + " Work is paused. What would you like to check?";
    if (running.length) return `${hello} Nothing needs your decision. ${UPDATE_OFFER}`;
    return hello + " How can I help you today?";
  }
  const named = (entry: VoiceDirectorAgendaItem) =>
    cardTitle(entry)
      .trim()
      .replace(/[.!?]+$/, "");
  const subject = named(top);
  const known = (entry: VoiceDirectorAgendaItem) =>
    entry.id !== topicId && last?.has(headlineKey(entry)) === true;
  const waiting = agenda.filter((entry) => entry.kind !== "stopped");
  const older = known(top) ? undefined : waiting.find((entry) => entry.urgent && known(entry));
  const lead = known(top)
    ? `Nothing new since we last spoke. ${
        waiting.length > 1
          ? `${waiting.length} things still wait for you, starting with ${subject}.`
          : `${subject} is still waiting for you.`
      }`
    : older
      ? `${named(older)} is still waiting. New since we last spoke: ${subject}.`
      : top.urgent
        ? "I'd start with " + subject + "."
        : "First up, " + subject + ".";
  const detail = cardDetail(top).trim();
  const screenOnly =
    top.kind === "approval" ||
    (top.kind === "question" &&
      board.items.some((item) => item.id === top.id && item.questionKind === "allow"));
  const context = screenOnly
    ? "You'll need to review it on screen."
    : known(top)
      ? ""
      : (top.kind === "question" || top.kind === "externalInbox") &&
          detail &&
          detail.length <= 110 &&
          !detail.includes("://") &&
          detail.toLowerCase() !== subject.toLowerCase()
        ? detail.replace(/([^.!?])$/, "$1.")
        : top.urgent
          ? "It's urgent."
          : "";
  const prompt = top.kind === "sign_in" ? "Want me to pull up the sign-in?" : "Want me to open it?";
  return [hello, lead, context, prompt].filter(Boolean).join(" ");
}

export type TriageNavigation = "start" | "next" | "previous" | "stop";

export function parseTriageCommand(text: string, triageActive: boolean): TriageNavigation | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (
    /^(?:what(?:'s| is) on (?:my |our |the )?agenda(?: today| for today)?|what needs to be resolved|start (?:my |the )?briefing)[.!?]*$/i.test(
      trimmed,
    )
  )
    return "start";
  if (TRIAGE_STOP_PATTERN.test(trimmed)) return "stop";
  if (triageActive) {
    if (TRIAGE_NEXT_PATTERN.test(trimmed)) return "next";
    if (TRIAGE_PREV_PATTERN.test(trimmed)) return "previous";
  }
  if (asksForWalkthrough(trimmed)) return "start";
  return null;
}

export interface TriageStepResult {
  readonly speech: string;
  readonly tool: string;
  readonly actions: ReadonlyArray<VoiceDirectorScreenAction>;
  readonly triage: VoiceDirectorTriageState | null;
  readonly nextIndex: number | null;
  readonly referencedItemId?: DirectorItemId;
}

export function buildTriageStep(input: {
  readonly board: DirectorBoard;
  readonly agenda: ReadonlyArray<VoiceDirectorAgendaItem>;
  readonly targetIndex: number;
}): TriageStepResult {
  const open = input.agenda.filter((entry) => entry.kind !== "stopped");
  if (open.length === 0) {
    return {
      tool: "screen_walkthrough",
      speech:
        "You're all caught up — nothing is waiting on your decision right now. Want me to open Today or check what's running?",
      actions: [{ kind: "open_today", label: "Open Today", detail: "View full Today board" }],
      triage: null,
      nextIndex: null,
    };
  }
  if (input.targetIndex >= open.length) {
    return {
      tool: "triage_complete",
      speech: `That's all ${open.length} open ${open.length === 1 ? "item" : "items"}. Want to revisit any of them, or check board status?`,
      actions: [{ kind: "open_today", label: "Open Today", detail: "View full Today board" }],
      triage: null,
      nextIndex: null,
    };
  }
  const safeIndex = Math.max(0, Math.min(input.targetIndex, open.length - 1));
  const item = open[safeIndex]!;
  const stepNum = safeIndex + 1;
  const total = open.length;
  const boardItem = input.board.items.find((entry) => entry.id === item.id);
  const title = cardTitle(item);
  const detail = cardDetail(item);
  const detailSnippet =
    detail && detail.toLowerCase() !== title.toLowerCase()
      ? " " + detail.slice(0, 120).replace(/([^.!?])$/, "$1.")
      : "";
  const prompt =
    item.kind === "sign_in"
      ? "Want me to pull up the sign-in, or skip to the next one?"
      : item.kind === "pr"
        ? "Want to open the PR on screen, or move to the next one?"
        : item.kind === "externalInbox"
          ? "Want to open the client reply, or skip for now?"
          : "Want to open it or move on?";
  const speech =
    total === 1
      ? `Only one open item: ${title}.${detailSnippet} ${prompt}`
      : `Item ${stepNum} of ${total}: ${title}.${detailSnippet} ${prompt}`;
  return {
    tool: safeIndex === 0 ? "screen_walkthrough" : "triage_step",
    speech,
    actions: [item.action],
    triage: { index: stepNum, total, item },
    nextIndex: safeIndex,
    ...(boardItem ? { referencedItemId: boardItem.id } : {}),
  };
}

function shortPromptLabel(action: VoiceDirectorScreenAction): string {
  const label = action.label.trim();
  if (label.length <= 28) return label;
  return `${label.slice(0, 26).trimEnd()}…`;
}

export function buildContextualSuggestions(input: {
  readonly pending: boolean;
  readonly triage: VoiceDirectorTriageState | null;
  readonly agenda: ReadonlyArray<VoiceDirectorAgendaItem>;
  readonly actions?: ReadonlyArray<VoiceDirectorScreenAction> | undefined;
  readonly llmSuggestions?: ReadonlyArray<string> | undefined;
}): ReadonlyArray<string> {
  const out: string[] = [];
  const push = (value: string) => {
    const clean = value.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (out.some((existing) => existing.toLowerCase() === key)) return;
    if (out.length < 4) out.push(clean);
  };

  if (input.pending) {
    push("Yes, Do It");
    push("No, Cancel");
    push("Tell Me More");
    return out;
  }

  if (input.triage) {
    const { item, index, total } = input.triage;
    push("Show Me That One");
    if (item.kind === "question") {
      push("What Do You Recommend?");
    }
    if (index < total) {
      push("Next Item");
    } else {
      push("Finish Triage");
    }
    if (index > 1) {
      push("Previous Item");
    } else {
      push("Board Status");
    }
    return out;
  }

  if (input.llmSuggestions && input.llmSuggestions.length > 0) {
    for (const suggestion of input.llmSuggestions) {
      push(suggestion);
    }
  }

  const openItems = input.agenda.filter((entry) => entry.kind !== "stopped");
  if (openItems.length > 0) {
    push(
      openItems.length === 1 ? "Walk Me Through What's Open" : `Start Triage (${openItems.length})`,
    );
    push("Show Me That One");
  } else if (input.actions && input.actions.length > 0) {
    push(shortPromptLabel(input.actions[0]!));
  }

  push("Board Status");
  push(openItems.length > 0 ? "What's Running?" : "Open Today");
  return out;
}

export function buildReturnCheckIn(input: {
  readonly previousOpenIds: ReadonlyArray<string>;
  readonly currentAgenda: ReadonlyArray<VoiceDirectorAgendaItem>;
}): {
  readonly speech: string;
  readonly actions: ReadonlyArray<VoiceDirectorScreenAction>;
} | null {
  const open = input.currentAgenda.filter((entry) => entry.kind !== "stopped");
  const currentIds = new Set(open.map((entry) => entry.id));
  const previousIds = new Set(input.previousOpenIds);

  const resolvedCount = input.previousOpenIds.filter((id) => !currentIds.has(id)).length;
  const newlyUrgent = open.find((entry) => entry.urgent && !previousIds.has(entry.id));

  if (resolvedCount > 0) {
    const next = open[0];
    if (!next) {
      return {
        speech:
          resolvedCount === 1
            ? "Welcome back — looks like that wrapped up. Your queue is clear now."
            : `Welcome back — ${resolvedCount} items wrapped up, and your queue is clear now.`,
        actions: [],
      };
    }
    return {
      speech: `Welcome back. Next up, ${cardTitle(next)}. Want me to open it?`,
      actions: [next.action],
    };
  }

  const incoming = newlyUrgent ?? (previousIds.size === 0 ? open[0] : undefined);
  if (incoming) {
    return {
      speech: `While you were away, ${cardTitle(incoming)} came up. Want me to open it?`,
      actions: [incoming.action],
    };
  }

  return null;
}

export interface ScreenOpenResolution {
  readonly speech: string;
  readonly tool: string;
  readonly actions: ReadonlyArray<VoiceDirectorScreenAction>;
  readonly agenda?: ReadonlyArray<VoiceDirectorAgendaItem>;
  readonly referencedItemId?: DirectorItemId;
}

function matchBestAgendaEntry(
  text: string,
  agenda: ReadonlyArray<VoiceDirectorAgendaItem>,
  lastReferencedItemId: DirectorItemId | null,
): VoiceDirectorAgendaItem | null {
  const lower = text.toLowerCase();
  const provider = detectProviderId(lower);
  if (provider) {
    const byProvider = agenda.find(
      (entry) =>
        entry.action.providerId?.toLowerCase() === provider ||
        entry.title.toLowerCase().includes(provider),
    );
    if (byProvider) return byProvider;
  }
  if (SIGN_IN_PATTERN.test(lower)) {
    const bySignIn = agenda.find(
      (entry) =>
        entry.kind === "sign_in" ||
        entry.action.kind === "open_provider_auth" ||
        entry.action.kind === "open_sign_in",
    );
    if (bySignIn) return bySignIn;
  }
  if (PR_WORDS.test(lower) && /(?:the |a )?(?:pr|pull request|diff|github)[.!?]*$/.test(lower)) {
    const byPr = agenda.find((entry) => entry.kind === "pr");
    if (byPr && agenda.filter((entry) => entry.kind === "pr").length === 1) return byPr;
  }
  if (lastReferencedItemId && /\b(?:it|that|this)(?: one)?(?: up)?[.!?]*$/.test(lower)) {
    return agenda.find((entry) => entry.id === lastReferencedItemId) ?? null;
  }
  return null;
}

/**
 * Deterministic fast path for natural screen-driving requests, taken only when it accounts for every
 * word of them. Null leaves the rest ("open our website") to a lookup or the model. Requests like:
 * - "open the Codex sign-in" / "sign into Claude" / "open accounts"
 * - "open the visual" / "pull up the preview" / "show me the browser"
 * - "walk me through what's open" / "show me what needs my attention"
 * - "open that thread" / "open the PR"
 */
const sharedBrowserAction = (directorThreadId: string | null): VoiceDirectorScreenAction => ({
  kind: "open_visual",
  label: "Open Shared Browser",
  detail: "Live shared browser",
  autoOpen: true,
  computerId: SHARED_BROWSER_AGENT_ID,
  // An app from before `computerId` opens this thread's browser instead, as it always has.
  ...(directorThreadId ? { threadId: ThreadId.make(directorThreadId) } : {}),
});

/**
 * The shared browser's live screen. "The browser" on its own means this one too, unless the item
 * being talked about has a page or an agent of its own to show.
 */
function openSharedBrowser(input: {
  readonly text: string;
  readonly board: DirectorBoard;
  readonly agenda: ReadonlyArray<VoiceDirectorAgendaItem>;
  readonly lastReferencedItemId: DirectorItemId | null;
  readonly directorThreadId: string | null;
  readonly sharedBrowserEnabled: boolean;
}): ScreenOpenResolution | null {
  const text = input.text.trim().replaceAll("’", "'");
  const named = SHARED_BROWSER_REQUEST.exec(text);
  if (!named) {
    const plain = PLAIN_BROWSER_REQUEST.exec(text);
    if (!plain || !input.sharedBrowserEnabled || !NOTHING_MORE.test(plain[1] ?? "")) return null;
    const item = input.board.items.find((entry) => entry.id === input.lastReferencedItemId);
    if (item && (item.threadId || firstUrl(`${item.title} ${item.question ?? ""} ${item.spec}`)))
      return null;
  }
  if (!input.sharedBrowserEnabled) {
    return {
      tool: "open_screen_action",
      speech: "The shared browser is switched off, so there is nothing to show yet.",
      actions: [],
      agenda: input.agenda,
    };
  }
  const more = named !== null && !NOTHING_MORE.test(named[1] ?? "");
  return {
    tool: "open_screen_action",
    speech: more
      ? "Opening the shared browser on your screen now. I've only opened it, I haven't done the rest."
      : "Opening the shared browser on your screen now.",
    actions: [sharedBrowserAction(input.directorThreadId)],
    agenda: input.agenda,
  };
}

/** The model names the shared browser in words only. An action with nothing of its own to open gets the screen. */
export function withSharedBrowser(
  action: VoiceDirectorScreenAction,
  sharedBrowserEnabled: boolean,
  directorThreadId: string | null,
): VoiceDirectorScreenAction {
  return sharedBrowserEnabled &&
    action.kind === "open_visual" &&
    !action.url &&
    !action.threadId &&
    !action.itemId &&
    /\bshared browser\b/i.test(action.label)
    ? { ...sharedBrowserAction(directorThreadId), autoOpen: action.autoOpen ?? false }
    : action;
}

export function parseScreenOpenIntent(input: {
  readonly text: string;
  readonly board: DirectorBoard;
  readonly approvals: ReadonlyArray<AgentApproval>;
  readonly agenda: ReadonlyArray<VoiceDirectorAgendaItem>;
  readonly lastReferencedItemId: DirectorItemId | null;
  readonly directorThreadId: string | null;
  readonly sharedBrowserEnabled: boolean;
}): ScreenOpenResolution | null {
  const trimmed = input.text.trim().replace(ON_THIS_SCREEN, "");
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();

  const sharedBrowser = openSharedBrowser(input);
  if (sharedBrowser) return sharedBrowser;

  // 1. "Walk me through what's open" / "show me what needs me"
  if (asksForWalkthrough(lower)) {
    const open = input.agenda.filter((entry) => entry.kind !== "stopped");
    if (open.length === 0) {
      return {
        tool: "screen_walkthrough",
        speech:
          "Nothing is waiting on your decision right now. I can open the Today board or we can start something new.",
        actions: [{ kind: "open_today", label: "Open Today", detail: "View full Today board" }],
        agenda: input.agenda,
      };
    }
    const summary = open
      .slice(0, 3)
      .map((entry, idx) => `${idx + 1}, ${entry.title}`)
      .join("; ");
    const rest = open.length > 3 ? `, and ${open.length - 3} more` : "";
    return {
      tool: "screen_walkthrough",
      speech: `Here's what needs you right now: ${summary}${rest}. I've put interactive cards on your screen — tap any of them or tell me which one to open.`,
      actions: open.slice(0, 5).map((entry) => entry.action),
      agenda: input.agenda,
    };
  }

  // Must look like an open / show / sign-in request
  const asksToSignIn =
    /\b(?:open|show|pull\s+up|bring\s+up|let'?s\s+do|go\s+to|take\s+me\s+to)\b.*\b(?:sign[- ]?in|log[- ]?in|provider|accounts?|codex|claude|gemini)\b/i.test(
      lower,
    ) || /^(?:please\s+)?(?:let'?s\s+)?sign\s+(?:in|into)\b/i.test(lower);

  if (asksToSignIn) {
    const provider = detectProviderId(lower);
    const matchingSignInApproval = input.approvals.find(
      (entry) =>
        entry._tag === "sign_in" && (!provider || entry.host.toLowerCase().includes(provider)),
    );
    if (
      matchingSignInApproval &&
      matchingSignInApproval._tag === "sign_in" &&
      !provider &&
      allNamed(trimmed, SIGN_IN_WORDS, matchingSignInApproval.host.replaceAll(".", " "))
    ) {
      const action = actionForApproval(matchingSignInApproval, true);
      return {
        tool: "open_screen_action",
        speech: `Opening the ${matchingSignInApproval.host} sign-in on your screen now. I'll stay on the line while you finish.`,
        actions: [action],
        agenda: input.agenda,
      };
    }
    const matched = matchBestAgendaEntry(trimmed, input.agenda, input.lastReferencedItemId);
    if (
      matched &&
      matched.action.kind === "open_sign_in" &&
      !provider &&
      allNamed(trimmed, SIGN_IN_WORDS, matched.title)
    ) {
      return {
        tool: "open_screen_action",
        speech: `Opening ${matched.title} on your screen now. I'll stay right here while you sign in.`,
        actions: [{ ...matched.action, autoOpen: true }],
        agenda: input.agenda,
      };
    }
    if (leftover(trimmed, SIGN_IN_WORDS).length > 0) return null;
    const providerLabel = provider
      ? `${provider[0]!.toUpperCase()}${provider.slice(1)}`
      : "Provider Accounts";
    return {
      tool: "open_screen_action",
      speech: `Opening ${providerLabel} sign-in on your screen now. I'll stay on the call while you sign in.`,
      actions: [
        {
          kind: "open_provider_auth",
          label: `Open ${providerLabel} Sign-In`,
          detail: "Sign in or reconnect your model provider account",
          autoOpen: true,
          providerId: provider,
        },
      ],
      agenda: input.agenda,
    };
  }

  if (!OPEN_SCREEN_PREFIX.test(lower)) return null;

  // 2. Open visual / preview / browser
  if (VISUAL_WORDS.test(lower)) {
    const refItem = input.lastReferencedItemId
      ? input.board.items.find((entry) => entry.id === input.lastReferencedItemId)
      : null;
    const visualUrl =
      firstUrl(refItem ? `${refItem.title} ${refItem.question ?? ""} ${refItem.spec}` : null) ??
      null;
    const visualThreadId = refItem?.threadId ?? input.directorThreadId;
    const seen = allNamed(trimmed, SEEING_WORDS, refItem?.title);
    if (seen && visualUrl) {
      return {
        tool: "open_screen_action",
        speech:
          "Opening the visual preview on your screen now. Let me know what you want to adjust.",
        actions: [
          {
            kind: "open_visual",
            label: "Open Visual Preview",
            detail: refItem?.title ?? "Live preview",
            autoOpen: true,
            url: visualUrl,
            threadId: visualThreadId,
            itemId: refItem?.id ?? null,
          },
        ],
        agenda: input.agenda,
        ...(refItem ? { referencedItemId: refItem.id } : {}),
      };
    }
    // With nothing being talked about, "the website" could be any of them.
    if (
      seen &&
      visualThreadId &&
      (refItem || !/\b(?:website|page|site|mockups?|designs?|ui)\b/.test(lower))
    ) {
      return {
        tool: "open_screen_action",
        speech: "Opening the live browser preview for that agent on your screen now.",
        actions: [
          {
            kind: "open_visual",
            label: "Open Agent Browser",
            detail: refItem?.title ?? "Live workspace browser",
            autoOpen: true,
            threadId: visualThreadId,
            itemId: refItem?.id ?? null,
          },
        ],
        agenda: input.agenda,
        ...(refItem ? { referencedItemId: refItem.id } : {}),
      };
    }
  }

  // 3. Open thread / conversation
  if (THREAD_WORDS.test(lower)) {
    const refItem = input.lastReferencedItemId
      ? input.board.items.find((entry) => entry.id === input.lastReferencedItemId)
      : null;
    const threadId = refItem?.threadId ?? input.directorThreadId;
    if (threadId && allNamed(trimmed, READING_WORDS, refItem?.title)) {
      return {
        tool: "open_screen_action",
        speech: refItem
          ? `Opening the thread for ${refItem.title} on your screen now.`
          : "Opening the Director's thread on your screen now.",
        actions: [
          {
            kind: "open_thread",
            label: refItem ? `Open ${refItem.title.slice(0, 32)}` : "Open Director Thread",
            detail: "View full transcript and messages",
            autoOpen: true,
            threadId,
            itemId: refItem?.id ?? null,
          },
        ],
        agenda: input.agenda,
        ...(refItem ? { referencedItemId: refItem.id } : {}),
      };
    }
  }

  // A missing target is never permission to choose an unrelated card.
  const matched = matchBestAgendaEntry(trimmed, input.agenda, input.lastReferencedItemId);
  if (matched && allNamed(trimmed, ENTRY_WORDS, matched.title)) {
    const boardItem = input.board.items.find((entry) => entry.id === matched.id);
    return {
      tool: "open_screen_action",
      speech: `Pulling up ${matched.title} on your screen now.`,
      actions: [{ ...matched.action, autoOpen: true }],
      agenda: input.agenda,
      ...(boardItem ? { referencedItemId: boardItem.id } : {}),
    };
  }

  if (
    /^(?:(?:can|could) you )?(?:open|pull up|bring up|take me to|show me) (?:the )?today(?: board)?[.!?]*$/i.test(
      trimmed,
    )
  ) {
    return {
      tool: "open_screen_action",
      speech: "Opening Today.",
      actions: [{ kind: "open_today", label: "Open Today", autoOpen: true }],
    };
  }
  return null;
}
