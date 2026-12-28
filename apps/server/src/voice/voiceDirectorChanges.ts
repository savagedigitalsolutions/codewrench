import type {
  DirectorBoard,
  DirectorCommand,
  DirectorItem,
  DirectorItemId,
} from "@t3tools/contracts";

/**
 * Changes by voice. Each one is read back first and runs only after the owner explicitly confirms in a new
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
      readonly note?: string;
    }
  | {
      readonly tool: "reassign_item";
      readonly itemId: DirectorItemId;
      readonly title: string;
      readonly agentId: string;
      readonly agentName: string;
      readonly waiting: boolean;
    }
  | {
      readonly tool: "delegate_item";
      readonly itemId: DirectorItemId;
      readonly title: string;
      readonly note?: string;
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
  | { readonly tool: "reassign_item"; readonly agent: string }
  | { readonly tool: "delegate_item" }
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
  readonly itemRevision?: number;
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
    /\b(buy|buying|purchase|purchasing|pay|paying|payment|spend|spending|order (?:a|an|the|more|new|some)|place an order|checkout|subscribe|(?:renew|upgrade|cancel|start|pay for|approve) (?:\w+ ){0,3}(?:plan|account|subscription|tier|billing)|refund|charge (?:the|a|my|their|card)|(?:pay|issue|create|approve) (?:the |an? |my |our )?invoice|(?:change|update|approve|raise|increase|set) (?:the |my |our )?(?:billing|pricing|price|prices|discount|budget))\b/,
  ],
  [
    "client_send",
    /\b(send (?:this|that|it)(?: one)?(?: now)?$|send(?:ing)? (?:\w+ ){0,4}(?:email|e mail|message|text|sms|dm|link|gallery|invoice|reply|quote|contract|proposal|to (?:the |a )?(?:client|couple|customer|him|her|them))|email(?:ing)? (?:the |a |my |our |him |her |them |client|couple)|e mail (?:the |a |my |our |him |her |them |client|couple)|sms (?:the |a |him |her |them |client|couple)|dm (?:the |a |him |her |them |client|couple)|publish(?:ing)? (?:the |a |this |that |to )?\w+|post(?:ing)? (?:the |a |this |that )?(?:to |on )?(?:instagram|facebook|tiktok|linkedin|twitter|x|social|blog|site)|reply(?:ing)? to (?:the |a )?(?:client|couple|customer|email|message|thread)|message (?:the|him|her|them|client|couple)|text (?:the|him|her|them|back|client|couple))\b/,
  ],
  [
    "deleting",
    /\b(delete|deleting|erase|erasing|wipe|wiping|purge|purging|destroy|destroying|drop (?:the |all )?(?:table|tables|database|db|data|records|files|drafts)|trash (?:the |all )?(?:files|drafts|data|records)|remove all|clear out)\b/,
  ],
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
const TOLD =
  /^(?:(?:so|okay|ok|and|hey|hi|well|director)[, ]+)*(?:tell me (?:what|why|how|where|which|who|about|more)|explain|describe)\b/i;
const THEN_MORE = /\b(?:and|then) (?!(?:what|why|how|when|where|which|who)\b)/i;
/** Words that can only want an answer: "tell me what we should do", never "tell Sam", "tell me when it is done" or "and close it". */
export const asksToBeTold = (text: string) => TOLD.test(text.trim()) && !THEN_MORE.test(text);

export const CONFIRM_PROMPT = 'Say "Director, confirm" or say no to cancel.';

// Match the complete raw utterance. Normalization must not strip a question, quote or qualifier.
const DIRECTED_CONFIRMATION =
  /^(?:hey[ ,]+)?director[ ,]+(?:yes[ ,]+)?(?:confirm(?: (?:it|that))?|go ahead|do it)[.!]?$/i;
export const isDirectedConfirmation = (text: string) => DIRECTED_CONFIRMATION.test(text.trim());

const YES =
  /^(yes|yeah|yep|yup|sure|confirm|confirmed|correct|do it|go ahead|go for it|please do|that's right|that is right|ok do it|okay do it|affirmative)(?: (?:go ahead|do it|please do))?$/;
const CANCEL_NAMED = /^cancel (?!(?:that|it|this)(?: one)?$)\S/;
const NO =
  /^(no|nope|stop|never ?mind|cancel|cancel that|cancel it|forget it|don't|do not|wait|hold on|scratch that)\b/;
export const isYes = (text: string) => {
  const words = strip(text);
  return YES.test(words) && !/\b(no|not|don't|wait|but)\b/.test(words);
};
const CORRECTS =
  /^(?:no|nope|wait|hold on)(?: (?:no|sorry|wait))* (?:i (?:meant|mean|said|was (?:talking|asking) about)|the other (?:one|ones)\b)(?!.*\b(?:no|not|don't|stop|cancel|never ?mind|forget|leave|wait|nothing)\b)/;
/**
 * "No, I meant the other one" says what was wanted. It is still a no to whatever was waiting, so
 * this only matters where nothing is.
 */
export const isCorrection = (text: string) => CORRECTS.test(strip(text));
/** "Stop" and "never mind" drop only the change waiting for confirmation, never running work. */
export const isNo = (text: string) => {
  const words = strip(text);
  if (/^wait (?:why|what|which|who|how|when|where|is|are|does|do|did|can|could|will)\b/.test(words))
    return false;
  return NO.test(words) && !CANCEL_NAMED.test(words) && !STOP_ALL_WORK.test(words);
};

const EXPLICIT_STOP =
  /^(?:stop|never ?mind|cancel(?: that| it| this)?|forget it|scratch that|hold on)\b/;
/** The forms above that settle something, for a caller that needs to know which words those are. */
export const DECIDING_FORMS: ReadonlyArray<RegExp> = [
  DIRECTED_CONFIRMATION,
  YES,
  NO,
  EXPLICIT_STOP,
];
/** Distinguishes explicit stop/cancel commands from conversational "no" answers to a Director question. */
export const isExplicitStop = (text: string) => {
  const words = strip(text);
  return EXPLICIT_STOP.test(words) && !CANCEL_NAMED.test(words) && !STOP_ALL_WORK.test(words);
};

/** "All the agents", "all of them": the whole board, not an agent or an item called that. */
const EVERY_ONE =
  "(?:all (?:of )?(?:the |my |our |your |these |those )?(?:agents?|work|jobs|lanes|tasks|items)|all of (?:it|them|this|that)|them all|every (?:single )?(?:agent|job|lane|task|item)|everyone|everything)";
/** An order about the work, where "stop" and "stop all of that" only take back what was said. */
const STOP_ALL_WORK = new RegExp(`^stop (?!all of (?:it|this|that)\\b)${EVERY_ONE}\\b`);
const NOT_A_SUBJECT = new RegExp(
  `^(?:that|it|this|that one|this one|all|the director|the board|${EVERY_ONE})$`,
);
const PRONOUN_SUBJECT =
  /^(that|it|this|that one|this one|the latest|the pending one|the approval|the request)$/;
const BOARD_TARGET = new RegExp(`^(?:all|the director|the board|work|${EVERY_ONE})$`);
const WHOLE_BOARD = new RegExp(
  `^(?:(pause|freeze|hold) (?:${EVERY_ONE}|all|the director|the board|work)|(stop) ${EVERY_ONE}|(start|carry on|continue|resume|unpause|un pause) (?:${EVERY_ONE}|the director|the board))\\b(.*)$`,
);

/** Nothing in "pause everything for a minute" changes what is paused. "Except the gallery" does. */
const WHOLE_BOARD_TAIL =
  /^(?: (?:please|now|right now|immediately|at once|today|for (?:now|today|a (?:bit|minute|moment|second|while)|me)|on the board|that's running|until i (?:say(?: so)?|get back|tell you(?: otherwise)?)|again|thanks|thank you|then))*$/;

/** "Approve the album but not the prints" is more than the shortcut for either half. */
const QUALIFIED =
  /^(?:pause|freeze|resume|unpause|un pause|cancel|kill|abort|retry|rerun|re run|restart|approve|allow|accept|sign off on|decline|deny|reject|refuse)\b.*\b(?:except|unless|but (?:not|only|keep|leave)|(?:only )?if|instead of|rather than)\b/;
/** An item called "Refund if it rains" is no condition. */
const outsideTitles = (text: string, titles: ReadonlyArray<string>) =>
  titles.reduce((rest, title) => {
    const name = clean(title);
    return name === "" ? rest : ` ${rest} `.replace(` ${name} `, " it ").trim();
  }, text);

/** "Okay then, pause everything": what comes before the order adds nothing to it. */
const BEFORE_AN_ORDER =
  /^(?:(?:ok|okay|so|and|then|hey|please|director|now|right|alright|all right|well|oh|um|uh|also)\s+)+/;

/** Maps an utterance to a change, or null when it is not one. */
export const parseChangeIntent = (
  utterance: string,
  /** On a natural call, "to the board called X" names the item X. */
  natural = false,
  /** What the board's items are called, so that an "if" in a name is not taken for a condition. */
  titles: ReadonlyArray<string> = [],
): ChangeRequest | null => {
  const text = strip(clean(utterance).replace(BEFORE_AN_ORDER, ""));
  if (!text || /^tell me about\b/.test(text)) return null;
  const wholeBoard = WHOLE_BOARD.exec(text);
  if (wholeBoard) {
    if (!WHOLE_BOARD_TAIL.test(wholeBoard[4]!)) return null;
    return { tool: wholeBoard[3] ? "resume_all" : "pause_all" };
  }
  if (QUALIFIED.test(outsideTitles(text, titles))) return null;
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
  const subject = (pattern: RegExp) => {
    const found = pattern.exec(text)?.[1]?.trim();
    return found && !NOT_A_SUBJECT.test(found) ? found : null;
  };
  const cancel = subject(/^(?:cancel|kill|abort) (?:the )?(.+)$/);
  if (cancel) return { tool: "cancel_item", query: cancel };
  const retry =
    /^(?:retry|rerun|re run|restart) (?:the )?(.+)$/.exec(text)?.[1] ??
    /^(?:run|try|do) (?:the )?(.+?) again$/.exec(text)?.[1];
  if (retry && !BOARD_TARGET.test(retry)) return { tool: "retry_item", query: retry };
  if (/^mark (?:it|this|that)(?: one| item)? (?:as )?(?:done|complete)$/.test(text))
    return { tool: "answer_escalation", query: null };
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
  const assignment =
    /^(?:assign|reassign|give|hand off|delegate) (?:it|this|that)(?: one| task| item)? to (.+)$/.exec(
      text,
    ) ??
    /^(?:have|ask|get|tell) (.+?) (?:to )?(?:do|handle|take|work on|take care of) (?:it|this|that)(?: one| task| item)?$/.exec(
      text,
    );
  if (assignment) {
    const agent = assignment[1]!.replace(/^the /, "");
    return agent === "director" ? { tool: "delegate_item" } : { tool: "reassign_item", agent };
  }
  if (
    /^(?:(?:you )?(?:handle|take care of) (?:it|that|this)(?: one)?|(?:you )?make the call)$/.test(
      text,
    )
  )
    return { tool: "delegate_item" };
  const delegated = /^(?:have|ask|get|tell) (.+?) to (.+)$/.exec(text);
  if (delegated) {
    const target = delegated[1]!.trim();
    // Let direct instructions to the Director flow to the autonomous Voice Director LLM
    // so it can message the Director's thread, open sessions, or coordinate multiple lanes.
    if (/^(?:the )?director$/i.test(target)) return null;
    return { tool: "dispatch_item", agent: target, task: delegated[2]! };
  }
  const addressed = /^(?:have|ask|get|tell) (.+)$/.exec(text);
  if (addressed) {
    if (/^(?:the )?director\b/i.test(addressed[1]!.trim())) return null;
    return { tool: "dispatch_item", agent: null, task: addressed[1]!, addressed: true };
  }
  // Never hijack requests to spin up/create an agent, session, or thread into a dumb board queue item;
  // those belong to the autonomous Voice Director (launch_session / create_agent).
  if (
    /^(?:create|start|open|spin up|launch|make|add)\b/.test(text) &&
    /\b(?:agent|specialist|worker|assistant|session|thread|chat|conversation)s?\b/.test(text)
  ) {
    return null;
  }
  const named = subject(
    /^(?:dispatch|queue|queue up|add|create|start|put)(?: a| an| new| a new)?(?: item| task| job)(?: to| on| for)?(?: the| my| our)?(?: board| queue| backlog)(?: called| named| titled| saying| to| for) (.+)$/,
  );
  if (natural && named) return { tool: "dispatch_item", agent: null, task: named };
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
  const referencedItem = (): DirectorItem | Resolved =>
    board.items.find((entry) => entry.id === context?.lastReferencedItemId) ?? {
      kind: "say",
      speech: "Which current board item do you mean?",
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
    case "delegate_item":
    case "reassign_item": {
      const item = referencedItem();
      if (!isItem(item)) return item;
      if (
        item.state !== "needs_owner" &&
        !(request.tool === "reassign_item" && item.state === "queued")
      )
        return {
          kind: "say",
          speech: "That item is no longer waiting for a decision or assignment.",
        };
      if (item.questionKind === "allow" || neverByVoice(`${item.title} ${item.question ?? ""}`))
        return {
          kind: "screen",
          reason: "hard_stop",
          speech: "That decision needs your review on screen.",
        };
      if (request.tool === "delegate_item")
        return {
          kind: "call",
          call: { tool: "delegate_item", itemId: item.id, title: item.title },
        };
      const matches = agents.filter(
        (agent) => clean(agent.name).replace(/^the /, "") === request.agent,
      );
      if (matches.length !== 1)
        return { kind: "say", speech: "Which agent should take it? Please use their full name." };
      const agent = matches[0]!;
      if (agent.id === item.laneAgentId)
        return { kind: "say", speech: `${agent.name} already has ${quote(item.title)}.` };
      return {
        kind: "call",
        call: {
          tool: "reassign_item",
          itemId: item.id,
          title: item.title,
          agentId: agent.id,
          agentName: agent.name,
          waiting: item.state === "needs_owner",
        },
      };
    }
    case "answer_escalation": {
      const decision = request.decision ?? "approve";
      const item = request.query === null ? referencedItem() : pick(request.query);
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
      const item = PRONOUN_SUBJECT.test(request.query) ? referencedItem() : pick(request.query);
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

/** The spoken read-back; the change runs only after a directed confirmation. */
export const readBack = (call: ChangeCall, agents: ReadonlyArray<VoiceAgent>): string => {
  const ask =
    ("note" in call && call.note ? `With the note ${quote(call.note)}. ` : "") + CONFIRM_PROMPT;
  switch (call.tool) {
    case "dispatch_item": {
      const lane = agents.find((agent) => agent.id === call.laneAgentId)?.name;
      return `I'll add ${quote(call.title)} to the board${lane ? ` for ${lane}` : ""}. ${ask}`;
    }
    case "add_outcome":
      return `I'll add the outcome ${quote(call.title)} for the Director to plan. ${ask}`;
    case "reassign_item":
      return `I'll assign ${quote(call.title)} to ${call.agentName}.${call.waiting ? " The decision will still be yours." : ""} ${ask}`;
    case "delegate_item":
      return `I'll ask the Director to decide ${quote(call.title)}. ${ask}`;
    case "answer_escalation":
      if (call.readBackOverride)
        return call.readBackOverride.replace(/Say yes to confirm\.$/, CONFIRM_PROMPT);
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
    case "reassign_item":
      return { _tag: "item.reassign", itemId: call.itemId, laneAgentId: call.agentId };
    case "delegate_item":
      return {
        _tag: "item.delegate_to_director",
        itemId: call.itemId,
        ...(call.note ? { note: call.note } : {}),
      };
    case "answer_escalation": {
      const note = call.note ?? (call.decision === "cancel" ? "Declined by voice." : null);
      return {
        _tag: "item.answer",
        itemId: call.itemId,
        decision: call.decision,
        ...(note ? { note } : {}),
      };
    }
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
    case "reassign_item":
      return `${call.agentName} now has ${quote(call.title)}.`;
    case "delegate_item":
      return `I asked the Director to decide ${quote(call.title)}.`;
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
 * and only on a later accepted turn. The caller checks directed authorization on the raw
 * transcript before invoking this function. No speaker identity is inferred.
 */
export const confirm = (
  pending: Pick<PendingChange, "token" | "heardAtReadBack" | "expiresAt"> | null,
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
