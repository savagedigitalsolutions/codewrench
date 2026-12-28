import { clean } from "./voiceDirectorChanges.ts";
import {
  contentWords,
  dayKey,
  longDate,
  shiftDay,
  weekday,
  WEEKDAYS,
  type DayRange,
} from "./voiceMemoryText.ts";
import {
  forSpan,
  hasSpan,
  namesSaid,
  nextSpan,
  spokenForm,
  type NamedAsk,
  type NamedFigure,
} from "./voiceNamedFigures.ts";
import { spanSaid, withoutSpan } from "./voiceSpokenTime.ts";
import { LEAD, NOT_CALENDAR, parseRecallIntent, TAIL } from "./voiceRecallIntent.ts";

export type Figure = "bookings" | "inquiries" | "cash" | "conversion";
export type DayPart = "morning" | "afternoon" | "evening";

/** Days still to come, today included, as days where the caller is. */
export interface DaysAhead extends DayRange {
  readonly part: DayPart | null;
}

/** A question about the business that a saved figure or the calendar can answer. */
export type BusinessAsk =
  | {
      readonly kind: "figures";
      readonly only: ReadonlyArray<Figure>;
      /** Asks how far off the target is. */
      readonly target: boolean;
      /** Asks about a time other than this month, which the figures do not cover. */
      readonly otherTime: boolean;
      /** Asks who, where from or which kind; only totals are known. */
      readonly split: boolean;
    }
  | NamedAsk
  | { readonly kind: "proposals"; readonly expiryOnly: boolean }
  | {
      readonly kind: "calendar";
      readonly days: DaysAhead | null;
      /** Words an entry's title must hold: "when is the Miller wedding". */
      readonly title: ReadonlyArray<string>;
      /** Wants the one next entry, not a list. */
      readonly next: boolean;
      readonly past: boolean;
      readonly free: boolean;
    }
  | { readonly kind: "calendar_change" }
  /** Plainly about the business, but not something the saved facts can answer. */
  | { readonly kind: "limits" }
  | { readonly kind: "private" };

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
const MONTH = `(?:${MONTHS.join("|")})`;
const DAY = `(?:${WEEKDAYS.join("|")})`;

/** Work on the board that only sounds like the business: "the booking page", "the cash report". */
const WORK = new RegExp(
  `\\b(?:${[
    "(?:web|home|landing)?pages?|(?:web)?sites?|forms?|widgets?|buttons?|dashboards?|features?|templates?",
    "portal|galler(?:y|ies)|redesign\\w*|seo|api|code|server|scripts?|branch(?:es)?|pull requests?|prs?",
    "bugs?|fix(?:e[sd]|ing)?|issues?|errors?|tests?|fail\\w*|blocked|stuck|migrat\\w*|sync|imports?|exports?",
    "threads?|agents?|scouts?|scor(?:e[sd]?|ing)|jobs?|tasks?|items?|lanes?|board|queue|initiatives?|workflows?",
    "autorespond\\w*|auto repl(?:y|ies)|automat\\w*|emails?|campaigns?|ads?|reports?|budgets?|spend|spent",
    "deploy\\w*|releas(?:e[sd]?|ing)|roll ?outs?|roll(?:ed|ing) out|merg(?:e[sd]?|ing)|ship(?:s|ped|ping)?",
    "launch(?:e[sd]|ing)?|build|building|built|draft(?:s|ed)?|work(?:ing)? on|deadlines?|approv\\w*",
    "paused?|pausing|resum(?:e[sd]?|ing)|running|idle|(?:to|we|i|you) finish(?:ed)?",
    // "Are we free to deploy Friday" asks for a go-ahead, not for the calendar.
    "(?:free|available) to (?!(?:meet|shoot|film|talk)\\b)[a-z]+",
  ].join("|")})\\b`,
);
const QUESTION =
  /^(?:what|how|when|where|who|which|is|are|am|do|does|did|have|has|any|anything|tell me|give me|read me|remind me|(?:run|walk|talk) me through|see if|(?:i )?(?:want|need) to know)\b/;

/** Wants an opinion or a plan, which a figure alone would not answer. */
const ADVICE =
  /\b(?:should|ideas?|strategy|suggest|recommend|how (?:can|could|do|would) (?:i|we) (?:get|grow|increase|improve|raise|boost|win|find|bring|close))\b/;

const PRIVATE =
  /\b(?:payroll|(?:crew|staff|team|employee|contractor|editor|photographer|videographer)(?:'s)? (?:pay|wages?|salary|salaries|rates?)|salary|salaries|(?:pay|paid|paying|owe|owed) (?:the |our |my )?(?:crew|staff|team|editors?|photographers?|videographers?)|cash flow|(?:bank|checking|savings|credit card|account) balances?|(?:in|at) the bank|bank accounts?|household|mortgage|personal (?:budget|finances?|money|spending)|my (?:debts?|loans?|taxes)|passwords?|passcodes?|log ?ins?|credentials)\b|\b(?:[a-z]+'s|his|her|their) (?:(?:phone|cell|mobile)(?: number)?|number|email(?: address)?|home address)\b/;

const PEOPLE = "(?:people|couples?|clients?|customers?|brides?|leads|families)";
const LEADS = "(?:leads|inquiries|enquiries|people|couples|clients)";
/** "What percent of leads are booking" names leads and booking but asks for neither count. */
const RATE = new RegExp(
  `\\b(?:percent|percentage|share|fraction|how many) of (?:our |the |those |these |all )*${LEADS}\\b.*\\b(?:book\\w*|convert\\w*|sign(?:ed|ing)?|close[sd]?)\\b`,
);
const NOUNS: ReadonlyArray<readonly [Figure, RegExp]> = [
  [
    "bookings",
    /\bbookings\b|\bbooking (?:number|count|total|targets?|goals?)\b|\b(?:last|latest|newest|new) booking\b|\b(?:we|clients|couples|people|weddings|events)(?: (?:have|has|had|already|been|got|just|we|did|do))* book(?:ed)?\b/,
  ],
  [
    "inquiries",
    new RegExp(
      `\\b(?:inquir|enquir)(?:y|ies|ed)\\b|\\b(?<!who )leads\\b(?! to\\b)|\\bnew lead\\b|\\b${PEOPLE}(?: (?:have|has|had))? (?:reached out|contacted us|written in|wrote in)\\b`,
    ),
  ],
  [
    "cash",
    /\b(?:cash|revenue|collected|income|earned)\b|\bsales\b(?! (?:team|department|desk|calls?|meetings?|owner)\b)|\bmoney\b.*\b(?:came|come|coming|brought|bring|made|make|collect|month)\b|\b(?:make|made|taken?|took|brought|bring) in\b|\bhow much (?:(?:has|have) )?(?:came|come|comes|coming) in\b|\bhow much (?:have|did|do) we (?:made|make)\b|\bwhat (?:have|did|do) we (?:made|make)\b.*\bmonth$|\b(?:what|how much) (?:have|did|do) we collect(?: (?:so far|this month|for the month|in total))*$/,
  ],
  [
    "conversion",
    new RegExp(
      `\\bconversions?\\b|\\b(?:close|closing|booking) rate\\b|\\b${LEADS}\\b.*\\bconvert(?:ed|ing)?\\b`,
    ),
  ],
];
/** Asks for a number, which it takes when a figure is called what work on the board is called. */
const COUNTS =
  /\b(?:how (?:many|much)|number|count|totals?|figures?|percent|percentage|targets?|goals?)\b/;
const SHARE = /\b(?:percent|percentage|share|fraction) of\b/;
const THIS_MONTH = "(?:(?:so far )?(?:this|for the|for this) month(?: so far)?)";
/** All of the month at once. A goal can be anybody's, so it has to be the month's or the business's. */
const OVERVIEW = new RegExp(
  [
    "\\bhow (?:is|are) (?:the |our )?(?:business|company|studio)\\b",
    "\\bhow (?:is|are) (?:the |our |this )?month (?:going|doing|looking|so far|to date)\\b",
    `\\bhow (?:is|are|did|have) (?:we|things) (?:do|done|doing|going|looking) (?:${THIS_MONTH}$|(?:this month |for the month )?against (?:the |our )?(?:targets?|plan)\\b)`,
    `\\b(?:where (?:are we|we are)(?: at)?|what (?:are we|we are) at|where (?:do )?we stand) ${THIS_MONTH}$`,
    `\\bwhere (?:do )?we stand (?:against|on|to|with) (?:the |our |my )?(?:monthly |month's |sales )?(?:goals?|targets?)(?: ${THIS_MONTH})?$`,
    "^(?:run|walk|talk) me through (?:the|this|our) month(?: so far)?$",
    `\\b(?:what is|what are|what) (?:our|the) totals?(?: ${THIS_MONTH}| so far)$`,
    `\\b(?:the|our|my|this month's) (?:business |sales |month's )?(?:numbers|figures)(?: (?:look|looking|like|now|right now|today|${THIS_MONTH}|against (?:the |our )?targets?))*$`,
    "\\bbusiness (?:numbers|figures|doing|going)\\b",
    "^(?:(?:what|how) is )?(?:the |our |this )?month (?:so far|to date)$",
    "\\b(?:hit|hitting|meet|reach|make|making|beat) (?:our|my|(?:the |our |my )?(?:monthly|month's|sales|business)) (?:monthly |sales |business )?targets?\\b",
    "\\b(?:hit|hitting|meet|reach|make|making|beat|to|on|behind|ahead of) (?:the |our |my )?(?:monthly|month's|sales|business) goals?\\b",
    `\\b(?:our|the) (?:goals?|targets?) ${THIS_MONTH}$`,
    "\\b(?:on|against|to|off|behind|ahead of) (?:our |my )?(?:(?:monthly |sales |business )?targets?|pace(?! (?:to|on|with)\\b))\\b",
    "\\bwhat (?:is|are) (?:our|my|the monthly|our monthly|the sales) targets?\\b",
    `\\bon track ${THIS_MONTH}$`,
    `^are we (?:ahead or behind|behind or ahead)\\b(?: ${THIS_MONTH})?$|^are we (?:ahead|behind) ${THIS_MONTH}$`,
  ].join("|"),
);
const TARGET = /\b(?:targets?|goals?|pace|on track|behind|ahead|short|left to go|enough)\b/;
/** The same words as a short question about the figures just heard, and about nothing else. */
const TARGET_NEXT =
  /\b(?:targets?|goals?|pace|on track|behind|ahead|short|left to go|enough)(?: (?:on|for|of|with) (?:that|it|this|those|(?:the|this) month))?$|^how far (?:off|behind|ahead|short)\b/;
/** A weekday or a month by name. "May" is one only where it can't be "may we". */
const ONE_DAY_OR_MONTH = new RegExp(
  `\\b(${DAY}|${MONTH.replace("may|", "")}|may(?='s\\b| (?:\\w+ )?(?:targets?|goals?)\\b))(?:'s)?\\b`,
);
const PROPOSALS = /\b(?:proposals?|estimates?|quotes?)\b/;
const MANY_PROPOSALS = /\b(?<!time )(?:proposals|estimates|quotes)\b/;
const PROPOSAL_CUE =
  /\b(?:open|outstanding|pending|expir\w*|unsigned|out|waiting on|status|(?:how many|any|what|which) (?:client |open |of our |of the )?(?:proposals|estimates|quotes) (?:are|do we have|have we got|we have))\b/;
const NEXT_EXPIRY =
  /\b(?:next|first|soonest|a|any) (?:client )?(?:proposal|estimate|quote)\b.*\bexpir/;
/** What became of one of them, or its price: real questions the saved count cannot answer. */
const ONE_PROPOSAL =
  /\bhow much (?:is|was) (?:the |our )?(?:[a-z']+ ){0,3}(?:proposal|estimate|quote)(?: for)?$|\b(?:proposal|estimate|quote)\b.*\b(?:expir\w*|sign(?:ed)?|accept(?:ed)?|viewed|worth)\b|\b(?:sign(?:ed)?|accept(?:ed)?|viewed)\b.*\b(?:proposal|estimate|quote)\b/;
const EVENT =
  "(?:weddings?|(?:photo |video )?shoots?|photo sessions?|bookings?|meetings?|appointments?|consult(?:s|ations?)?|events?|calls?|engagements?|reception|ceremony|rehearsal)";
const DAY_WORD = `(?:today|tonight|tomorrow|this|next|on|in|for|the|${DAY})`;
/**
 * A day alone is not enough: "what's planned for next week" and "what do we have today" are as
 * likely about the board. It takes an event, a diary's own words, or the owner asking about "I".
 */
const CALENDAR_CUE = new RegExp(
  [
    `\\b${EVENT}\\b`,
    "\\bgetting married\\b",
    "\\bon the books\\b",
    "\\bon my plate\\b",
    "\\bwhat am i (?:doing|shooting|up to)\\b",
    `\\bwhat (?:do i have|have i got) (?:on |booked |going on |coming up )?${DAY_WORD}\\b`,
    `\\bdo i have (?:anything|something) (?:on |booked |going on |coming up )?${DAY_WORD}\\b`,
    "\\b(?:what|anything|something) (?:is |are )?booked\\b",
    `\\bwhat (?:does|is) (?:my |our )?(?:today|tonight|tomorrow|(?:this |next )?(?:${DAY}|week|weekend)) look(?:ing)? like\\b`,
    "\\b(?:my|our) (?:day|week|weekend|morning|afternoon|evening)\\b.*\\blook(?:s|ing)?\\b",
    "\\bhow (?:does|is) (?:my|our) (?:day|week|weekend|morning|afternoon|evening)\\b",
    "\\b(?:am i|are we) (?:free|busy|booked|available|shooting)\\b",
  ].join("|"),
);
/** Needs no day: "what weddings are coming up", "our next shoot". */
const COMING = new RegExp(
  `\\b(?:next|upcoming) ${EVENT}\\b|\\b${EVENT} (?:(?:is|are|do (?:we|i) have) )?(?:coming up|scheduled|booked)\\b`,
);
/** How something went, which the calendar does not say. */
const WENT = /\b(?:did|went|was|were)\b/;
/** Money and client counts the saved figures do not hold. */
const MONEY =
  /\b(?:profits?|margins?|expenses|overhead|refunds?|cancellations?|unpaid|receivables?|owes? us|owed to us|average (?:booking|sale|order|package)|(?:how many|new|active|total) (?:clients|couples|customers))\b/;
/** Another period's takings, or what one client paid: "how much did the Smiths pay". */
const PAID =
  /\b(?:what|how much) (?:have|did|do) we collect (?:last|yesterday|today|since|in|from (?:the )?(?:clients?|couples?|customers?))\b|^(?:how much )?(?:did|do|does|has|have) (?:the )?(?!(?:we|you|it|i|that|this)\b)[a-z']+(?: (?!to\b)[a-z']+)? (?:pay|paid|owe)(?: (?:us|yet|so far|in full|for .*))?$/;
const COMPARES =
  /\b(?:go|goes|going|gone|went|trending) (?:up|down)\b|\b(?:more|less|fewer|better|worse|higher|lower|up|down) (?:than|from|on|over|since)\b|\baverage\b/;
const ASKS_OF_EVENTS =
  /^(?:how many|when|where|who|which|do (?:we|i)|did (?:we|i)|have (?:we|i)|are there|is there|any)\b.*\b(?:weddings?|(?:photo |video )?shoots?|appointments?|meetings?|consult(?:s|ations?)?)\b(?! (?:album|video|photo|film|guide|package|blog|post|invite|client)s?\b)/;
/** Only a day, so it can stand for the question before it: "Friday?", "and next week?" */
const BARE_DAY = new RegExp(
  `^(?:(?:on|for|in|this|next|the|today|tonight|tomorrow|weekend|week|month|morning|afternoon|evening|night|\\d{1,2}(?:st|nd|rd|th)?|${DAY}|${MONTH})(?: |$))+$`,
);
const BARE_PERIOD =
  /^(?:(?:in|for|the|so far) )*(?:yesterday|(?:last|this|next|previous) (?:\w+)|year to date)$/;
/** Leans on the answer just heard: "is that net?", "which ones?", "what time?" */
const LEANS =
  /^(?:(?:is|are|was|were|does|do) (?:that|this|it|those|these|they)(?: (?:all|just|only|really|still))? (?:net|gross|before|after|including|includes?|with|without|up|down|good|bad|normal|more|less|better|worse|higher|lower|new|signed|confirmed|paid|from|for)\b.*|which(?: ones?| (?:clients?|couples?|days?))?|what (?:time|times|day|kind|ones?)|what time (?:is|are|does) (?:that|the first|the next|the last|each)\b.*|(?:who|where|when|how much)(?: (?:is|are) (?:that|it|those|they))?(?: (?:for|from|with|worth))?|since when|from (?:who|whom|where))$/;
const WHEN_IS = new RegExp(`^when (?:is|are) (?:the |our |my )?(.*\\b${EVENT})$`);
/** Words that say an entry is wanted without saying which. */
const ANY_ENTRY = new Set(
  contentWords(
    "next upcoming event events booking bookings meeting meetings appointment appointments call calls engagement scheduled planned calendar schedule",
  ),
);
const CHANGE =
  /^(?:(?:can|could|will|would) you )?(?:put|add|move|cancel|delete|remove|take|reschedule|schedule|book|block|create|set|clear|change|save)\b.*\b(?:on|in|into|to|from|off) (?:my |the |our )?(?:company )?calendar\b/;

/** A day still to come, read from cleaned words. Null when the words name none. */
export const parseAhead = (words: string, now: number, timeZone?: string): DaysAhead | null => {
  const today = dayKey(now, timeZone);
  const monday = shiftDay(today, -((weekday(today) + 6) % 7));
  const partOf = (text: string | undefined): DayPart | null =>
    text === undefined
      ? null
      : text === "night"
        ? "evening"
        : (["morning", "afternoon", "evening"] as const).find((part) => part === text)!;
  const one = (day: string, name: string, part: DayPart | null, said?: string): DaysAhead => ({
    from: day,
    to: day,
    label:
      said ??
      (!part ? name : name.includes(",") ? name.replace(",", ` ${part},`) : `${name} ${part}`),
    part,
  });
  const dated = (day: string) => `on ${longDate(day, day.slice(0, 4) !== today.slice(0, 4))}`;

  const near =
    /\b(tonight|this (morning|afternoon|evening)|(today|tomorrow)(?:'s)?(?: (morning|afternoon|evening|night))?)\b/.exec(
      words,
    );
  if (near) {
    if (near[1] === "tonight") return one(today, "tonight", "evening", "tonight");
    if (near[2]) return one(today, "this", partOf(near[2]));
    const day = near[3] === "tomorrow" ? shiftDay(today, 1) : today;
    return one(day, near[3]!, partOf(near[4]));
  }
  const weekend = /\b(?:(this|the|next) )?weekend\b/.exec(words);
  if (weekend) {
    const saturday = shiftDay(monday, weekend[1] === "next" ? 12 : 5);
    const from = saturday < today ? today : saturday;
    return {
      from,
      to: shiftDay(saturday, 1),
      label: weekend[1] === "next" ? "next weekend" : "this weekend",
      part: null,
    };
  }
  if (/\bnext week\b/.test(words) && !new RegExp(`\\b${DAY}\\b`).test(words))
    return { from: shiftDay(monday, 7), to: shiftDay(monday, 13), label: "next week", part: null };
  const named = new RegExp(
    `\\b(?:(next|this) )?(${DAY})(?:'s)?(?: (morning|afternoon|evening|night))?(?: (next week))?\\b`,
  ).exec(words);
  if (named && !/\blast\b/.test(words)) {
    const wanted = WEEKDAYS.indexOf(named[2]!);
    const day =
      named[1] === "next" || named[4]
        ? shiftDay(monday, 7 + ((wanted + 6) % 7))
        : shiftDay(today, (wanted - weekday(today) + 7) % 7);
    return one(day, day === today ? "today" : dated(day), partOf(named[3]));
  }
  if (/\bmy day\b/.test(words)) return one(today, "today", null);
  if (/\b(?:this|the|my|our) week\b/.test(words))
    return { from: today, to: shiftDay(monday, 6), label: "this week", part: null };

  const dayFrom = (year: number, month: number, day: number): string | null => {
    const key = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const last = Number(monthEnd(`${key.slice(0, 7)}-01`).slice(8));
    return day >= 1 && day <= last ? key : null;
  };
  const year = Number(today.slice(0, 4));
  const thisMonth = Number(today.slice(5, 7));
  const date = new RegExp(`\\b(${MONTH}) (\\d{1,2})(?:st|nd|rd|th)?\\b`).exec(words);
  if (date) {
    const month = MONTHS.indexOf(date[1]!) + 1;
    const day = dayFrom(month < thisMonth ? year + 1 : year, month, Number(date[2]));
    return day && day >= today ? one(day, day === today ? "today" : dated(day), null) : null;
  }
  const ordinal = /\bthe (\d{1,2})(?:st|nd|rd|th)\b/.exec(words);
  if (ordinal) {
    const inMonth = dayFrom(year, thisMonth, Number(ordinal[1]));
    const day =
      inMonth && inMonth >= today
        ? inMonth
        : dayFrom(
            thisMonth === 12 ? year + 1 : year,
            thisMonth === 12 ? 1 : thisMonth + 1,
            Number(ordinal[1]),
          );
    return day ? one(day, day === today ? "today" : dated(day), null) : null;
  }
  if (/\b(?:this|the) month\b/.test(words))
    return { from: today, to: monthEnd(today), label: "this month", part: null };
  if (/\bnext month\b/.test(words)) {
    const from = shiftDay(monthEnd(today), 1);
    return { from, to: monthEnd(from), label: "next month", part: null };
  }
  const month = new RegExp(`\\b(?:in|for|during) (${MONTH})\\b`).exec(words)?.[1];
  if (month) {
    const wanted = MONTHS.indexOf(month) + 1;
    const first = dayFrom(wanted < thisMonth ? year + 1 : year, wanted, 1)!;
    return {
      from: first < today ? today : first,
      to: monthEnd(first),
      label: `in ${month[0]!.toUpperCase()}${month.slice(1)}`,
      part: null,
    };
  }
  return null;
};

const monthEnd = (key: string): string => {
  // The 28th plus four days is always in the next month.
  const next = shiftDay(`${key.slice(0, 7)}-28`, 4);
  return shiftDay(`${next.slice(0, 7)}-01`, -1);
};

/** Words that only ask. With the name and the time gone, a question about a total has no others. */
const ASKING = new Set(
  (
    "how many much what is are am was were be been do does did done have has had having got gotten get gets " +
    "getting come comes came coming make made new any anything we i you us our ours my me they them the a an " +
    "of so far now total totals overall all altogether and or also but please tell give show read say see " +
    "check look looking know want need to can could would will hit hitting on off track against target targets " +
    "goal goals at percent percentage number numbers count figure figures it its that there here up down in " +
    "for with doing going like still already just only currently current left remaining away from short close " +
    "behind ahead reach reached reaching out actually exactly really again remind right then well um uh hey " +
    "hi hello ok okay yes yeah director about as if more until one this running run through by us stand " +
    "standing sitting happening happened today met meet received receive receiving added gained seen saw logged recorded beat " +
    "beaten exceed exceeded passed miss missed pace enough near nearly almost along progress progressing " +
    "performance performing needed could wondering wonder curious quick quickly update status amount open let compared versus"
  ).split(" "),
);
/** The month's own figures are asked for in these words too, since they have no names to take out. */
const COUNTED = new Set(
  (
    "booking bookings book booked inquiry inquiries inquired enquiry enquiries enquired lead leads cash revenue " +
    "collect collected income earn earned sales money bring brought take took taken conversion conversions " +
    "convert converted converting rate closing closed share fraction client clients couple couples people " +
    "customer customers bride brides family families wedding weddings event events contacted written wrote " +
    "sign signed signing percent business company studio month"
  ).split(" "),
);
/** A question about how all of it is going has these words besides. */
const WHOLE = new Set(
  (
    "business company studio month monthly sales money revenue things everything lately recently these days " +
    "good well walk talk"
  ).split(" "),
);
/** "What percentage of leads converted" says what the rate is of. Kinds of them are not here. */
const SHARED = new Set(
  (
    "share fraction lead leads inquiry inquiries enquiry enquiries client clients customer customers couple " +
    "couples people user users visitor visitors member members subscriber subscribers account accounts order " +
    "orders become became becoming turn turned into convert converted converting book booked booking sign " +
    "signed signing close closed closing"
  ).split(" "),
);
const NONE: ReadonlySet<string> = new Set();
/** Names a word this doesn't know, which can ask for less than the total: "all summer season". */
const asksMore = (words: string, also: ReadonlySet<string>) =>
  words
    .replace(/^(?:(?:so|and|or) )?where (?:are|do|did|were) we\b/, " ")
    .replace(/\bagainst (?:the |our )?plan\b/g, " ")
    .replace(/'(?:s|re|ve|ll|d|m)\b/g, "")
    .split(/[^a-z0-9']+/)
    .some((word) => word !== "" && !ASKING.has(word) && !also.has(word));

const split = (words: string): boolean => {
  const rest = words
    .replace(
      new RegExp(
        `\\b(?:in|for|during|since|from) (?:${MONTH}|the month|this month|last month|the last \\w+)\\b`,
        "g",
      ),
      " ",
    )
    .replace(
      /\b(?:for|by|in|from) (?:me|us|now|total|all|so|far|the (?:end|door)|(?:the|our|my|this|that) (?:\w+ )?(?:target|goal))\b/g,
      " ",
    );
  return (
    /\b(?:from|by|in|via|per|through|for) (?!(?:this|the) month\b)[a-z]/.test(rest) ||
    /^(?:who|which|whose)\b|\b(?:latest|newest|biggest|last (?!month|week|year|quarter)\w+)\b/.test(
      rest,
    )
  );
};

/**
 * Reads a question about the month's figures, client proposals or the calendar. Anything about
 * work on the board, and every order, returns null and takes the path it always took. What is
 * plainly about the business but not in the saved facts is `limits`, so no model has to guess.
 * `previous` is the business question answered just before, so "and tomorrow?" has a subject.
 * `named` holds the figures of a file that names its own, and then only those names are heard.
 */
export const parseBusinessAsk = (
  raw: string,
  now: number,
  previous: BusinessAsk | null = null,
  timeZone?: string,
  named: ReadonlyArray<NamedFigure> | null = null,
): BusinessAsk | null => {
  const words = (named ? spokenForm(raw) : clean(raw))
    .replace(LEAD, "")
    .replace(TAIL, "")
    .replace(/\b(what|how|when|who|where)(?:'s|s)\b/g, "$1 is")
    .replace(/^(?:what|how) we (?=doing|looking)/, "how are we ")
    .trim();
  if (!words) return null;
  // "Remind me what we decided" is about an earlier call, "remind me what's on my calendar" is not.
  const recall = parseRecallIntent(
    raw.replace(
      /\bremind me (?=what(?:['’]?s| is) (?:next )?on (?:my|the|our) calendar\b)/i,
      "tell me ",
    ),
    now,
  );
  if (recall && recall.kind !== "calendar") return null;
  const names = named ? namesSaid(words, named, COUNTS.test(words)) : null;
  const isNamed = names !== null && names.found.length > 0;
  /** A figure's own name says nothing about the board, unless it is a word for work there. */
  const plain =
    isNamed && (COUNTS.test(words) || !names.said.some((name) => WORK.test(name)))
      ? names.rest
      : words;
  // The portal is work; its password is one more thing that stays off calls.
  const works = WORK.test(plain.replace(/\bportal (?=(?:password|passcode|credential)s?\b)/g, ""));
  if (!works && CHANGE.test(words)) return { kind: "calendar_change" };

  const today = dayKey(now, timeZone);
  const span = spanSaid(names?.timed ?? words, today);
  /** The month's own figures cover the month and nothing else. */
  const otherTime = span !== null && span !== "month";
  const about = /^(?:what|how) about (?:the |our |my )?(.*)$/.exec(words);
  /** What is left when "and", "or" and "what about" are gone. */
  const rest = (about?.[1] ?? words).replace(/^(?:and|or) /, "");
  // "Can you convert the file?" is a request, whatever it ends with.
  const asked =
    QUESTION.test(words) ||
    /^(?:(?:our|the|any|open|client) )*(?:proposals|estimates|quotes) (?:expiring|open|out|outstanding|pending)\b/.test(
      words,
    ) ||
    (/\?\s*$/.test(raw) && !/\b(?:can|could|will|would) you\b/i.test(raw));
  const bareDay = BARE_DAY.test(rest);
  /** "And in March 2026?" is only a time, and asks the question before it again. */
  const onlyTime =
    span !== null && (rest !== words || /\?\s*$/.test(raw)) && withoutSpan(rest, today) === "";
  const followsOn =
    previous !== null && (bareDay || onlyTime || BARE_PERIOD.test(rest) || LEANS.test(rest));
  if (!recall && (works || ADVICE.test(words) || !(asked || followsOn))) return null;
  if (PRIVATE.test(words)) return { kind: "private" };

  const days = parseAhead(words, now, timeZone);
  const heard: ReadonlyArray<Figure> = RATE.test(words)
    ? ["conversion"]
    : NOUNS.filter(([, noun]) => noun.test(words)).map(([name]) => name);
  // "How is the conversion going" can be about a file, so only the file's own names count there.
  const figures = named ? [] : heard;
  const arriving = /\b(?:new|get|got|gotten|come|came|made|did|how many)\b/.test(words);
  const future = days !== null && days.to > today && !/month\b/.test(days.label);
  const onlyBookings = isNamed
    ? names.said.every((name) => new RegExp(`^${EVENT}$`).test(name))
    : figures.length === 1 && figures[0] === "bookings";
  /** A booking on a day to come is an entry; bookings that came in are a figure. */
  const isEntry =
    onlyBookings &&
    days !== null &&
    (future || !arriving) &&
    !/month\b/.test(days.label) &&
    // "How many bookings this week?" is the week's figure when the owner keeps one.
    !(names !== null && /\bhow many\b/.test(words) && hasSpan(names.found, span));
  const calendar = (): BusinessAsk => {
    const named = WHEN_IS.exec(words)?.[1] ?? "";
    const wanted = contentWords(
      named || (/\b(?:weddings?|shoots?|consult(?=(?:s|ations?)?\b))/.exec(words)?.[0] ?? ""),
    ).filter((word) => !ANY_ENTRY.has(word));
    return {
      kind: "calendar",
      days,
      title: wanted,
      next:
        days === null &&
        (named !== "" || /\bnext (?!(?:few|couple|two|three|four|five|\d+|thing)\b)/.test(words)),
      past: days === null && /\b(?:yesterday|last (?!one)\w+|earlier)\b/.test(words),
      free: /\b(?:free|busy|available|open)\b/.test(words),
    };
  };

  if (recall) return calendar();
  if (isNamed && !isEntry && !NEXT_EXPIRY.test(words)) {
    const target = TARGET.test(names.rest);
    if (COMPARES.test(names.rest) && !target) return { kind: "limits" };
    const share = SHARE.test(words);
    const fitting = share ? names.found.filter(({ unit }) => unit === "percent") : names.found;
    if (fitting.length === 0) return { kind: "limits" };
    return {
      kind: "named",
      ...forSpan(fitting, span),
      target,
      split:
        (!share && split(withoutSpan(names.timed, today))) ||
        asksMore(withoutSpan(names.timed, today), share ? SHARED : NONE),
    };
  }
  if (PROPOSALS.test(words)) {
    if (/\b(?:do|did|can|would) you\b|\bthe director\b/.test(words)) return null;
    if (
      NEXT_EXPIRY.test(words) ||
      (MANY_PROPOSALS.test(words) && (PROPOSAL_CUE.test(words) || about !== null))
    )
      return {
        kind: "proposals",
        expiryOnly: /\bexpir\w*|run(?:s|ning)? out\b/.test(words) && !/\bhow many\b/.test(words),
      };
    return MANY_PROPOSALS.test(words) || ONE_PROPOSAL.test(words) ? { kind: "limits" } : null;
  }
  if (figures.length > 0 && !isEntry) {
    const target = TARGET.test(words);
    if (COMPARES.test(words) && !target) return { kind: "limits" };
    return {
      kind: "figures",
      only: figures,
      target,
      otherTime,
      split: split(withoutSpan(words, today)) || asksMore(withoutSpan(words, today), COUNTED),
    };
  }
  // "How is the month going against target?" is about all of it, whatever came before.
  if (
    (previous?.kind === "figures" || previous?.kind === "named") &&
    words.split(" ").length <= 7 &&
    TARGET_NEXT.test(words) &&
    !/\b(?:business|company|studio|things|numbers|figures)\b/.test(words) &&
    (span === "other" || !/\bmonth\b/.test(words))
  ) {
    // "How far off were we last year?" is about the same figures, and not about the same time.
    if (span === null) {
      // "What was Monday's target?" and "May's target" name a time that isn't one of the spans.
      const dated = ONE_DAY_OR_MONTH.exec(words)?.[1];
      if (dated !== undefined && dated !== MONTHS[Number(today.slice(5, 7)) - 1])
        return { ...previous, target: true, otherTime: true };
      return {
        ...previous,
        target: true,
        split: previous.split || asksMore(words.replace(ONE_DAY_OR_MONTH, " "), COUNTED),
      };
    }
    return previous.kind === "figures"
      ? { ...previous, target: true, otherTime }
      : { ...previous, target: true, ...nextSpan(named ?? [], previous.only, span) };
  }
  if (named) {
    // The same questions about a week, a quarter or a day, when there are figures for one.
    const asMonth = hasSpan(named, span)
      ? words.replace(/\b(?:today|(?:this|the) (?:week|quarter|year))\b/g, "this month")
      : words;
    if (OVERVIEW.test(asMonth))
      return {
        kind: "named",
        ...(span === null ? { only: [], otherTime: false } : forSpan(named, span)),
        target: TARGET.test(words),
        split: asksMore(withoutSpan(words, today), WHOLE),
      };
  } else if (OVERVIEW.test(words))
    return {
      kind: "figures",
      only: [],
      target: TARGET.test(words),
      otherTime,
      split: asksMore(withoutSpan(words, today), WHOLE),
    };
  if (NOT_CALENDAR.test(words)) return null;
  if (
    WHEN_IS.test(words) ||
    (!WENT.test(words) && (COMING.test(words) || (CALENDAR_CUE.test(words) && days !== null)))
  )
    return calendar();
  if (previous?.kind === "calendar" && bareDay && days !== null)
    return { ...previous, days, past: false };
  // "And this week?" asks for the figures just heard, when there is one for that time.
  if (onlyTime && previous?.kind === "named" && named) {
    const next = nextSpan(named, previous.only, span);
    if (!next.otherTime) return { ...previous, ...next };
  }
  return followsOn ||
    (named !== null && heard.some((name) => name !== "conversion")) ||
    MONEY.test(words) ||
    PAID.test(words) ||
    ASKS_OF_EVENTS.test(words)
    ? { kind: "limits" }
    : null;
};
