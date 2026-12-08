import type {
  DirectorBoard,
  DirectorCommand,
  DirectorItem,
  DirectorItemId,
} from "@t3tools/contracts";

/**
 * Changes by voice. Each one is read back first and runs only after the owner says yes in a new
 * utterance within a minute. Spending, deleting data, client messages and secrets never run by
 * voice; those go to the owner's screen. Pure, so the confirmation rules are tested directly.
 */

export const CONFIRM_TTL_MS = 60_000;

export type ChangeCall =
  | {
      readonly tool: "dispatch_item";
      readonly title: string;
      readonly spec: string;
      readonly laneAgentId: string | null;
    }
  | {
      readonly tool: "add_outcome";
      readonly title: string;
      readonly detail: string;
    }
  | {
      readonly tool: "answer_escalation";
      readonly itemId: DirectorItemId;
      readonly title: string;
      readonly decision: "approve" | "retry" | "cancel";
      readonly readBackOverride?: string;
    }
  | { readonly tool: "retry_item"; readonly itemId: DirectorItemId; readonly title: string }
  | {
      readonly tool: "cancel_item";
      readonly itemId: DirectorItemId;
      readonly title: string;
      readonly running: boolean;
    }
  | { readonly tool: "pause_all" }
  | { readonly tool: "resume_all" }
  | { readonly tool: "pause_agent"; readonly agentId: string; readonly agentName: string }
  | { readonly tool: "resume_agent"; readonly agentId: string; readonly agentName: string };

/** What the words asked for, before it is matched against the board. */
export type ChangeRequest =
  | {
      readonly tool: "dispatch_item";
      /** "Have X to Y" names X; "have X do Y" leaves the split to the roster (`addressed`). */
      readonly agent: string | null;
      readonly task: string;
      readonly addressed?: boolean;
    }
  | {
      readonly tool: "answer_escalation";
      readonly query: string | null;
      readonly decision?: "approve" | "cancel";
    }
  | { readonly tool: "retry_item"; readonly query: string }
  | { readonly tool: "cancel_item"; readonly query: string }
  | { readonly tool: "pause_all" }
  | { readonly tool: "resume_all" }
  | { readonly tool: "pause_agent"; readonly agent: string }
  | { readonly tool: "resume_agent"; readonly agent: string };

export type NeverByVoice = "spending" | "deleting" | "client_send" | "secrets";

export interface PendingChange {
  readonly token: string;
  readonly call: ChangeCall;
  readonly readBack: string;
  /** How many utterances the call had heard when the read-back was spoken. */
  readonly heardAtReadBack: number;
  readonly expiresAt: number;
}

export interface ResolveChangeContext {
  readonly lastReferencedItemId?: DirectorItemId | null;
}

export const clean = (text: string) =>
  text
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const LEAD = /^(?:(?:ok|okay|so|and|hey|please|director|now)\s+)*/;
const strip = (text: string) =>
  clean(text)
    .replace(LEAD, "")
    .replace(/^(?:can|could|will|would) you (?:please )?/, "")
    .replace(/\s+please$/, "");

const NEVER: ReadonlyArray<readonly [NeverByVoice, RegExp]> = [
  [
    "secrets",
    /\b(password|passcode|passwords|api key|secret|secrets|token|credential|credentials|2fa|two factor|vault|ssh key)\b/,
  ],
  [
    "spending",
    /\b(buy|purchase|pay|payment|spend|spending|order (?:a|an|the|more|new|some)|place an order|checkout|subscribe|subscription|upgrade (?:the |my |our )?(?:plan|account|subscription|tier)|refund|charge (?:the|a|my|their|card)|invoice|billing|pricing|price|prices|discount|budget)\b/,
  ],
  [
    "client_send",
    /\b(send|sending|email|e mail|emails|sms|reply|respond|dm|publish|post|message (?:the|him|her|them|client|couple)|text (?:the|him|her|them|back|client|couple))\b/,
  ],
  ["deleting", /\b(delete|deleting|erase|wipe|purge|destroy|drop|trash|remove all|clear out)\b/],
];

/** The kind of request that is never done by voice, or null. */
export const neverByVoice = (text: string): NeverByVoice | null => {
  const words = clean(text);
  return NEVER.find(([, pattern]) => pattern.test(words))?.[0] ?? null;
};

export const NEVER_WORDS: Record<NeverByVoice, string> = {
  spending: "Spending and billing",
  deleting: "Deleting data",
  client_send: "Messages to clients",
  secrets: "Passwords and keys",
};

const QUESTION =
  /^(did|do|does|is|are|was|were|what|when|why|who|how|has|have|can|could|will|which)\b/;
/** A question about a hard-stop topic is still a question; only requests are refused. */
export const isRequest = (text: string) => !QUESTION.test(strip(text));

const YES =
  /^(yes|yeah|yep|yup|sure|confirm|confirmed|correct|do it|go ahead|go for it|please do|that's right|that is right|ok do it|okay do it|affirmative)(?: (?:go ahead|do it|please do))?$/;
const NO =
  /^(no|nope|stop|never ?mind|cancel|cancel that|cancel it|forget it|don't|do not|wait|hold on|scratch that)\b/;
export const isYes = (text: string) => {
  const words = strip(text);
  return YES.test(words) && !/\b(no|not|don't|wait|but)\b/.test(words);
};
/** "Stop" and "never mind" drop only the change waiting for a yes, never running work. */
export const isNo = (text: string) => {
  const words = strip(text);
  if (/^wait (?:why|what|which|who|how|when|where|is|are|does|do|did|can|could|will)\b/.test(words))
    return false;
  return NO.test(words) && !/^cancel (?!that$|it$|this$)\S/.test(words);
};

const NOT_A_SUBJECT = /^(that|it|this|everything|all|all work|the director|the board)$/;
const PRONOUN_SUBJECT =
  /^(that|it|this|that one|this one|the latest|the pending one|the approval|the request)$/;
const BOARD_TARGET = /^(everything|all|all work|the director|the board|all agents|work)$/;

/** Maps an utterance to a change, or null when it is not one. */
export const parseChangeIntent = (utterance: string): ChangeRequest | null => {
  const text = strip(utterance);
  if (!text || /^tell me about\b/.test(text)) return null;
  if (
    /^(pause|freeze|hold) (everything|all|all work|the director|the board|all agents|work)\b/.test(
      text,
    ) ||
    /^stop (everything|all work|all agents)\b/.test(text)
  )
    return { tool: "pause_all" };
  const pauseAgent = /^(?:pause|freeze) (?:the )?(.+)$/.exec(text)?.[1]?.trim();
  if (pauseAgent && !NOT_A_SUBJECT.test(pauseAgent) && !BOARD_TARGET.test(pauseAgent))
    return { tool: "pause_agent", agent: pauseAgent };
  const resumeTarget = /^(?:resume|unpause|un pause)(?: (?:the )?(.+))?$/.exec(text);
  if (resumeTarget) {
    const target = resumeTarget[1]?.trim();
    if (!target || BOARD_TARGET.test(target) || target === "director" || target === "board")
      return { tool: "resume_all" };
    if (!NOT_A_SUBJECT.test(target)) return { tool: "resume_agent", agent: target };
  }
  if (/^(start|carry on|continue) (everything|all work|the director|the board)\b/.test(text))
    return { tool: "resume_all" };
  const subject = (pattern: RegExp) => {
    const found = pattern.exec(text)?.[1]?.trim();
    return found && !NOT_A_SUBJECT.test(found) ? found : null;
  };
  const cancel = subject(/^(?:cancel|kill|abort) (?:the )?(.+)$/);
  if (cancel) return { tool: "cancel_item", query: cancel };
  const retry =
    subject(/^(?:retry|rerun|re run|restart) (?:the )?(.+)$/) ??
    subject(/^(?:run|try|do) (?:the )?(.+?) again$/);
  if (retry) return { tool: "retry_item", query: retry };
  const approveRaw =
    /^(?:approve|allow|accept|sign off on|okay|ok) (?:the )?(.+)$/.exec(text)?.[1]?.trim() ??
    (/^go ahead(?: with (?:the )?(it|that|this|that one|this one))?$/.test(text) ? "it" : null);
  if (approveRaw) {
    if (PRONOUN_SUBJECT.test(approveRaw)) return { tool: "answer_escalation", query: null };
    if (!NOT_A_SUBJECT.test(approveRaw)) return { tool: "answer_escalation", query: approveRaw };
  }
  const declineRaw = /^(?:decline|deny|reject|refuse) (?:the )?(.+)$/.exec(text)?.[1]?.trim();
  if (declineRaw) {
    if (PRONOUN_SUBJECT.test(declineRaw))
      return { tool: "answer_escalation", query: null, decision: "cancel" };
    if (!NOT_A_SUBJECT.test(declineRaw))
      return { tool: "answer_escalation", query: declineRaw, decision: "cancel" };
  }
  const delegated = /^(?:have|ask|get|tell) (.+?) to (.+)$/.exec(text);
  if (delegated) return { tool: "dispatch_item", agent: delegated[1]!, task: delegated[2]! };
  const addressed = /^(?:have|ask|get|tell) (.+)$/.exec(text);
  if (addressed)
    return { tool: "dispatch_item", agent: null, task: addressed[1]!, addressed: true };
  const task = subject(
    /^(?:dispatch|queue|queue up|add|create|start|put)(?: a| an| new| a new)?(?: item| task| job| work| piece of work)?(?: to| for| called| that| on)? (.+?)(?: on the board| to the board)?$/,
  );
  if (task) return { tool: "dispatch_item", agent: null, task };
  return null;
};

const WORD_SKIP = new Set(["the", "a", "an", "of", "for", "to", "and", "on", "with", "item"]);
const words = (text: string) =>
  clean(text)
    .split(" ")
    .filter((word) => word && !WORD_SKIP.has(word));

/** Things whose names best match spoken words; ties all return so the voice can ask which. */
const bestMatches = <T>(
  things: ReadonlyArray<T>,
  name: (thing: T) => string,
  query: string,
  boost: (thing: T) => number = () => 0,
): ReadonlyArray<T> => {
  const wanted = words(query);
  if (wanted.length === 0) return [];
  const scored = things
    .map((thing) => {
      const have = words(name(thing));
      const hits = wanted.filter((word) =>
        have.some((candidate) => candidate === word || candidate.startsWith(word)),
      ).length;
      return { thing, score: hits / wanted.length + boost(thing) };
    })
    .filter((entry) => entry.score >= 0.5);
  const best = Math.max(0, ...scored.map((entry) => entry.score));
  return scored.filter((entry) => entry.score === best).map((entry) => entry.thing);
};

const OPEN_STATES = new Set<DirectorItem["state"]>([
  "queued",
  "running",
  "verifying",
  "needs_owner",
]);
export const findItems = (board: DirectorBoard, query: string) =>
  bestMatches(
    board.items,
    (item) => item.title,
    query,
    (item) => (OPEN_STATES.has(item.state) ? 0.01 : 0),
  );

export const findAgents = (agents: ReadonlyArray<VoiceAgent>, query: string) =>
  bestMatches(agents, (agent) => agent.name, query);

export interface VoiceAgent {
  readonly id: string;
  readonly name: string;
}

/** A change ready to read back, or what to say instead. */
export type Resolved =
  | { readonly kind: "call"; readonly call: ChangeCall }
  | { readonly kind: "say"; readonly speech: string }
  | {
      readonly kind: "screen";
      readonly reason: NeverByVoice | "hard_stop";
      readonly speech: string;
    }
  | { readonly kind: "not_mine" };

const quote = (title: string) => `"${title}"`;
const which = (items: ReadonlyArray<DirectorItem>) =>
  `I found ${items.length} matches: ${items
    .slice(0, 4)
    .map((item) => item.title)
    .join(", ")}. Which one?`;
const title = (task: string) => {
  const trimmed = task.trim().slice(0, 200);
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
};

/** Matches a change request against the board and the roster. */
export const resolveChange = (
  request: ChangeRequest,
  utterance: string,
  board: DirectorBoard,
  agents: ReadonlyArray<VoiceAgent>,
  context?: ResolveChangeContext,
): Resolved => {
  const pick = (query: string): DirectorItem | Resolved => {
    const found = findItems(board, query);
    if (found.length === 0)
      return { kind: "say", speech: `I couldn't find work called ${query} on the board.` };
    if (found.length > 1) return { kind: "say", speech: which(found) };
    return found[0]!;
  };
  const isItem = (value: DirectorItem | Resolved): value is DirectorItem => "id" in value;
  switch (request.tool) {
    case "pause_all":
      return board.paused
        ? { kind: "say", speech: "The Director is already paused." }
        : { kind: "call", call: { tool: "pause_all" } };
    case "resume_all":
      return board.paused
        ? { kind: "call", call: { tool: "resume_all" } }
        : { kind: "say", speech: "The Director is not paused." };
    case "pause_agent":
    case "resume_agent": {
      const found = findAgents(agents, request.agent);
      if (found.length === 0) return { kind: "not_mine" };
      if (found.length > 1)
        return {
          kind: "say",
          speech: `Which agent: ${found.map((agent) => agent.name).join(" or ")}?`,
        };
      const agent = found[0]!;
      const lanePaused = board.lanes.find((lane) => lane.agentId === agent.id)?.paused ?? false;
      if (request.tool === "pause_agent" && lanePaused)
        return { kind: "say", speech: `${agent.name} is already paused.` };
      if (request.tool === "resume_agent" && !lanePaused)
        return { kind: "say", speech: `${agent.name} is not paused.` };
      return {
        kind: "call",
        call: { tool: request.tool, agentId: agent.id, agentName: agent.name },
      };
    }
    case "dispatch_item": {
      let laneAgentId: string | null = null;
      let task = request.task;
      if (request.addressed) {
        // The longest agent name the phrase starts with: "the client delivery desk clear …".
        const phrase = task.replace(/^the /, "");
        const named = agents
          .map((agent) => ({ agent, name: clean(agent.name) }))
          .filter(({ name }) => name && (phrase === name || phrase.startsWith(`${name} `)))
          .sort((a, b) => b.name.length - a.name.length)[0];
        if (!named) return { kind: "not_mine" };
        laneAgentId = named.agent.id;
        task = phrase.slice(named.name.length).trim();
        if (!task) return { kind: "say", speech: `What should ${named.agent.name} do?` };
      } else if (request.agent !== null) {
        const found = findAgents(agents, request.agent);
        // "Have a look at the logs" is not an agent; let the Director's thread take it.
        if (found.length === 0) return { kind: "not_mine" };
        if (found.length > 1)
          return {
            kind: "say",
            speech: `Which agent: ${found.map((agent) => agent.name).join(" or ")}?`,
          };
        laneAgentId = found[0]!.id;
      }
      return {
        kind: "call",
        call: {
          tool: "dispatch_item",
          title: title(task),
          spec: `Asked for by voice: "${utterance.trim().slice(0, 4000)}"`,
          laneAgentId,
        },
      };
    }
    case "answer_escalation": {
      const decision = request.decision ?? "approve";
      let item: DirectorItem | Resolved;
      if (request.query === null) {
        const referenced = context?.lastReferencedItemId
          ? board.items.find((entry) => entry.id === context.lastReferencedItemId)
          : undefined;
        const needs = board.items.filter((entry) => entry.state === "needs_owner");
        if (referenced && referenced.state === "needs_owner") {
          item = referenced;
        } else if (needs.length === 1) {
          item = needs[0]!;
        } else if (needs.length > 1) {
          item = { kind: "say", speech: which(needs) };
        } else if (referenced) {
          item = referenced;
        } else {
          item = { kind: "say", speech: "Nothing is waiting for approval right now." };
        }
      } else {
        item = pick(request.query);
      }
      if (!isItem(item)) return item;
      if (item.state !== "needs_owner")
        return { kind: "say", speech: `${item.title} is not waiting for an answer.` };
      if (decision === "approve") {
        if (item.questionKind === "allow" || neverByVoice(`${item.title} ${item.question ?? ""}`))
          return {
            kind: "screen",
            reason: "hard_stop",
            speech: `${item.title} needs a decision I can't take by voice. I've put it on your screen.`,
          };
        if (item.questionKind === "run_again")
          return {
            kind: "say",
            speech: `${item.title} asks whether to run it again. Say "retry ${item.title}" to run it again.`,
          };
      }
      return {
        kind: "call",
        call: {
          tool: "answer_escalation",
          itemId: item.id,
          title: item.title,
          decision,
        },
      };
    }
    case "retry_item": {
      const item = pick(request.query);
      if (!isItem(item)) return item;
      if (item.state === "needs_owner") {
        if (item.questionKind === "allow")
          return {
            kind: "screen",
            reason: "hard_stop",
            speech: `${item.title} needs a decision I can't take by voice. I've put it on your screen.`,
          };
        return {
          kind: "call",
          call: {
            tool: "answer_escalation",
            itemId: item.id,
            title: item.title,
            decision: "retry",
          },
        };
      }
      if (item.state === "failed" || item.state === "cancelled")
        return { kind: "call", call: { tool: "retry_item", itemId: item.id, title: item.title } };
      return {
        kind: "say",
        speech: `${item.title} is ${item.state === "verifying" ? "being checked" : item.state}, so there is nothing to retry.`,
      };
    }
    case "cancel_item": {
      const item = pick(request.query);
      if (!isItem(item)) return item;
      if (!OPEN_STATES.has(item.state))
        return { kind: "say", speech: `${item.title} is already ${item.state}.` };
      return {
        kind: "call",
        call: {
          tool: "cancel_item",
          itemId: item.id,
          title: item.title,
          running: item.state === "running" || item.state === "verifying",
        },
      };
    }
  }
};

/** The spoken read-back; the change runs only after a fresh yes. */
export const readBack = (call: ChangeCall, agents: ReadonlyArray<VoiceAgent>): string => {
  const ask = "Say yes to confirm.";
  switch (call.tool) {
    case "dispatch_item": {
      const lane = agents.find((agent) => agent.id === call.laneAgentId)?.name;
      return `I'll add ${quote(call.title)} to the board${lane ? ` for ${lane}` : ""}. ${ask}`;
    }
    case "add_outcome":
      return `I'll add the outcome ${quote(call.title)} for the Director to plan. ${ask}`;
    case "answer_escalation":
      if (call.readBackOverride) return call.readBackOverride;
      return call.decision === "approve"
        ? `I'll approve ${quote(call.title)}. ${ask}`
        : call.decision === "cancel"
          ? `I'll decline ${quote(call.title)}. ${ask}`
          : `I'll run ${quote(call.title)} again. ${ask}`;
    case "retry_item":
      return `I'll run ${quote(call.title)} again. ${ask}`;
    case "cancel_item":
      return `I'll cancel ${quote(call.title)}${call.running ? ", and stop the work running on it" : ""}. ${ask}`;
    case "pause_all":
      return `I'll pause the Director, so no new work starts. ${ask}`;
    case "resume_all":
      return `I'll resume the Director, so queued work can start again. ${ask}`;
    case "pause_agent":
      return `I'll pause ${call.agentName}, so no new work starts in that lane. ${ask}`;
    case "resume_agent":
      return `I'll resume ${call.agentName}. ${ask}`;
  }
};

/** The one board command a confirmed change runs, through the same service as the screen. */
export const toCommand = (call: ChangeCall): DirectorCommand => {
  switch (call.tool) {
    case "dispatch_item":
      return {
        _tag: "item.create",
        title: call.title,
        spec: call.spec,
        laneAgentId: call.laneAgentId,
      };
    case "add_outcome":
      return {
        _tag: "initiative.create",
        title: call.title,
        detail: call.detail,
      };
    case "answer_escalation":
      return call.decision === "cancel"
        ? {
            _tag: "item.answer",
            itemId: call.itemId,
            decision: "cancel",
            note: "Declined by voice.",
          }
        : { _tag: "item.answer", itemId: call.itemId, decision: call.decision };
    case "retry_item":
      return { _tag: "item.retry", itemId: call.itemId };
    case "cancel_item":
      return { _tag: "item.cancel", itemId: call.itemId };
    case "pause_all":
      return { _tag: "pause", reason: "Paused by voice." };
    case "resume_all":
      return { _tag: "resume" };
    case "pause_agent":
      return { _tag: "lane.update", agentId: call.agentId, paused: true };
    case "resume_agent":
      return { _tag: "lane.update", agentId: call.agentId, paused: false };
  }
};

export const doneSpeech = (call: ChangeCall): string => {
  switch (call.tool) {
    case "dispatch_item":
      return `Done. ${quote(call.title)} is on the board.`;
    case "add_outcome":
      return `Done. ${quote(call.title)} is added as an outcome for the Director to plan.`;
    case "answer_escalation":
      return call.decision === "approve"
        ? `Done. I approved ${quote(call.title)}.`
        : call.decision === "cancel"
          ? `Done. I declined ${quote(call.title)}.`
          : `Done. ${quote(call.title)} will run again.`;
    case "retry_item":
      return `Done. ${quote(call.title)} will run again.`;
    case "cancel_item":
      return `Done. I cancelled ${quote(call.title)}.`;
    case "pause_all":
      return "Done. The Director is paused.";
    case "resume_all":
      return "Done. The Director is running again.";
    case "pause_agent":
      return `Done. ${call.agentName} is paused.`;
    case "resume_agent":
      return `Done. ${call.agentName} is running again.`;
  }
};

export type ConfirmOutcome = "confirmed" | "expired" | "no_new_speech" | "unknown_token";

/**
 * `confirm(token)`: succeeds only for the change waiting now, within a minute of its read-back,
 * and only when the owner has spoken since the read-back. The voice model can never confirm for
 * them, because only the owner's own speech moves `heard`.
 */
export const confirm = (
  pending: PendingChange | null,
  token: string,
  heard: number,
  now: number,
): ConfirmOutcome =>
  pending === null || pending.token !== token
    ? "unknown_token"
    : now > pending.expiresAt
      ? "expired"
      : heard <= pending.heardAtReadBack
        ? "no_new_speech"
        : "confirmed";
