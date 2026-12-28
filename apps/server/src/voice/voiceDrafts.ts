import type { DirectorItem } from "@t3tools/contracts";

import {
  draftNoun,
  isDraftItem,
  type DraftKind,
  type DraftRequest,
} from "../director/draftItems.ts";
import { clean, isNo, isYes } from "./voiceDirectorChanges.ts";

/**
 * "Draft an email to Jessica about her timeline", heard on a call. Reads who it is to, what kind
 * and what it should say, all in the person's own words. Pure: it makes no card and sends nothing.
 */

export interface DraftAsk {
  readonly kind: DraftKind;
  /** Null when nobody was named; a "her" or "them" names nobody. */
  readonly who: string | null;
  readonly what: string | null;
  /** How they described it, such as "a short email" or "a reply". */
  readonly style: string | null;
  /** They also asked for it to be sent, which a call never does. */
  readonly asksToSend: boolean;
}

/** A question about a draft that waits for the next thing said to the Director. */
export interface OpenDraftAsk {
  readonly ask: DraftAsk;
  readonly at: number;
}

export const DRAFT_ANSWER_MS = 2 * 60_000;

const LEAD =
  /^(?:(?:please|just|okay|ok|so|now|also|then|and|hey|well|um|uh)[,\s]+|(?:can|could|would|will) you (?:please |just )?|(?:i need|i want|i'd like|i would like) you to |(?:go ahead and|help me(?: to)?|let's|i want to|i need to|we need to|i'd like to|i would like to)\s+)+/i;

const KIND =
  "(?<kind>e-?mails?|text messages?|texts?|sms|chat messages?|direct messages?|messages?|dms?|notes?|reply|replies|response)";
const WRITES = "draft|write|compose|prepare|put together|type up";
const SENDS = "send|shoot|fire off";
const VERB = `(?<verb>(?:${WRITES})(?: up)?(?: and (?:then )?send)?|${SENDS})`;
/** What has to follow the kind, so an "email template" or a "message queue" is no draft. */
const AFTER =
  "(?= *(?:$|[,.:;!?]| (?:to|for|about|regarding|concerning|saying|that|telling|letting|asking|inviting|reminding|thanking|confirming|explaining|apologi[sz]ing|with|on|in|and|so|back)\\b))";
const WORD = "[\\p{L}\\p{N}.'’&-]+";
const NOT_ADJECTIVE = "(?!(?:to|for|about|from|in|on|of|and|that|saying)\\b)";

/** "Send Jessica a quick email about…" */
const NAMED_FIRST = new RegExp(
  `^${VERB} (?!(?:a|an|and|another|one|me|us|up|the draft|the email|the message|the text)\\b)(?<who>(?:(?:the|my|our) )?${WORD}(?: ${WORD}){0,3}?) (?:an?|another) (?<adjectives>(?:${NOT_ADJECTIVE}${WORD} ){0,3}?)${KIND}(?: draft)?${AFTER}(?<rest>.*)$`,
  "iu",
);
/** "Draft a quick email to Jessica about…" */
const KIND_FIRST = new RegExp(
  `^${VERB} (?<self>me |us )?(?<article>(?:an?|another|the|this|that|my|our|one) )?(?<adjectives>(?:${NOT_ADJECTIVE}${WORD} ){0,4}?)${KIND}(?: draft)?${AFTER}(?<rest>.*)$`,
  "iu",
);
/** "Email Jessica about…", "Reply to Jessica…" */
const KIND_AS_VERB = new RegExp(
  `^(?<kind>e-?mail|text|message|dm|(?:write|reply|respond)(?: back)? to) (?<rest>.+)$`,
  "iu",
);
/** A lowercase word after "email" is usually the start of a sentence about email itself. */
const NAMES_SOMEONE =
  /^(?:\p{Lu}|(?:the|my|our|a|an|her|him|them|everyone|everybody|someone|somebody)\b)/u;
const POINTS_AT_SCREEN =
  /^(?:the|this|that|my|our)\s+(?:question|item|card|approval|request|settings?|thread|board|agents?)\b/i;

const SAYS =
  /(?:\s*[,:;]\s*|\s+)(?=(?:about|regarding|concerning|on|saying|says?|that|telling|letting|asking|thanking|confirming|explaining|reminding|inviting|apologi[sz]ing|with|because|so|in|for|if|whether|to (?:say|ask|tell|let|thank|confirm|explain|remind|invite|apologi[sz]e|follow|check|see)|and (?:say|ask|tell|let|thank|confirm|explain|remind|invite|apologi[sz]e))\b)|\s*[,:;]\s+/i;
const GERUND = /^(?:telling|letting|asking|inviting|reminding|thanking)\s+/i;
/** Where the name ends after "telling" or "Text": "Jessica the address", "Jessica we're late". */
const NAME_ENDS =
  /\s+(?=(?:the|a|an|her|his|their|my|our|your|this|that|to|for|know|about|if|whether|when|where|how|why|what|we|i|we're|we'll|i'm|i'll|it|it's|he|she|they|you|you're|there|not|yes|no|on|at|in|and (?:say|ask|tell|let))\b)/i;

const NOBODY =
  /^(?:her|him|them|they|it|that|this|he|she|you|me|us|myself|self|someone|somebody|anyone|everyone|everybody|one)$/i;
const PLAIN_ADJECTIVES = /^(?:quick|new|nice|little|simple|draft|good|proper|email|text)$/i;
/** These say how to write it, and not what it is about. */
const TONE_ADJECTIVES = /^(?:short|brief|friendly|polite|formal|professional|long|warm|kind)$/i;

/** Things a message can be written in, on or about, also where the word ends like a job: "folder". */
const THINGS = new Set(
  (
    "answer app article banner behavior behaviour board book box branch buffer build bug button " +
    "calculator calendar campaign card center channel chapter chart checklist cluster code color " +
    "comment computer connector container contract corner counter cover database deck description " +
    "doc document door email error event factor feed file filter floor flyer folder " +
    "footer form forum gallery generator header hero importer inbox indicator invoice issue job " +
    "layer letter link list log logger mail matter menu message monitor motor newsletter note " +
    "notebook number offer order page paper parameter parser phone playlist poster post power " +
    "printer project proposal pull question quarter record register reminder repo report request " +
    "review router scanner screen section selector server sheet site slider spreadsheet story " +
    "summer table task template text thread ticket timer tower tracker trailer trigger vector wall " +
    "weather website widget wiki winter"
  ).split(" "),
);
const PEOPLE = new Set(
  (
    "accountant adult agency applicant architect artist assistant association attendant attendee " +
    "attorney audience aunt authority band bank boss boyfriend bride bro brother " +
    "buddy business candidate captain chef chief child children choir church city clerk client " +
    "clinic club coach colleague committee community company congregation consultant contact " +
    "council couple cousin coworker crew crowd customer dad daughter dean dentist department desk " +
    "doc doctor electrician embassy family father fiance fiancé fiancee fiancée " +
    "firm folks friend girlfriend grandma grandpa groom group guest guy guys hall hospital host " +
    "hostess hotel household hr husband intern kid kids lady landlady landlord lawyer lead " +
    "library mate mechanic member merchant mom mother mum nanny neighbor neighbour nephew niece " +
    "nurse office organist organization parent parents participant partner party patient people " +
    "person pharmacy planner plumber police principal prospect receptionist recipient relative " +
    "rep representative resident restaurant roommate school secretary shop sibling side sister " +
    "son spouse staff store student studio supplier support surgeon team tenant therapist uncle " +
    "university venue vet vip wife witness"
  ).split(" "),
);
const JOB = /(?:er|or|ist|ian|[a-z]man|[a-z]woman|[a-z]men|[a-z]women)$/;

/** Who "the bride" or "my editor" is, as opposed to "the changelog", which is no one. */
const isSomeone = (who: string) => {
  const known = /^(?:the|my|our|a|an|this|that|his|her|their|your|these|those|all|every) /i;
  const head = who
    .replace(known, "")
    .split(/[,;:]| (?:and|or|of|at|from|for|in|on|who|whose|with|named|called|we|I) /)[0]!
    .trim();
  const last = head.split(" ").at(-1) ?? "";
  const word = last.toLowerCase().replace(/['’]s?$/, "");
  const forms = [word, word.replace(/s$/, ""), word.replace(/es$/, ""), word.replace(/ies$/, "y")];
  if (forms.some((form) => THINGS.has(form))) return false;
  return (
    !known.test(who) ||
    /^\p{Lu}/u.test(last) ||
    forms.some((form) => PEOPLE.has(form) || PEOPLE.has(form.split("-")[0]!) || JOB.test(form))
  );
};

const SEND_TAIL =
  /(?:\s*[,;.]\s*|\s+)(?:(?:and|then|and then)\s+)(?:please\s+|just\s+|go ahead and\s+)?(?:send|text|email|fire|shoot)(?:\s+(?:it|that|this))?(?:\s+(?:off|out|over|now|right away|right now|straight away|immediately|asap|today|for me|to (?:her|him|them)|when (?:it's|you're|it is|you are) (?:done|ready|finished)))*[\s.!]*$/i;
const BARE_SEND =
  /^(?:send|text|e-?mail|shoot|fire)(?: off)? (?:it|that|this|them|(?:the|that|this|my) (?:draft|e-?mail|text|message|reply|note)(?: draft)?)(?: (?:off|out|over|now|right away|right now|immediately|asap|today|for me|please))*(?: to (?<who>.+))?$/i;

const trimmed = (words: string) =>
  words
    .replace(/\s+/g, " ")
    .replace(/^[\s,.;:!?-]+|[\s,.;:!?-]+$/g, "")
    .trim();

const withoutLead = (text: string) => trimmed(text).replace(LEAD, "").trim();

const kindOf = (words: string): DraftKind =>
  /^e-?mail/i.test(words) ? "email" : /^(?:text|sms)/i.test(words) ? "text" : "message";

/** A name as it can stand on the card, or null when it names nobody. */
const person = (words: string): string | null => {
  const name = trimmed(words)
    .replace(/^(?:it's|its|it is|that's|to|for|oh|um|uh)\s+/i, "")
    .replace(/\s+(?:please|now|today)$/i, "")
    .replace(/['’]s (?:last |latest |new )?(?:e-?mail|text|message|note|reply|question)$/i, "")
    .trim();
  return name === "" || NOBODY.test(name) || name.split(" ").length > 10 || name.length > 120
    ? null
    : name;
};

const content = (words: string): string | null => trimmed(words) || null;

/** "The bride, Jessica": the comma belongs to the name. */
const ROLE_AND_NAME =
  /^((?:the|my|our|a|his|her|their) [^,:;]+), (\p{Lu}[\p{L}'’-]*(?: \p{Lu}[\p{L}'’-]*){0,2})(?=$|[,:;]| (?:about|regarding|concerning|saying|that|telling|letting|asking|with|to|and)\b)/u;

/** Splits "Jessica about her timeline" into who and what. */
const recipientFirst = (words: string): { who: string | null; what: string | null } => {
  const both = ROLE_AND_NAME.exec(words);
  if (both && SAYS.exec(both[1]!) === null)
    return {
      who: person(both[0]),
      what: content(words.slice(both[0].length)),
    };
  const cut = SAYS.exec(words);
  return cut === null
    ? { who: person(words), what: null }
    : {
        who: person(words.slice(0, cut.index)),
        what: content(words.slice(cut.index + cut[0].length)),
      };
};

const readRest = (rest: string): { who: string | null; what: string | null } => {
  const words = trimmed(rest).replace(/^back\s+/i, "");
  if (words === "") return { who: null, what: null };
  const to = /^(?:to|for)\s+/i.exec(words);
  if (to) return recipientFirst(words.slice(to[0].length));
  const gerund = GERUND.exec(words);
  if (gerund) {
    const named = words.slice(gerund[0].length);
    const end = NAME_ENDS.exec(named);
    return { who: person(end ? named.slice(0, end.index) : named), what: words };
  }
  // A name at the end is not read as who it is to: "about the trip to Paris" is to nobody yet.
  return { who: null, what: content(words) };
};

/** The whole of a message asked for as "Text Jessica the address". */
const readVerb = (rest: string) => {
  const first = rest.split(" ")[0]!;
  if (/^(?:her|him|them)$/i.test(first))
    return { who: null, what: content(rest.slice(first.length)) };
  // "Email the gallery link to Jessica"
  if (/^(?:the|my|our|a|an|this|that)\s/i.test(rest)) {
    const says = SAYS.exec(rest);
    const to =
      /\s+to\s+(?!(?:say|ask|tell|let|thank|confirm|explain|remind|invite|follow|check)\b)/i.exec(
        says ? rest.slice(0, says.index) : rest,
      );
    if (to) {
      const named = recipientFirst(rest.slice(to.index + to[0].length));
      return {
        who: named.who,
        what: content([rest.slice(0, to.index), named.what].filter(Boolean).join(", ")),
      };
    }
    return recipientFirst(rest);
  }
  const says = SAYS.exec(rest);
  const end = NAME_ENDS.exec(rest);
  if (end && (!says || end.index < says.index))
    return { who: person(rest.slice(0, end.index)), what: content(rest.slice(end.index)) };
  return recipientFirst(rest);
};

/**
 * A request for one message to somebody, with the Director's name already taken off. Null for
 * anything else: a post, a report, a note to remember, or a message to one of the agents.
 */
export const parseDraft = (
  raw: string,
  agentNames: ReadonlyArray<string> = [],
): DraftAsk | null => {
  const heard = withoutLead(raw.replace(/\s+/g, " "));
  const text = trimmed(heard.replace(SEND_TAIL, ""));
  const wantsSent = text !== trimmed(heard);
  const toAgent = (kind: DraftKind, who: string | null) =>
    kind === "message" &&
    who !== null &&
    (/\bagents?\b/i.test(who) ||
      ["director", ...agentNames].some((name) => clean(name) === clean(who)));

  const named = NAMED_FIRST.exec(text)?.groups;
  const asked = named ?? KIND_FIRST.exec(text)?.groups;
  if (asked) {
    const verb = asked.verb!.toLowerCase();
    const sends = new RegExp(`(?:^|\\b)(?:${SENDS})$`, "i").test(verb);
    const kind = kindOf(asked.kind!);
    const rest = asked.rest ?? "";
    const { who, what } = named ? { who: person(named.who!), what: content(rest) } : readRest(rest);
    // "Send me an email about…" is for the person speaking.
    if (sends && asked.self !== undefined && who === null) return null;
    // "Write a note about the roof" is something to remember.
    if (/^notes?$/i.test(asked.kind!) && who === null) return null;
    if (/\b(?:myself|me)$/i.test(trimmed(rest)) && who === null && what === null) return null;
    if (toAgent(kind, who) || (who !== null && !isSomeone(who))) return null;
    // "A message in the changelog", "a message and post it": something is done with it elsewhere.
    if (who === null && /^(?:in|on|so|and)\b/i.test(trimmed(rest))) return null;
    const adjectives = (asked.adjectives ?? "")
      .trim()
      .split(" ")
      .filter((word) => word !== "" && !PLAIN_ADJECTIVES.test(word));
    const reply = /^(?:repl|response)/i.test(asked.kind!);
    const described = [...adjectives, asked.kind!].join(" ").toLowerCase();
    const style =
      adjectives.length > 0 || reply
        ? `${/^[aeiou]/.test(described) ? "an" : "a"} ${described}`
        : null;
    const tellsWhat = adjectives.some((word) => !TONE_ADJECTIVES.test(word));
    return {
      kind,
      who,
      what: what ?? (tellsWhat ? style : null),
      style,
      asksToSend: wantsSent || sends,
    };
  }

  const verb = KIND_AS_VERB.exec(text)?.groups;
  if (!verb) return null;
  const rest = trimmed(verb.rest!);
  if (!NAMES_SOMEONE.test(rest) || POINTS_AT_SCREEN.test(rest)) return null;
  const kind = kindOf(verb.kind!);
  const { who, what } = readVerb(rest);
  if (toAgent(kind, who) || (who !== null && !isSomeone(who))) return null;
  return {
    kind,
    who,
    what,
    style: /^(?:reply|respond)/i.test(verb.kind!) ? "a reply" : null,
    asksToSend: wantsSent || !/ to$/i.test(verb.kind!),
  };
};

/** "Send it", with or without a name. `who` is null when nobody was named. */
export const parseBareSend = (raw: string): { readonly who: string | null } | null => {
  const found = BARE_SEND.exec(withoutLead(raw.replace(/\s+/g, " ")));
  if (!found) return null;
  const who = found.groups?.who;
  if (who === undefined) return { who: null };
  const named = recipientFirst(trimmed(who)).who;
  return named !== null && !isSomeone(named) ? null : { who: named };
};

/** Others may be in the room, so the answer needs the name. */
export const askForRest = ({ who, what }: Pick<DraftAsk, "who" | "what">) =>
  `${
    who === null
      ? what === null
        ? "Who is it for, and what should it say?"
        : "Who is it for?"
      : "What should it say?"
  } Start with Director.`;

/** Whether `text` can be the answer to the open question, and not a yes, a no or a new question. */
export const canAnswerDraft = (text: string) => {
  const words = trimmed(text);
  return (
    words !== "" &&
    !isYes(words) &&
    !/^(?:h+m+|m+|uh+|um+|huh|uh huh|mm hmm|right|sure|thanks|thank you|hello|hi|hey)$/i.test(
      words,
    ) &&
    !/^(?:who|what|when|where|why|how|which|is|are|do|does|did|can|could|will|would|should)\b.*\?\s*$/i.test(
      text.trim(),
    )
  );
};

export const dropsDraft = (text: string) =>
  isNo(text) ||
  /^(?:never ?mind|forget it|cancel(?: it| that)?|stop|skip it)\b/i.test(trimmed(text));

/** The request with the answer in it, or null when the words answer nothing. */
export const fillDraft = (ask: DraftAsk, raw: string): DraftAsk | null => {
  const heard = trimmed(raw);
  const text = trimmed(heard.replace(SEND_TAIL, ""));
  const asksToSend = ask.asksToSend || text !== heard;
  if (text === "") return null;
  if (ask.who !== null) return { ...ask, what: text, asksToSend };
  const { who, what } = recipientFirst(
    text.replace(/^(?:it's|its|it is|that's)\s+/i, "").replace(/^(?:to|for)\s+/i, ""),
  );
  if (who === null) return null;
  return {
    ...ask,
    who,
    what: ask.what === null ? what : [ask.what, what].filter(Boolean).join(", "),
    asksToSend,
  };
};

export const complete = (ask: DraftAsk): DraftRequest | null =>
  ask.who === null || ask.what === null
    ? null
    : {
        kind: ask.kind,
        who: ask.who,
        what:
          ask.style === null || ask.what === ask.style ? ask.what : `${ask.what} (${ask.style})`,
      };

/** "Send it to Jessica", as the draft it can only become. */
export const sendAsDraft = (who: string | null): DraftAsk => ({
  kind: "message",
  who,
  what: null,
  style: null,
  asksToSend: true,
});

export const STARTS_AFTER_PAUSE =
  "The Director is paused, so the draft starts after you approve it and resume the Director.";
export const NEVER_SENDS = "I never send from a call. You do that on screen.";
export const NO_DRAFT_CARD = "Okay. I made no card.";
export const DRAFTS_OFF =
  "I can't start a draft, because the Director isn't set to start work. You can change that in Settings. Nothing was written or sent.";
export const SETTINGS_UNREAD =
  "I can't start a draft right now, because I couldn't read the settings. Nothing was written or sent.";
export const NO_WRITER =
  "I can't put a draft card up, because there is no agent here to write it. Nothing was written or sent.";

export const cardMade = (request: DraftRequest, asksToSend: boolean) =>
  [
    ...(asksToSend ? [NEVER_SENDS] : []),
    `A card for a draft of ${draftNoun(request.kind)} to ${request.who} is on your screen.`,
    "Nothing has been written or sent. Your agent writes the draft once you approve the card there.",
  ].join(" ");

/** The same request again: where its one card stands. */
export const cardStands = (item: Pick<DirectorItem, "state" | "questionKind">) => {
  if (item.state === "needs_owner" && item.questionKind === "allow")
    return "That card is already on your screen. Nothing is written or sent until you approve it there.";
  if (item.state === "done" || item.questionKind === "confirm_done")
    return "That draft is already written. Its card says where it is, and it was not sent.";
  if (item.state === "needs_owner")
    return "That card is already on your screen, and it has a question for you.";
  return "You already approved that card, and your agent is writing the draft. Nothing is sent.";
};

/** Draft cards that still count: not one that was cancelled or gave up. */
export const standingDrafts = <T extends Pick<DirectorItem, "spec" | "state" | "createdAt">>(
  items: ReadonlyArray<T>,
  since: number,
): ReadonlyArray<T> =>
  items.filter(
    (item) =>
      isDraftItem(item) &&
      item.state !== "cancelled" &&
      item.state !== "failed" &&
      (item.state !== "done" || Date.parse(item.createdAt) >= since),
  );
