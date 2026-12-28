import { clean } from "./voiceDirectorChanges.ts";
import { contentWords, parseWhen, type DayRange } from "./voiceMemoryText.ts";
import { laterStep } from "./voiceWholeSentence.ts";

export type NoteKind = "decision" | "open_item" | "preference";

/** Which saved notes a request is about. */
export interface NoteScope {
  readonly range: DayRange | null;
  readonly call: "this" | "last" | null;
  readonly topic: string;
}

export type RecallIntent =
  | { readonly kind: "forget_last" }
  | { readonly kind: "forget"; readonly scope: NoteScope }
  | { readonly kind: "remember"; readonly text: string }
  | { readonly kind: "recall"; readonly scope: NoteScope; readonly only: NoteKind | null }
  | { readonly kind: "knowledge"; readonly topic: string }
  | { readonly kind: "thread"; readonly topic: string }
  | { readonly kind: "calendar" };

export const LEAD =
  /^(?:(?:ok|okay|so|and|hey|please|director|now|well|actually|um|uh)\s+)*(?:(?:can|could|would|will) you (?:please )?)?/;
export const TAIL = /\s+(?:please|for me|again|thanks|thank you)$/;

const FORGET_LAST =
  /^(?:forget|don't (?:remember|save|keep)|do not (?:remember|save|keep)|(?:delete|remove|erase) (?=(?:that|this|the) (?:last )?(?:memory|note)$))\s*(?:that|this|(?:that|this|the) (?:last )?(?:one|thing|memory|note)|what (?:you|i) just said|i said that)$/;
const FORGET =
  /^(?:forget|(?:delete|remove|erase|clear) (?=(?:the |that |this |all |my |your |every )*(?:memory|memories|notes?)\b))\s*(.+)$/;
const EVERYTHING =
  /^(?:about )?(?:everything|anything|all(?: of)?(?: (?:it|this|that))?|(?:all |every )?(?:of )?(?:the |my |your |our )*(?:memories|notes))\b/;
const NOTE_NOUN =
  /^(?:(?:the |that |this |my |your |our |any |all )*(?:memory|memories|notes?|decisions?|preferences?|part|thing|bit) )?(?:(?:that |what )?(?:i|we|you) (?:said|decided|told you|mentioned|noted|saved|wanted) )?(?:about |on |regarding |for |where |that )?/;
const REMEMBER =
  /^(?:remember|(?:make|take) (?:a )?note|note|keep in mind|don't forget)(?: this)?(?: that|(?= to )|(?= i ))\s*(.+)$/i;

const SAID =
  "(?:decide|decided|say|said|tell you|told you|agree|agreed|settle|settled|want|wanted|plan|planned|talk|talked|discuss|discussed|mention|mentioned|leave|left|ask|asked|choose|chose|pick|picked|land|landed)";
const RECALL = new RegExp(
  `^(?:(?:remind me|tell me|do you (?:remember|recall|know)|remember|recall) )?(?:what|which one|anything|if|whether) (?:else )?(?:did |was it |had |have )?(?:i|we) (?:just |finally |end up |already )?${SAID}\\b(?: (?:to do|you to do|open|over|on|with|for))?\\s*(.*)$`,
);
/** Asks about earlier talk anywhere in the words, however the question is put. */
const RECALL_CUE = new RegExp(
  `\\b(?:remember|recall|remind|last (?:time|call)|(?:did|have|had) (?:i|we) (?:ever |already )?${SAID}|(?:i|we) (?:just |already |finally )?(?:decided|said|told you|agreed|settled|talked|discussed|mentioned|chose|picked)|my preferences?)\\b`,
);
export const hasRecallCue = (text: string): boolean => RECALL_CUE.test(clean(text));
const RECALL_ANY = new RegExp(`^(?:did|have) (?:i|we) (?:ever |already )?${SAID}\\b\\s*(.*)$`);
const RECALL_PASSIVE =
  /^what (?:was|were|did) (?:decided|agreed|settled|left open|left over|still open)\b\s*(.*)$/;
const REMEMBER_ABOUT =
  /^(?:what (?:do|can|did) you (?:remember|recall|have saved|have noted|have in memory)|do you (?:remember|recall)|what's in your memory|what is in your memory)\b\s*(.*)$/;
const PREFERENCES =
  /^(?:what are|what's|what were|tell me|list|do you know)(?: about)? my (?:standing |saved )?preferences?\b\s*(.*)$/;

const KB = "(?:knowledge ?base|kb|wiki|notes|docs|documentation|playbooks?|handbook|runbooks?)";
/** Whose it is, by any name: "Example Studio's", "the Smiths'". */
const OWNER = "(?:[a-z0-9]+(?:'[a-z0-9]+)? ){0,2}[a-z0-9]+(?:'[a-z0-9]+)?(?:'s|s')";
const KB_SAYS = new RegExp(
  `^(?:what|where) (?:does|do|did|is in|is|in) (?:(?:the|our|my|${OWNER}) ){0,2}${KB} (?:say|says|have|has|tell us|mention|recommend)?\\s*(?:to do )?(?:about|on|for|regarding)?\\s*(.+)$`,
);
const KB_LOOK = new RegExp(
  `^(?:look(?: it)? up|look in|search|check|read|find|look through)\\s+(?:(?:in )?(?:the |our |my )*${KB}\\s*(?:for|about|on|page (?:on|about|for))?\\s*(.+)|(.+?)\\s+(?:in|on|from) (?:the |our |my )*${KB})$`,
);
const LOOK_UP = /^look up\s+(.+)$/;
const POLICY = new RegExp(
  `^(?:what's|what is|what are|remind me what|tell me|do we have an?)\\s*(?:is |are )?(?:(?:our|the|${OWNER})\\s+)?(?:(policy|policies|process|procedure|rules?|playbook)\\s+(?:is |are )?(?:on|for|about|around|with|when)\\s+(.+)|(?<=our )(.+?)\\s+(policy|process|procedure|playbook)(?: is)?)$`,
);

const THREAD = "(?:threads?|sessions?|chats?|conversations?)";
const THREAD_SAYS = new RegExp(
  `^(?:what|where) (?:did|does|is|was|has|happened|came back|came out)(?:\\s+(?:in|on|with|from|of))?\\s+(?:the |that |my |our )?(.+?) ${THREAD}\\b\\s*(?:say|saying|said|report|reported|reporting|find|found|finish with|end up with|end|come back with|at|up to|doing|last say|say last)?$`,
);
const THREAD_LATEST = new RegExp(
  `^(?:(?:what's|what is|tell me|give me|read(?: me| out)?|check|show me)\\s+)(?:the )?(?:latest|last (?:message|word|reply|update|thing)|newest|update|news)?\\s*(?:in|on|from|of|with)?\\s*(?:the |that |my |our )?(.+?) ${THREAD}(?: (?:saying|say|doing|up to|say now))?$`,
);
const THREAD_ABOUT = new RegExp(
  `^what (?:did|does|is) (?:the |that |my )?${THREAD} (?:about|on|for|called|named) (.+?)(?: (?:say|saying|said|report|find))?$`,
);

const CALENDAR =
  /\b(?:my|the|our|his|her) (?:calendar|schedule|agenda for (?:today|tomorrow))\b|\b(?:on|in|to|check) (?:my |the )?calendar\b|^(?:am i|are we) (?:free|busy|booked|available)\b|\b(?:do i have|have i got|when(?:'s| is) my(?: next)?|what(?:'s| is) my next|any)\b.{0,30}\b(?:meetings?|appointments?|calls? (?:today|tomorrow|this|next|on))\b|\bnext (?:meeting|appointment)\b/;
/** Work or a screen that only sounds like a diary: "the calendar job", "open the calendar". */
export const NOT_CALENDAR =
  /\b(?:(?:scheduled?|calendar) (?:tasks?|jobs?|posts?|runs?|items?|projects?|threads?|pages?|features?|fix|sync|connections?|integrations?)|cron)\b|^(?:open|show|go to|take me to|pull up|bring up)\b|^(?:am i|are we) (?:free|available) to (?!(?:meet|shoot|film|talk)\b)|\bfail(?:s|ed|ing|ure|ures)?\b|\bschedule (?:for|of) (?:the |our |that |this )?(?:[a-z]+ )?(?:releases?|deploy\w*|roll ?out|launch|merges?|redesign|portal|gallery)\b/;

/**
 * A calendar is asked about, or told to change, which gets a refusal of its own. "Email Sam my
 * calendar" is neither.
 */
const ABOUT_CALENDAR =
  /^(?:what|when|who|where|which|how|am|are|is|do|does|did|have|has|any|anything|can|could|will|would|check|look|read|give me|tell me|list|go over|run through|add|block|book|cancel|change|clear|delete|move|put|remove|reschedule|schedule|next|(?:my|the|our) (?:calendar|schedule|agenda|next)\b|(?:on|in) (?:my|the) calendar)\b/;

const scopeOf = (words: string, now: number, timeZone?: string): NoteScope => {
  let rest = words;
  let call: NoteScope["call"] = null;
  const named =
    /\b(?:(?:from|on|in|during) )?(?:the |our |my )?(this|last|previous) (?:phone )?(?:call|conversation|time)\b/.exec(
      rest,
    );
  if (named) {
    call = named[1] === "this" ? "this" : "last";
    rest = rest.replace(named[0], " ");
  }
  const when = parseWhen(rest.replace(/\s+/g, " ").trim(), now, timeZone);
  const topic = when.rest
    // "from today's call" leaves "from call" behind once the day is taken out.
    .replace(/\b(?:(?:from|on|in|during) )?(?:the |our |my )?(?:calls?|conversations?)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:about|on|for|regarding|with|to do about|in|from|as|that)\b\s*/, "")
    .replace(/\s*\b(?:about|from|on|in|with)$/, "")
    .trim();
  return { range: when.range, call, topic: contentWords(topic).length > 0 ? topic : "" };
};

const about = (value: string | undefined): string | null => {
  const topic = (value ?? "").replace(TAIL, "").trim();
  return contentWords(topic).length > 0 ? topic : null;
};

/**
 * Requests about past calls, knowledge pages, threads and the calendar. Everything else, every
 * order included, returns null and takes the path it always took.
 */
export const parseRecallIntent = (
  raw: string,
  now: number,
  timeZone?: string,
): RecallIntent | null => {
  const words = clean(raw).replace(LEAD, "").replace(TAIL, "").trim();
  if (!words) return null;
  // "Forget it" stays what it always was: never mind.
  if (/^forget (?:it|about it)$/.test(words)) return null;
  if (FORGET_LAST.test(words)) return { kind: "forget_last" };
  const forget = FORGET.exec(words);
  if (forget) {
    const target = forget[1]!;
    if (EVERYTHING.test(target)) {
      const scope = scopeOf(target.replace(EVERYTHING, "").trim(), now, timeZone);
      const topic = scope.topic.replace(NOTE_NOUN, "").trim();
      return { kind: "forget", scope: { ...scope, topic } };
    }
    const scope = scopeOf(target.replace(NOTE_NOUN, "").trim(), now, timeZone);
    return scope.topic || scope.range || scope.call ? { kind: "forget", scope } : null;
  }
  // The owner's own words are kept, so read them before punctuation and case are cleaned off.
  const spoken = raw
    .trim()
    .replace(/^(?:(?:hey|ok|okay|so|and|please)[\s,]+)*(?:director\b[\s,:.-]*)?/i, "")
    .replace(/^please\s+/i, "")
    .replace(/^(remember|note|keep in mind)(?: this| that)?\s*[:,]\s*/i, "$1 that ")
    .replace(/^(remember|note|keep in mind) this\s+/i, "$1 that ");
  const remember = REMEMBER.exec(spoken);
  if (remember && contentWords(remember[1]!).length > 0 && !/\?\s*$/.test(spoken))
    return { kind: "remember", text: remember[1]!.trim() };

  // A lookup would answer half of "what did we decide on the album, and email Sam".
  if (laterStep(raw)) return null;
  const preferences = PREFERENCES.exec(words);
  if (preferences)
    return { kind: "recall", scope: scopeOf(preferences[1]!, now, timeZone), only: "preference" };
  const recall =
    RECALL.exec(words) ??
    RECALL_ANY.exec(words) ??
    RECALL_PASSIVE.exec(words) ??
    REMEMBER_ABOUT.exec(words);
  if (recall) {
    const scope = scopeOf(
      recall[1]!.replace(/^(?:me|what i|what we|when i|when we)\b\s*/, ""),
      now,
      timeZone,
    );
    const only = /\b(?:left|leave) (?:open|over)\b|\bstill open\b/.test(words)
      ? "open_item"
      : /\b(?:decide|decided|settled?|agreed?|chose|choose|picked?)\b/.test(words)
        ? "decision"
        : null;
    // "What did I say" on its own asks to repeat the last line, not to search old calls.
    if (scope.topic || scope.range || scope.call || only || REMEMBER_ABOUT.test(words))
      return { kind: "recall", scope, only };
    return null;
  }

  const knowledge = KB_LOOK.exec(words) ?? KB_SAYS.exec(words);
  const page = about(knowledge?.[1] ?? knowledge?.[2]);
  if (page) return { kind: "knowledge", topic: page };
  const thread = THREAD_ABOUT.exec(words) ?? THREAD_SAYS.exec(words) ?? THREAD_LATEST.exec(words);
  const named = about(thread?.[1]?.replace(/^(?:latest|last|newest|update|news)\s+/, ""));
  // "Which threads are running" and "the other thread" name no thread.
  if (named && !/^(?:other|running|open|blocked|new|all|any|which|active|current)$/.test(named))
    return { kind: "thread", topic: named };
  const policy = POLICY.exec(words);
  const rule = about(policy ? `${policy[2] ?? policy[3]} ${policy[1] ?? policy[4]}` : undefined);
  if (rule) return { kind: "knowledge", topic: rule };
  const look = about(LOOK_UP.exec(words)?.[1]);
  if (look) return { kind: "knowledge", topic: look };

  if (CALENDAR.test(words) && !NOT_CALENDAR.test(words) && ABOUT_CALENDAR.test(words))
    return { kind: "calendar" };
  return null;
};
