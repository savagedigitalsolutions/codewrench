import {
  civilAt,
  isAreaZone,
  MONTH_NAMES,
  WEEKDAY_NAMES,
  weekdayOf,
  type CivilTime,
} from "./voiceCivilTime.ts";
import { readReminder } from "./voiceReminderText.ts";

/**
 * "Put lunch with Sam on my calendar Friday at noon", read without a model: a small one gets the
 * date wrong now and then, and takes longer than a person waits. Pure.
 */

export interface SpokenEntry {
  readonly title: string;
  /** Local, written YYYY-MM-DDTHH:MM. */
  readonly start: string;
  readonly end: string;
}

const LEAD_IN = String.raw`(?:(?:hey|hi|ok|okay|so|well|and|also|then|now|please|director|um|uh|can you|could you|would you|will you|i need you to|i want you to|i'd like you to)[\s,]+)*`;
const ITSELF = String.raw`(?:on|onto|in|into|to) (?:my|the|our) (?:own |private |personal )?(?:calendar|diary|planner)\b(?!'s\b| (?:sync|app|page|integration|feature|feed|link|code|bug|view|widget)\b)`;
const VERB = String.raw`(put|add|book|block(?: off| out)?|schedule|enter|save|set)`;
const ON_IT = new RegExp(String.raw`^${LEAD_IN}${VERB} (.*?)[\s,]*\b${ITSELF}[\s,]*(.*)$`, "i");
const FIRST_ON_IT = new RegExp(
  String.raw`^${LEAD_IN}${ITSELF}[\s,]+(?:please )?${VERB} (.+)$`,
  "i",
);
const AN_ENTRY = String.raw`(?:an? )?(?:new |private )?(?:calendar )?(?:entry|event|appointment|block)\b`;
const NEW_ENTRY = new RegExp(
  String.raw`^${LEAD_IN}(put|add|book|create|make|enter|save|set up|schedule)(?: me)? (?:an? )?(?:new |private )?calendar (?:entry|event|appointment|block)\b[\s,]*(.*)$`,
  "i",
);

const NUMBERS = "one two three four five six seven eight nine ten eleven twelve".split(" ");
const NUMBER = String.raw`\d{1,3}|${NUMBERS.join("|")}`;
const numberOf = (word: string) =>
  /^\d/.test(word) ? Number(word) : NUMBERS.indexOf(word.toLowerCase()) + 1;
const TIME = String.raw`(noon|midnight|(?:\d{1,2}|${NUMBERS.join("|")})(?::\d\d)?(?: ?[ap]\.?m\b\.?)?)`;
const FROM_TO = new RegExp(
  String.raw`\b(?:from |between )${TIME} ?(?:-|–|to|and|until|till) ?${TIME}(?![\w:])`,
  "i",
);
const TIME_TO = new RegExp(
  String.raw`\b(?:at )?${TIME} ?(?:-|–|to|until|till) ?${TIME}(?![\w:])`,
  "i",
);
/** "Ten to five" is ten minutes before five as often as it is a range, so only "from" settles it. */
const MINUTES_TO = new RegExp(
  String.raw`\b(?:(?:${NUMBERS.join("|")})|at (?:5|10)) ?(?:to|till) ?(?:\d{1,2}|${NUMBERS.join("|")})\b`,
  "i",
);
const LASTS = new RegExp(
  String.raw`\bfor (?:(half an hour)|(an hour and a half)|(an?|${NUMBER}) (and a half )?(hours?|minutes?|mins?))\b`,
  "i",
);
const NAMED = /^(.*?)[\s,]*\b(?:called|named|titled)[\s,]+(.+)$/i;
const MORE_THAN_ONE = /\b(?:every|each|daily|weekly|monthly|yearly|repeating|recurring)\b/i;
/** Something else was asked for too, or the entry has a part that is not read here. */
const AND_MORE =
  /\b(?:all[- ]day|invite|inviting|(?:and|then) (?:also )?(?:email|text|tell|remind|message|send|let|add|put|book|call|cancel|delete|move))\b/i;
const A_TIME =
  /\b(?:today|tonight|tomorrow|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|noon|midnight|\d{1,2} ?[ap]\.?m\b|\d{1,2}:\d\d|(?:at|from|until|till) \d{1,2}\b)/i;

/** Left in what should be a name, so the day or the length was only partly understood. */
const HALF_READ =
  /\b(?:next|last|following|coming|previous|weeks?|months?|fortnights?|days?|before|after|from|hours?|minutes?|mins?)\b|\band (?:\w+'s|mine|his|hers?|theirs?|yours)$|^(?:nothing|something|anything|it|that|this|one|stuff)$/i;
const WEEKDAY = String.raw`(?:mon|tues|wednes|thurs|fri|satur|sun)day`;
const MONTH = `(?:${MONTH_NAMES.map((name) => `${name}|${name.slice(0, 3)}\\.?`).join("|")})`;
/** "January 8th" or "the 8th of January", as [month, day] or [day, month]. */
const A_DATE = new RegExp(
  String.raw`\b(${MONTH}) (?:the )?(\d{1,2})(?:st|nd|rd|th)?\b|\b(\d{1,2})(?:st|nd|rd|th)? (?:of )?(${MONTH})(?![a-z])`,
  "i",
);
const A_DAY = new RegExp(
  String.raw`\b(?:today|tonight|tomorrow|${WEEKDAY}s?|\d{1,2}(?:st|nd|rd|th)|in \w+ (?:days?|weeks?|hours?|minutes?))\b`,
  "i",
);
const DAY_OF_MONTH = /\b(\d{1,2})(?:st|nd|rd|th)\b/gi;
const HALF_SAID =
  /\b(?:noon|midnight|morning|afternoon|evening|tonight|\d{1,2}(?::\d\d)? ?[ap]\.?m\b|1[3-9]:\d\d|2[0-3]:\d\d)/i;
/** Counted from a day rather than being one: "a week from Friday", "next Tuesday". */
const COUNTED = new RegExp(
  String.raw`\b(?:(?:next|last|following|coming|previous) (?:${WEEKDAY}|week|month|day)|weeks?|months?|fortnights?|days? (?:before|after|from)|in \w+ days?)\b`,
  "i",
);

const isCounted = (words: string) =>
  COUNTED.test(words.replace(/\bday after tomorrow\b/gi, "overmorrow"));

interface Face {
  readonly hour: number;
  readonly minute: number;
  readonly half: "am" | "pm" | null;
}
const faceOf = (words: string): Face | null => {
  if (/^noon$/i.test(words)) return { hour: 12, minute: 0, half: "pm" };
  if (/^midnight$/i.test(words)) return { hour: 12, minute: 0, half: "am" };
  const [, hours = "", minutes = "0", half] =
    /^([a-z]+?|\d+)(?::(\d\d))?(?: ?([ap])\.?m\.?)?$/i.exec(words) ?? [];
  const hour = numberOf(hours);
  // An hour like 15 says its own half of the day, and the reader of single times takes it.
  if (hour < 1 || hour > 12 || Number(minutes) > 59) return null;
  return {
    hour,
    minute: Number(minutes),
    half: half ? (half.toLowerCase() === "a" ? "am" : "pm") : null,
  };
};
const onTheFace = ({ hour, minute }: Face) => (hour % 12) * 60 + minute;

const two = (value: number) => String(value).padStart(2, "0");
const written = ({ year, month, day, hour, minute }: CivilTime) =>
  `${year}-${two(month)}-${two(day)}T${two(hour)}:${two(minute)}`;

const HALF_DAY = 12 * 60;
/** The longest a range is taken for when it does not say both halves of the day. */
const LONGEST_UNSAID = 10 * 60;
/** The time it ends, taken out of the words, and how long after its start that is. */
const splitLength = (
  words: string,
): {
  readonly rest: string;
  readonly minutes: (start: CivilTime) => number | null;
  /** It ends at a time of day, whatever the clocks do in between. */
  readonly byTheClock: boolean;
} | null => {
  const ranged = FROM_TO.exec(words);
  if (!ranged && MINUTES_TO.test(words)) return null;
  const range = ranged ?? TIME_TO.exec(words);
  if (range) {
    const from = faceOf(range[1]!);
    const to = faceOf(range[2]!);
    if (!from || !to) return null;
    // "2 to 4 PM" is an afternoon, "11 to 1 PM" starts in the morning.
    const half =
      from.half ??
      (to.half === null
        ? null
        : onTheFace(from) < onTheFace(to)
          ? to.half
          : to.half === "am"
            ? "pm"
            : "am");
    const start = `${from.hour}:${two(from.minute)}${half ? ` ${half}` : ""}`;
    return {
      rest: words.replace(range[0], () => `at ${start}`),
      byTheClock: true,
      minutes: ({ hour, minute }) => {
        const began = hour * 60 + minute;
        const ends = onTheFace(to) + (to.half === "pm" ? HALF_DAY : 0);
        const day = to.half === null ? HALF_DAY : 2 * HALF_DAY;
        const lasts = (((ends - began) % day) + day) % day;
        // "From 3 PM to 2 PM" is a slip, not an entry that lasts all night.
        const longest = from.half && to.half ? HALF_DAY : LONGEST_UNSAID;
        return lasts > 0 && lasts <= longest ? lasts : null;
      },
    };
  }
  const length = LASTS.exec(words);
  if (!length) return { rest: words, minutes: () => 60, byTheClock: false };
  const [all, half, oneAndAHalf, count, more, unit] = length;
  const minutes = half
    ? 30
    : oneAndAHalf
      ? 90
      : ((/^an?$/i.test(count!) ? 1 : numberOf(count!)) + (more ? 0.5 : 0)) *
        (/^h/i.test(unit!) ? 60 : 1);
  return minutes > 0 && minutes <= HALF_DAY && Number.isInteger(minutes)
    ? { rest: words.replace(all, " "), minutes: () => minutes, byTheClock: false }
    : null;
};

/** Whether the time that was found is the only one the words can mean. */
const isPlainDay = (words: string, start: CivilTime, now: CivilTime): boolean => {
  const days = Math.round(
    (Date.UTC(start.year, start.month - 1, start.day) -
      Date.UTC(now.year, now.month - 1, now.day)) /
      86_400_000,
  );
  if (isCounted(words) || (/\bmorning\b/i.test(words) && start.hour === 0)) return false;
  // Without a day it is today, and only when the time is still to come as it was said.
  if (!A_DAY.test(words) && !A_DATE.test(words)) return days === 0 && HALF_SAID.test(words);
  // "The 28th" on the 28th, or a 31st that skips a month, needs its month.
  const bare = !A_DATE.test(words) && words.search(DAY_OF_MONTH) >= 0;
  return !bare || (days <= 31 && !(days > 0 && start.day === now.day));
};

/** What to put on a calendar, when every part of it is clear. Null leaves it to somebody else. */
export const readCalendarAdd = (
  sentence: string,
  now: number,
  timeZone: string | undefined,
): SpokenEntry | null => {
  if (!isAreaZone(timeZone)) return null;
  const text = sentence
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(?:[\s,]+(?:please|thanks|thank you))?[.?!\s]*$/i, "");
  const onIt = ON_IT.exec(text) ?? FIRST_ON_IT.exec(text) ?? NEW_ENTRY.exec(text);
  if (!onIt || MORE_THAN_ONE.test(text) || AND_MORE.test(text)) return null;
  const [, verb = "", before = "", after = ""] = onIt;
  const said = `${before} ${after}`.trim().replace(new RegExp(`^${AN_ENTRY}`, "i"), "");
  const named = NAMED.exec(said);
  const length = splitLength(
    named ? `${named[2]} ${named[1]!.replace(/^[\s,]*(?:for|on) /i, "")}` : said,
  );
  if (!length) return null;
  const words = length.rest.replace(/^[\s,]*(?:for|about) /i, "").trim();
  let found = readReminder(`remind me about ${words}`, now, timeZone);
  // "Block off Thursday at 2" has no name, and needs none.
  if (/^block/i.test(verb) && found?.kind === "question" && found.pending.text === null)
    found = readReminder(`remind me about Busy ${words}`, now, timeZone);
  if (found?.kind !== "set") return null;
  const title = found.text
    .replace(/[\s,]+(?:for|on|at|to|from)$/i, "")
    .replace(/^(?:an?|the|my) (?=\S)/i, "")
    .trim();
  if (!title || A_TIME.test(title) || HALF_READ.test(title)) return null;
  const start = civilAt(found.dueAt, timeZone);
  if (!isPlainDay(words, start, civilAt(now, timeZone))) return null;
  const minutes = length.minutes(start);
  if (minutes === null) return null;
  return {
    title: title[0]!.toUpperCase() + title.slice(1),
    start: written(start),
    end: written(
      length.byTheClock
        ? civilAt(
            Date.UTC(start.year, start.month - 1, start.day, start.hour, start.minute + minutes),
            "UTC",
          )
        : civilAt(found.dueAt + minutes * 60_000, timeZone),
    ),
  };
};

/**
 * False when a day was named and this is another one, which a model gets wrong now and then, or
 * when the day or the time was said in a way that can't be checked.
 */
export const onTheDaySaid = (
  sentence: string,
  start: unknown,
  now: number,
  timeZone: string | undefined,
): boolean => {
  const [, year, month, day] = /^(\d{4})-(\d\d)-(\d\d)T/.exec(String(start)) ?? [];
  if (!year || !isAreaZone(timeZone)) return true;
  const date = { year: Number(year), month: Number(month), day: Number(day) };
  if (isCounted(sentence) || (MINUTES_TO.test(sentence) && !FROM_TO.test(sentence))) return false;
  const [, before, dayAfter, dayBefore, after] = A_DATE.exec(sentence) ?? [];
  const inMonth = before ?? after;
  if (
    inMonth &&
    (MONTH_NAMES[date.month - 1]?.slice(0, 3).toLowerCase() !== inMonth.slice(0, 3).toLowerCase() ||
      Number(dayAfter ?? dayBefore) !== date.day)
  )
    return false;
  if ([...sentence.matchAll(DAY_OF_MONTH)].some((match) => Number(match[1]) !== date.day))
    return false;
  // A weekday can be part of a name too, "the Friday review", and then nobody can tell which it is.
  const said = WEEKDAY_NAMES.filter((name) => new RegExp(`\\b${name}\\b`, "i").test(sentence));
  if (said.some((name) => WEEKDAY_NAMES[weekdayOf(date)] !== name)) return false;
  const ahead = /\bday after tomorrow\b/i.test(sentence)
    ? 2
    : /\btomorrow\b/i.test(sentence)
      ? 1
      : /\b(?:today|tonight)\b/i.test(sentence)
        ? 0
        : null;
  if (ahead === null) return true;
  const local = civilAt(now, timeZone);
  return (
    Date.UTC(date.year, date.month - 1, date.day) ===
    Date.UTC(local.year, local.month - 1, local.day + ahead)
  );
};
