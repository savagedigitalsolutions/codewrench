import {
  clean,
  DECIDING_FORMS,
  isDirectedConfirmation,
  isNo,
  isYes,
} from "./voiceDirectorChanges.ts";
import { askedAsMe, parseTriageCommand } from "./voiceDirectorStage.ts";
import { contentWords } from "./voiceMemoryText.ts";

// Transcript evidence only. A voice match or an open call cannot establish the listener.
const ADDRESS = /^(?:(?:hey|ok|okay)\s*,?\s+)?director\b[,:.\s-]*/i;
const OTHER_PERSON =
  /^(?:(?:hey|hi|ok|okay|thanks|yes|no)\s*,?\s+)?(?!(?:please|wait|so|actually|now|instead|first|then|well|director)\b)[\p{L}'-]+(?:,\s+|\s+(?=(?:can|could|would|will|are|did) you\b|please\b|pause\b|resume\b|approve\b|open\b|move\b))/iu;
const ASIDE =
  /\b(?:talking to|speaking to|on the phone with|not you|wasn't asking you|not for you|talking on the phone|in the other room|someone else|talking with|on another call)\b/;
const LITERAL =
  /^(?:please )?(?:(?:can|could|would) you )?(?:type|dictate|write down|take dictation|start (?:typing|dictation|dictating)|insert (?:literally|exactly|the words)|write (?:literally|exactly|the words)|literal dictation|dictation mode|repeat after me)\b/;
const WORK =
  /\b(?:agenda|board|status|blocked|stuck|waiting|running|lanes?|agents?|workflow|approvals?|pending|tasks?|items?|reviews?|work|working|director|threads?|projects?|models?|providers?|sessions?|triage|sign in|codex|recently|backlog|desk|fallback|jobs?|queue|briefing|summary|recap|overview|blockers)\b/;
const REQUEST =
  /^(?:(?:ok|okay|please|now|so|and) )*(?:(?:can|could|would|will) you (?:please )?)?(?:display|view|inspect|investigate|fix|build|launch|make the call|pull up|bring up|go to|take me to|message|pause|resume|approve|decline|reject|cancel|retry|assign|reassign|delegate|add|create|open|show|compare|run|mark|use|send|email|buy|delete|have(?! you\b)|draft|write|tell me about|catch me up|brief me|give me|go back|go with|go ahead and|you (?:handle|decide)|just handle|what (?:changed|just happened|do you need)|how are things|what about|who's handling|what do you recommend|move|switch|start|stop)\b/;
const SHORT =
  /^(?:no|nope|no cancel|never ?mind|forget it|don't|do not|wait|hold on|scratch that|repeat that|say that again|what did you say|what (?:does|would) that do|what happens if i say yes|which one|who is that for|tell me more|explain that|what's the question|what is the question|previous one|next one|thanks|thank you|god bless(?: you)?|hey|hi|hello|yo|are you there|can you hear me)$/;
const LEAD_IN =
  "(?:(?:so|and|but|ok|okay|well|hmm|hey|hi|yeah|right|oh|thanks|good (?:morning|afternoon|evening)) )*";
const FOLLOW_UP = new RegExp(
  `^${LEAD_IN}(?:(?:what|why|how|when|where|which|who)(?:'s|'re|'d|'ll)?|any|anything|(?:is|are|was|were|did|does|do|have|has|should|would|could|can|will)(?:n't)?|am i|tell me|i(?:'m| am| was)? wonder(?:ing)? (?:about|if|whether|what|why|how|when|where|which|who))\\b`,
);
// "What would you do" starts like "Sam would you", but nobody is called What.
const QUESTION_WORD = new RegExp(`^${LEAD_IN}(?:what|why|how|when|where|which|who)\\b`);
const MAX_FOLLOW_UP_WORDS = 24;
/** "What did you say, Sam?" is for Sam; "What did you say, then?" is not. */
const LAST_NAME =
  /,\s*(?!(?:then|though|please|exactly|right|again|anyway|actually|today|tomorrow|now|instead|too|yet)\b)[\p{L}'-]+[.!?]*$/iu;

/**
 * A plain question asked during a call without the Director's name. It may be answered, but the
 * caller must not let it open, change or confirm anything, and must stay silent when the answer
 * shows it was meant for someone else in the room.
 */
export function isFollowUpQuestion(raw: string): boolean {
  const text = raw.trim();
  const words = clean(text);
  return (
    FOLLOW_UP.test(words) &&
    words.split(" ").length <= MAX_FOLLOW_UP_WORDS &&
    !ASIDE.test(words) &&
    (QUESTION_WORD.test(words) || !OTHER_PERSON.test(text)) &&
    !LAST_NAME.test(text)
  );
}

// How sentences to the Director start, and what they end on, none of which is anybody's name.
const NOT_A_NAME = new Set(
  (
    "director yeah yep yup yes no nope nah ok okay sure right hello hi hey honestly actually great cool " +
    "thanks thank alright hmm hm oh ah um uh fine perfect maybe look listen basically first second third " +
    "also anyway sorry sometimes today tomorrow tonight correct exactly absolutely definitely wow man dude " +
    "good nice awesome next finally lastly later but and or because if when what why how where which who " +
    "whose please wait so now instead then well though again too yet here there that this it i i'm i've i'd " +
    "i'll it's that's what's how's let's we you they he she everyone everything everybody somebody someone " +
    "anyone anybody nobody nothing something work agents codewrench " +
    "skip stop continue repeat cancel pause resume approve open confirm check go do tell show read send " +
    "don't just never always quick quickly seriously really still question umm uhh erm er mhm mm mmm yo anyways " +
    "excellent wonderful brilliant gotcha true kindly meanwhile however otherwise alternatively " +
    "codex claude gemini opus sonnet haiku fable qwen openai anthropic github google stripe vercel " +
    "instagram facebook tiktok youtube pinterest linkedin " +
    "monday tuesday wednesday thursday friday saturday sunday morning afternoon evening"
  ).split(" "),
);
/** Apps connected here and companies the owner names. Talking about one is not calling a person. */
type Apps = ReadonlyArray<string>;
const isName = (word: string | undefined, apps: Apps) =>
  word !== undefined &&
  /^\p{Lu}/u.test(word) &&
  !NOT_A_NAME.has(word.toLowerCase()) &&
  !apps.some((app) => app.toLowerCase() === word.toLowerCase());
const GREETING = "(?:hey|hi|hello|ok|okay|thanks|yes|no)";
const CALLS_NAME = new RegExp(
  `^(?:${GREETING}\\s*,?\\s+)?([\\p{L}'-]+),?\\s+(?=(?:can|could|would|will|are|did|do|have) you\\b|(?:please|pause|resume|approve|open|move|confirm|cancel|stop|delete|send)\\b)`,
  "iu",
);
const GREETS_NAME = /^(?:hey|hi|hello)\s*,?\s+([\p{L}'-]+)/iu;
const ENDS_ON_NAME = /,\s*([\p{L}'-]+)[.!?]*$/u;
/** "It's me, Sam" and "in Orlando, Florida" end on a name without calling anyone. */
const NAMES_ITSELF =
  /\b(?:(?:it's|this is|i'm)\b[^.!?]*|(?:in|at|near|from|to) \p{L}+),\s*[\p{L}'-]+[.!?]*$/iu;

/**
 * "Hi Acme Books" greets an app whose name is more than one word. "Hi Ann-Marie" and "Hi Ann
 * Smith" are not for an app called Ann, and neither are "Hi Ann B. Smith" and "Hi Ann van Buren".
 */
const REST_OF_NAME =
  /^(?:[\p{L}\p{N}\p{Pd}'’]|\s+(?:(?:van|von|der|den|de|del|della|di|da|dos|du|la|le|el|al|bin|ibn|ten|ter|st|and)\.?\s+)*(?!I(?:['’\s]|$))(?:[dl]['’])?\p{Lu})/u;
const greetsApp = (text: string, apps: Apps) => {
  const said = text.replace(/^(?:hey|hi|hello)\s*,?\s+/iu, "");
  return apps.some(
    (app) =>
      said.toLowerCase().startsWith(app.toLowerCase()) &&
      !REST_OF_NAME.test(said.slice(app.length)),
  );
};

/** Calls somebody else by name. */
const callsSomeone = (text: string, apps: Apps) =>
  isName(CALLS_NAME.exec(text)?.[1], apps) ||
  (isName(GREETS_NAME.exec(text)?.[1], []) && !greetsApp(text, apps)) ||
  (isName(ENDS_ON_NAME.exec(text)?.[1], apps) && !NAMES_ITSELF.test(text));

/** "Give me a second, I'm on the phone" tells whoever just walked in to wait. */
const ASKS_TO_WAIT =
  /^(?:(?:sorry|please|just) )*(?:give me|hold on|hang on|wait|one|a) .*\b(?:i'm|i am|we're|we are) (?:still )?on (?:the phone|a call)$/;

/**
 * Said to somebody else by name, or about talking to them. Never asked of words that start with
 * "Director": those were said to it, whoever else they name, and get an answer.
 */
const isForSomeoneElse = (text: string, apps: Apps) =>
  ASIDE.test(clean(text)) || ASKS_TO_WAIT.test(clean(text)) || callsSomeone(text, apps);

/**
 * On an open call the person is talking to the Director unless their words say otherwise. This only
 * settles that they get a reply. What it may do is decided elsewhere, as strictly as ever.
 */
export const isSaidToDirector = (raw: string, apps: Apps = []): boolean => {
  const text = raw.trim();
  return clean(text) !== "" && (ADDRESS.test(text) || !isForSomeoneElse(text, apps));
};

/** Tells the Director it was not spoken to, or tells someone that a person is busy talking. */
const TALKS_TO_OTHERS =
  /\b(?:not you|not for you|wasn't asking you|(?:i'm|i am|i was|i'll be|we're|we are|we were|you|you're|he|he's|she|she's|they|they're) (?:\w+ )?(?:talking|speaking|on the phone|on another call|in the other room)(?! to me\b))\b/;
/** "Is mum still on the phone with grandma?" asks about somebody, not about the person asking. */
const OTHERS_TALK =
  /\b(?:is|isn't|was|wasn't|are|aren't|were|weren't|has|hasn't|have|haven't|had) (?!(?:i|we)\b)(?:(?!agents?\b|director\b)[\w']+ ){1,4}(?:on the phone|on another call|in the other room|talking|speaking)\b/;
/** Handing on what is being talked about. "Send it to someone else" is about anything at all. */
const HANDS_ON =
  /\b(?:give|giving|hand|handing|assign|assigning|reassign|reassigning|pass|passing|delegate|delegating) (?:it|that|this|them|these|those|that one|this one)(?: over| on| off)? to someone else\b/;
/** "Can someone else pick up the kids?" Only words about the work make that one for the Director. */
const isSomeoneElsesErrand = (words: string) =>
  /\bsomeone else\b/.test(words) && !HANDS_ON.test(words) && !WORK.test(words);
/** "Draft an email to the bride, Jessica" may say who gets it, or who is asked to do it. */
const WRITES_TO_SOMEONE =
  /\b(?:draft|write|send|email|message|reply)\b.*\b(?:to|for)\s+(?:the|a|an|my|our|his|her|their)\s+(?:[\p{L}'-]+\s+){0,2}[\p{L}'-]+,\s*[\p{L}'-]+[.!?]*$/iu;
/**
 * Words that sound like talk with someone else, but could just as well have been a request or a
 * question for the Director: "Who was I on the phone with yesterday?" It may ask, once. A name that
 * is called, or a person saying who they are talking to, leaves nothing to ask about.
 */
export const mayBeForDirector = (raw: string, apps: Apps = []): boolean => {
  const text = raw.trim();
  const words = clean(text);
  if (ADDRESS.test(text) || !isForSomeoneElse(text, apps) || TALKS_TO_OTHERS.test(words))
    return false;
  if (OTHERS_TALK.test(words) || isSomeoneElsesErrand(words)) return false;
  if (words.split(" ").length > MAX_FOLLOW_UP_WORDS) return false;
  return callsSomeone(text, apps)
    ? REQUEST.test(words) &&
        WRITES_TO_SOMEONE.test(text) &&
        !isName(CALLS_NAME.exec(text)?.[1], apps) &&
        !isName(GREETS_NAME.exec(text)?.[1], apps)
    : REQUEST.test(words) || FOLLOW_UP.test(words);
};

/** "Yes, it was" to "Was that for me?". */
export const saysItWasForDirector = (raw: string): boolean =>
  /^(?:(?:yes|yeah|yep|yup|sure|of course) )*(?:it was(?: for you)?|that was(?: for you)?|for you|i (?:was asking|asked|meant|was talking to) you)(?: director)?$/.test(
    clean(raw.trim().replace(ADDRESS, "")),
  );

const AGREES =
  "(?:yes|yeah|yep|yup|yah|sure|ok|okay|absolutely|definitely|certainly|of course|great|perfect|cool|alright|right|correct|please)";
const GO_ON =
  "(?:please|go ahead|go for it|do it|do that|do so|open it|open that|show me|tell me|read it|let's (?:do|hear|see) (?:it|that)|let's go|that works|that's fine|sounds (?:good|great)|i would|i do|i did|that would be (?:great|good|nice)|thank you|thanks)";
const ACCEPTS = new RegExp(`^(?:${AGREES}(?: ${AGREES})*(?: ${GO_ON})*|${GO_ON}(?: ${GO_ON})*)$`);
/** Words that go along with what the Director said. They start nothing. */
export const soundsAgreed = (raw: string): boolean => {
  const text = raw.trim().replace(ADDRESS, "");
  const words = clean(text).replace(/ director$/, "");
  return !/^(?:thank you|thanks)/.test(words) && (isYes(text) || ACCEPTS.test(words));
};

/** On their own these are said about anything, by anyone in the room. */
const VAGUE =
  /^(?:(?:great|perfect|cool|right|correct|please|that's right|that is right|sounds (?:good|great)|let's go|i do|i did|i would|thank you|thanks)(?: |$))+$/;
/** A clear yes to something the Director just offered. It is never a confirmation of a change. */
export const acceptsOffer = (raw: string): boolean =>
  soundsAgreed(raw) &&
  !raw.includes("?") &&
  !VAGUE.test(clean(raw.trim().replace(ADDRESS, "")).replace(/ director$/, ""));

const START_AGREES = new RegExp(`^(?:(?:${AGREES})\\b[\\s,.!;:…–—-]*)+`, "i");
/** Words said without the Director's name, as an order to run once the person agrees to it. */
export const asOrder = (raw: string): string | null => {
  const text = raw.trim().replace(ADDRESS, "").replace(START_AGREES, "").trim();
  return clean(text) === "" || soundsAgreed(text) ? null : `Director, ${text}`;
};

const ASKED_FOR =
  /^(?:(?:please|just|(?:can|could|would|will) you|i(?:'d| would) like you to|i (?:need|want) you to|go ahead and)\s+)+/i;
/** Whose words they are changes when the Director says them, and not every sentence can be turned. */
const PERSONAL = /\b(?:i|i'\w+|you|you'\w+|your|yours|yourself|myself|mine)\b/i;
const MAX_SAID_BACK_WORDS = 40;
/**
 * Asks whether to act on an order that was not clearly given to the Director. It says the order
 * back, so that a yes is to those words and not to whatever the microphone made of them. Null when
 * there is too much to say back. It is all one question: an owner who answers with the same words
 * is not taken for its echo.
 */
export const sayBack = (order: string): string | null => {
  const text = order
    .replace(ADDRESS, "")
    .replace(/[’]/g, "'")
    .replace(/["“”]/g, "")
    .replace(/[\s.,!?;:…–—-]+$/u, "")
    .replace(/[.!?;:…]+(?=\s)/gu, ",")
    .trim();
  if (text.split(/\s+/).length > MAX_SAID_BACK_WORDS) return null;
  const step = text.replace(ASKED_FOR, "");
  if (step !== text && step !== "" && !PERSONAL.test(step))
    return `Do you want me to ${step.replace(/\bmy\b/gi, "your").replace(/\bme\b/gi, "you")}?`;
  return `Do you want me to ${isFollowUpQuestion(text) ? "look into" : "act on"} "${text}"?`;
};

const OFFER =
  /^(?:(?:so|okay|ok|and|or|now|well),? )*(?:(?:do|did|would) you (?:want|like) me to|want me to|shall i|should i) (.+)\?$/i;
/** The order in the Director's own last question: "Want me to check the site?" */
export const offerIn = (
  speech: string,
): { readonly ask: string; readonly order: string } | null => {
  const ask =
    speech
      .trim()
      .split(/(?<=[.!?])\s+/)
      .at(-1) ?? "";
  const step = OFFER.exec(ask)?.[1];
  // "Should I pause it or leave it?" cannot be answered with a yes.
  if (!step || /\bor\b/i.test(step)) return null;
  const order = step.replace(/\byour\b/gi, "my").replace(/\byou\b/gi, "me");
  return { ask, order: `Director, ${order}` };
};

const TAKE_BACK = "(?:cancel|stop|drop|scratch|skip|leave)";
const THAT = "(?:that|it|this)(?: one)?";
const REFUSED =
  `(?:no|nope|nah)(?: (?:no|thanks|thank you|wait|please|never ?mind|${TAKE_BACK} ${THAT}|(?:don't|do not)(?: do)?(?: ${THAT})?|not ${THAT}|i (?:don't|do not) want (?:to do )?${THAT}))*` +
  `|(?:please )?(?:${TAKE_BACK} ${THAT}|(?:don't|do not) do ${THAT}|not ${THAT}|i (?:don't|do not) want (?:to do )?${THAT})(?: please)?`;
const REFUSAL = new RegExp(`^(?:${REFUSED})$`);

/**
 * "No, cancel that" takes back what waits for a yes. Anything said after it ("No, not that. Is
 * anything blocked?") comes back as `rest`, to be heard as if it had been said alone.
 */
export function splitRefusal(raw: string): { readonly rest: string } | null {
  const text = raw.trim().replace(ADDRESS, "").trim();
  if (REFUSAL.test(clean(text))) return { rest: "" };
  const end = /[.!?;]+\s+/.exec(text);
  if (end && REFUSAL.test(clean(text.slice(0, end.index))))
    return { rest: text.slice(end.index + end[0].length).trim() };
  // "No, not that, is anything blocked?" is often written down without a full stop in it.
  if (!/^(?:no|nope|nah)\b/i.test(text)) return null;
  const words = text.split(/\s+/);
  for (let count = Math.min(words.length - 1, 8); count > 0; count--) {
    const rest = words.slice(count).join(" ");
    if (REFUSAL.test(clean(words.slice(0, count).join(" "))) && isFollowUpQuestion(rest))
      return { rest };
  }
  return null;
}

/**
 * Two halves of one sentence, split because the person paused. Null when they have to stay apart:
 * a yes, a no or an approval counts only as it was said, never as something put together here.
 */
export function joinHalves(first: string, second: string): string | null {
  const start = first.trim();
  const rest = second.trim();
  if (!start || !rest || ADDRESS.test(rest)) return null;
  const decides = (text: string) =>
    isDirectedConfirmation(text) ||
    isYes(text.replace(ADDRESS, "")) ||
    isNo(text.replace(ADDRESS, "")) ||
    splitRefusal(text) !== null;
  const joined = `${start.replace(/[\s.,;:…–—-]+$/u, "")} ${rest}`;
  if (decides(rest)) return null;
  // "Don't" and "cancel" need the rest: heard alone, "approve that" would mean the opposite.
  const open = /^(?:(?:no|please) )*(?:cancel|don't|do not)$/.test(
    clean(start.replace(ADDRESS, "")),
  );
  if (!open && (decides(start) || decides(joined))) return null;
  // Someone else's half must not hide a question that stands on its own.
  if (!ADDRESS.test(joined) && isFollowUpQuestion(rest) && !isFollowUpQuestion(joined)) return null;
  return joined;
}

/** Written down with a full stop, so whoever said it had finished. */
export const endsSentence = (raw: string) => /[.!?]["')]*$/.test(raw.trim());

/** Words a finished sentence does not end on. */
const DANGLES =
  /\b(?:an?|the|and|or|but|to|of|for|with|about|from|into|than|because|if|is|are|was|were|be|should|would|could|will|can|which|whose|my|our|your|their|some|every|has|have|had|not)[\s.…]*$|(?:[,:;–—-]|…|\.\.\.)\s*$/iu;
/** Verbs and prepositions that carry on a sentence whose subject was already said. */
const CARRIES_ON =
  /^(?:(?:is|are|was|were|has|have|had|will|would|should|could|can|must|may|might|does|did|needs)(?:n't| not)?|won't|can't|cannot|goes|comes|starts|begins|ends|opens|closes|costs|takes|wants|stays|on|at|in|by|for|to|from|with|without|before|after|until|till|of|about|into|during|between|over|under|near|through)\b/;
/** "Is it", "have a look" and "by the way" open a sentence of their own. */
const STARTS_AFRESH =
  /^(?:(?:is|are|was|were|has|have|had|will|would|should|could|can|must|may|might|does|did|won't|can't)(?:n't)? (?:i|you|he|she|it|we|they|there|that|this|these|those|any\w*|some\w*|every\w*)|have an?|to be (?:honest|fair|clear)|by the way|of course|in fact|for example|on second thoughts?|after you)\b/;

/**
 * Whether the person had more to say when these words were sent. Words left unanswered that do not
 * sound like it were finished talk in the room, and nothing said next belongs to them.
 */
export function soundsUnfinished(raw: string): boolean {
  const text = raw.trim();
  if (ADDRESS.test(text) || DANGLES.test(text) || !endsSentence(text)) return true;
  return isFollowUpQuestion(text) && !/\?["')]*$/.test(text);
}

/**
 * Whether `second` finishes the sentence `first` began. A note without its last words is better than
 * one with somebody else's, so unless `first` stops short, `second` has to open like the rest of it.
 */
export function goesOnFrom(first: string, second: string): boolean {
  const rest = second.trim();
  const words = clean(rest);
  if (ADDRESS.test(rest) || ASIDE.test(words) || LAST_NAME.test(rest) || /\?["')]*$/.test(rest))
    return false;
  if (DANGLES.test(first.trim())) return true;
  // "Will, grab the door" is a name.
  return CARRIES_ON.test(words) && !STARTS_AFRESH.test(words) && !/^\p{L}+,/u.test(rest);
}

/** "Why is that?" and "Is it done?" mean nothing without the reply before them. */
export const leansOnReply = (raw: string): boolean => {
  const words = clean(raw);
  const about = contentWords(words).length;
  return (
    about === 0 ||
    (about === 1 && /\b(?:that|it|this|those|these|they|them|one|ones)\b/.test(words))
  );
};

/** Spoken to the Director by name, rather than near it. */
export const isAddressed = (raw: string) => ADDRESS.test(raw.trim());
/** Words that turn what is said next into typed text. */
export const soundsLikeDictation = (raw: string) =>
  LITERAL.test(clean(raw.trim().replace(ADDRESS, "")));
/** Words an open microphone takes as a request without the Director's name. */
export const soundsLikeRequest = (raw: string) => REQUEST.test(clean(raw));

/** Orders that act on something, whether or not a form above spells them out. */
const ORDERS =
  "approve archive block cancel close confirm decline delete deny deploy discard finish merge " +
  "publish reject release remove restart resume retry revert send skip stop unblock undo wait yes no";
/**
 * Every word the listener acts on, read from its own forms so that the two cannot drift apart. A
 * name that looks like one of these must never be written over what somebody said.
 */
export const COMMAND_WORDS: ReadonlySet<string> = new Set([
  ...ORDERS.split(" "),
  ...[...DECIDING_FORMS.map((form) => form.source), REQUEST.source, SHORT.source, AGREES, GO_ON]
    .concat(TAKE_BACK)
    .flatMap((source) => source.replace(/\\[a-z]/g, " ").match(/[a-z]{2,}/g) ?? []),
]);

export type DictationMode = "next" | "continuous" | null;

export function classifyDirectorTurn(
  raw: string,
  context: {
    dictation: DictationMode;
    offeredOpen: boolean;
    triaging: boolean;
    /** A question about saved notes, a knowledge page, a thread or the calendar. */
    recallAsk?: boolean;
    /** On a natural call only a name makes it talk to someone else, not the way it is put. */
    natural?: boolean;
    apps?: Apps;
    /** What the owner is called, so that asking what needs them by name is asking for themselves. */
    owner?: string | null;
  },
) {
  const { dictation, offeredOpen, triaging } = context;
  const source = raw.trim();
  const addressed = ADDRESS.test(source);
  const text = source.replace(ADDRESS, "").trim();
  const words = clean(text);
  if (/^(?:stop|end|cancel) (?:typing|dictation|dictating)$/.test(words))
    return { kind: "literal", mode: null } as const;
  if (dictation) return { kind: "literal", mode: dictation === "next" ? null : dictation } as const;
  if (isDirectedConfirmation(source)) return { kind: "confirmation", text: source } as const;
  if (LITERAL.test(words)) {
    const mode = /^(?:start (?:typing|dictation|dictating)|take dictation|dictation mode)$/.test(
      words,
    )
      ? "continuous"
      : /^(?:please )?(?:(?:can|could|would) you )?(?:type|dictate|write down|literal dictation|insert|write|repeat after me)(?: exactly| literally)?(?: this| the following| the words)?(?: exactly| literally| verbatim)?$/.test(
            words,
          )
        ? "next"
        : null;
    return { kind: "literal", mode } as const;
  }
  if (
    !words ||
    (!addressed &&
      (ASIDE.test(words) ||
        (context.natural
          ? isForSomeoneElse(text, context.apps ?? [])
          : (OTHER_PERSON.test(text) && words !== "no cancel") ||
            /,\s*(?!please\b|thanks\b|cancel\b)[\p{L}'-]+[.!?]*$/iu.test(text) ||
            /^(?:hey|hi|hello) \S+/.test(words)) ||
        /^(?:why|pardon|wait why)$/.test(words)))
  )
    return { kind: "ignore" } as const;

  // Never let an ambiguous or stale assent fall through to an autonomous model action.
  if (
    isYes(text) ||
    /^(?:yes|yeah|yep|yup|sure|confirm|confirmed|do it|go ahead(?! and )|go for it|please do|affirmative|okay$|ok$)\b/.test(
      words,
    )
  ) {
    if (
      offeredOpen &&
      (context.natural ? acceptsOffer(source) : !addressed && /^(?:yes|go ahead)$/.test(words))
    )
      return { kind: "request", text } as const;
    return { kind: "ignore" } as const;
  }
  const workQuestion =
    /^(?:what|why|where|when|who|how|which|any|anything|is|are|did|do|does|could|can|will|would|has|have|wait|let's|our|i think|spin up|next|previous|finish|board|status|briefing|summary|overview|recap)\b/.test(
      words,
    ) && WORK.test(words);
  const navigation =
    (triaging || /^(?:what|walk|go|triage|start|finish|end|exit|done|show|stop)\b/.test(words)) &&
    parseTriageCommand(askedAsMe(text, context.owner), triaging) !== null;
  if (
    addressed ||
    SHORT.test(words) ||
    REQUEST.test(words) ||
    workQuestion ||
    navigation ||
    context.recallAsk
  )
    return { kind: "request", text } as const;
  return { kind: "ignore" } as const;
}
