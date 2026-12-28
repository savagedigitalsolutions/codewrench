import {
  addDays,
  civilAt,
  instantsOf,
  isRealDay,
  isAreaZone,
  MONTH_NAMES,
  spokenClock,
  spokenWhen,
  WEEKDAY_NAMES,
  weekdayOf,
  type CivilDay,
} from "./voiceCivilTime.ts";

/**
 * "Remind me at 3 to call the florist", read without a model: the same words at the same moment in
 * the same zone always give the same time, and anything unclear becomes one question. Pure.
 */

type Period = "morning" | "afternoon" | "evening" | "night" | "am" | "pm";
type Day =
  | { readonly in: number }
  | { readonly weekday: number; readonly next: boolean }
  | { readonly date: number; readonly month: number | null; readonly year: number | null };
interface Clock {
  readonly hour: number;
  readonly minute: number;
  readonly half: "am" | "pm" | null;
  /** Not a clock face hour: noon, midnight or one written like 15:00. */
  readonly exact: boolean;
}
/** What was said about the time so far. Each part can be filled in or changed by an answer. */
interface When {
  readonly minutes?: number;
  readonly day?: Day;
  readonly period?: Period;
  readonly clock?: Clock;
  readonly repeats?: true;
  /** Two of a kind, such as two clock times. */
  readonly clash?: true;
}

export interface PendingReminder {
  readonly text: string | null;
  readonly when: When;
  /** Meant when the person just says yes to the question. */
  readonly offer: When | null;
  /** When it was asked for, so "in 20 minutes" does not start again with the answer. */
  readonly saidAt: number;
}
export type ReadReminder =
  | { readonly kind: "set"; readonly text: string; readonly dueAt: number }
  | { readonly kind: "question"; readonly question: string; readonly pending: PendingReminder };
export type ReminderRequest =
  | ReadReminder
  | { readonly kind: "list" }
  | { readonly kind: "cancel"; readonly all: boolean; readonly about: string; readonly when: When };

const ONES = "one two three four five six seven eight nine".split(" ");
const TEENS =
  "ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const TENS = "twenty thirty forty fifty".split(" ");
const ORDINALS =
  "first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth".split(
    " ",
  );
const NUMBERS = new Map<string, number>([
  ...[...ONES, ...TEENS].map((word, index) => [word, index + 1] as const),
  ...ORDINALS.map((word, index) => [word, index + 1] as const),
  ...TENS.map((word, index) => [word, (index + 2) * 10] as const),
  ["twentieth", 20],
  ["thirtieth", 30],
  ["a", 1],
  ["an", 1],
  ["couple", 2],
  ["oh", 0],
]);
const numberOf = (words: string): number =>
  words
    .toLowerCase()
    .split(/[\s-]+/)
    .filter((word) => word !== "of" && word !== "the")
    .reduce((sum, word, index, all) => {
      if (word === "a" && all.length > 1) return sum;
      return sum + (NUMBERS.get(word) ?? Number.parseInt(word, 10));
    }, 0);

const NUMBER = `(?:\\d{1,4}|(?:${TENS.join("|")})(?:[- ](?:${ONES.join("|")}))?|${[...TEENS, ...ONES].join("|")})`;
const HOUR = `(?:\\d{1,2}|${[...TEENS.slice(0, 3), ...ONES].join("|")})`;
const MINUTE = `(?:[0-5]\\d|oh (?:${ONES.join("|")})|(?:${TENS.join("|")})(?:[- ](?:${ONES.join("|")}))?|${TEENS.join("|")})`;
const HALF = `(?:\\s*([ap])\\.?\\s?m\\b\\.?)`;
const MONTH = `(${MONTH_NAMES.map((name) => (name.length > 4 ? `${name}|${name.slice(0, 3)}\\.?` : name)).join("|")})`;
const DATE = `(\\d{1,2}(?:st|nd|rd|th)?|(?:twenty|thirty)[- ](?:${ORDINALS.slice(0, 9).join("|")})|${ORDINALS.join("|")}|twentieth|thirtieth)`;
const COUNT = `(${NUMBER}|an?(?: couple(?: of)?)?)`;
const UNIT = "(seconds?|minutes?|mins?|hours?|hrs?|days?|weeks?)";
const LENGTH = `(?:(half an hour)|(a quarter of an hour)|${COUNT}( and a half)? ${UNIT}( and a half)?(?:,? (?:and )?(${NUMBER}) (minutes?|mins?))?)`;

const UNIT_MINUTES = (unit: string) =>
  ({ s: 1 / 60, m: 1, h: 60, d: 1_440, w: 10_080 })[unit[0]!.toLowerCase()]!;
const monthOf = (word: string) =>
  MONTH_NAMES.findIndex(
    (name) => name.slice(0, 3).toLowerCase() === word.slice(0, 3).toLowerCase(),
  ) + 1;
const clock = (hour: number, minute: number, half: string | undefined, exact = false): Clock => ({
  hour,
  minute,
  half: half ? (half.toLowerCase() === "a" ? "am" : "pm") : null,
  exact: exact || hour > 12 || hour === 0,
});
const atLength = ([, half, quarter, count, plus, unit, after, more]: ReadonlyArray<
  string | undefined
>): When => {
  if (half) return { minutes: 30 };
  if (quarter) return { minutes: 15 };
  const amount = numberOf(count!) + (plus || after ? 0.5 : 0);
  const minutes = amount * UNIT_MINUTES(unit!) + (more ? numberOf(more) : 0);
  // Days are days on the calendar, so the clock still shows the same time after a clock change.
  return /^[dw]/i.test(unit!) && Number.isInteger(minutes / 1_440)
    ? { day: { in: minutes / 1_440 } }
    : { minutes };
};

type Piece = readonly [RegExp, (match: ReadonlyArray<string | undefined>) => When];
const piece = (source: string, read: Piece[1]): Piece => [new RegExp(source, "iy"), read];
const PIECES: ReadonlyArray<Piece> = [
  piece(
    String.raw`(?:every|each) (?:(?:single |other )?(?:day|morning|afternoon|evening|night|week|weekday|month|hour)|${WEEKDAY_NAMES.join("|")})\b|(?:daily|weekly|hourly|monthly)\b`,
    () => ({ repeats: true }),
  ),
  piece(String.raw`in (?:about |around |exactly )?${LENGTH}(?: from now)?\b`, atLength),
  piece(String.raw`${LENGTH} from now\b`, atLength),
  piece(String.raw`(?:on )?(?:the )?day after tomorrow\b`, () => ({ day: { in: 2 } })),
  piece(String.raw`today\b`, () => ({ day: { in: 0 } })),
  piece(String.raw`tonight\b`, () => ({ day: { in: 0 }, period: "night" })),
  piece(String.raw`tomorrow\b`, () => ({ day: { in: 1 } })),
  piece(String.raw`this (morning|afternoon|evening)\b`, ([, period]) => ({
    day: { in: 0 },
    period: period!.toLowerCase() as Period,
  })),
  piece(String.raw`(?:in the |at )(morning|afternoon|evening|night)\b`, ([, period]) => ({
    period: period!.toLowerCase() as Period,
  })),
  piece(
    String.raw`(?:on |this |on this )?((?:the )?next )?(${WEEKDAY_NAMES.join("|")})\b`,
    ([, next, name]) => ({
      day: {
        weekday: WEEKDAY_NAMES.findIndex((day) => day.toLowerCase() === name!.toLowerCase()),
        next: next !== undefined,
      },
    }),
  ),
  piece(
    String.raw`(?:on )?${MONTH} (?:the )?${DATE}\b(?:,? (20\d\d)\b)?`,
    ([, month, date, year]) => ({
      day: { date: numberOf(date!), month: monthOf(month!), year: year ? Number(year) : null },
    }),
  ),
  piece(
    String.raw`(?:on )?(?:the )?${DATE} (?:of )?${MONTH}\b(?:,? (20\d\d)\b)?`,
    ([, date, month, year]) => ({
      day: { date: numberOf(date!), month: monthOf(month!), year: year ? Number(year) : null },
    }),
  ),
  piece(String.raw`(?:on )?the (?!\d+\b(?!st|nd|rd|th))${DATE}\b`, ([, date]) => ({
    day: { date: numberOf(date!), month: null, year: null },
  })),
  piece(String.raw`(?:at |around )?(?:12 )?(noon|midday|midnight)\b`, ([, name]) => ({
    clock: clock(name!.toLowerCase() === "midnight" ? 0 : 12, 0, undefined, true),
  })),
  piece(
    String.raw`(?:at |around )?(half|(?:a )?quarter|${NUMBER}(?: minutes?)?) (past|after|to|of|before|till) (${HOUR})\b(?: o'?clock)?${HALF}?`,
    ([, part, side, hour, half]) => {
      const minutes = /half/i.test(part!)
        ? 30
        : /quarter/i.test(part!)
          ? 15
          : numberOf(part!.replace(/ minutes?/i, ""));
      const before = /^(?:to|of|before|till)$/i.test(side!);
      const from = numberOf(hour!);
      return {
        clock: clock(before ? ((from + 10) % 12) + 1 : from, before ? 60 - minutes : minutes, half),
      };
    },
  ),
  piece(String.raw`(?:at |around )?(\d{1,2})[:.]([0-5]\d)\b${HALF}?`, ([, hour, minute, half]) => ({
    clock: clock(Number(hour), Number(minute), half),
  })),
  piece(String.raw`(?:at |around )(${HOUR}) (${MINUTE})\b${HALF}?`, ([, hour, minute, half]) => ({
    clock: clock(numberOf(hour!), numberOf(minute!), half),
  })),
  piece(String.raw`(${HOUR}) (${MINUTE})${HALF}`, ([, hour, minute, half]) => ({
    clock: clock(numberOf(hour!), numberOf(minute!), half),
  })),
  piece(String.raw`(?:at |around )?(${HOUR})(?: o'?clock)?${HALF}`, ([, hour, half]) => ({
    clock: clock(numberOf(hour!), 0, half),
  })),
  piece(String.raw`(?:at |around )?(${HOUR}) o'?clock\b`, ([, hour]) => ({
    clock: clock(numberOf(hour!), 0, undefined),
  })),
  piece(String.raw`(?:at |around )(${HOUR})\b(?![:.]?\d)`, ([, hour]) => ({
    clock: clock(numberOf(hour!), 0, undefined),
  })),
];
/** "Tomorrow morning", "Friday evening": only a time of day right after a day. */
const PERIOD_AFTER = piece(String.raw`(morning|afternoon|evening|night)\b`, ([, period]) => ({
  period: period!.toLowerCase() as Period,
}));
const LATER =
  /(?:later(?: (?:on|today))?|soon|sometime|at some point|in a (?:bit|while|few minutes))\b/iy;

const join = (left: When, right: When): When => {
  const both = (["minutes", "day", "period", "clock"] as const).filter(
    (part) => left[part] !== undefined && right[part] !== undefined,
  );
  // "Tonight at 9 in the evening" says one thing twice.
  const clash = both.some((part) => part !== "period");
  return { ...left, ...right, ...(clash || left.clash ? { clash: true as const } : {}) };
};
/** The time words that start at `from`, and where they end. */
const whenAt = (
  text: string,
  from: number,
): { readonly when: When; readonly end: number } | null => {
  let when: When | null = null;
  let end = from;
  let next = from;
  for (;;) {
    const options: ReadonlyArray<Piece> = when?.day ? [...PIECES, PERIOD_AFTER] : PIECES;
    let found = false;
    for (const [pattern, read] of options) {
      pattern.lastIndex = next;
      const match = pattern.exec(text);
      if (!match) continue;
      when = join(when ?? {}, read(match));
      end = pattern.lastIndex;
      found = true;
      break;
    }
    if (!found) {
      LATER.lastIndex = next;
      if (!LATER.test(text)) break;
      when ??= {};
      end = LATER.lastIndex;
    }
    const gap = /[\s,]*/y;
    gap.lastIndex = end;
    gap.exec(text);
    next = gap.lastIndex;
    if (next === text.length || next === end) break;
  }
  return when === null ? null : { when, end };
};
const wordStarts = (text: string) => [...text.matchAll(/(?<![^\s,])\S/g)].map(({ index }) => index);
/** Time words at the very end, with as many of them as belong together. */
const whenAtEnd = (text: string) => {
  for (const start of wordStarts(text)) {
    const found = whenAt(text, start);
    if (found?.end === text.length) return { when: found.when, start };
  }
  return null;
};

const question = (
  words: string,
  text: string | null,
  when: When,
  saidAt: number,
  offer: When | null = null,
): ReadReminder => ({
  kind: "question",
  question: words,
  pending: { text, when, offer, saidAt },
});

/** The days a phrase can mean, soonest first; the second one is for when the first has passed. */
const daysOf = (day: Day, today: CivilDay): ReadonlyArray<CivilDay> => {
  if ("in" in day) return [addDays(today, day.in)];
  if ("weekday" in day) {
    const ahead = (day.weekday - weekdayOf(today) + 7) % 7;
    return [addDays(today, day.next ? ahead || 7 : ahead), addDays(today, ahead + 7)];
  }
  const { date, month, year } = day;
  if (month !== null)
    return (year === null ? [today.year, today.year + 1] : [year]).map((each) => ({
      year: each,
      month,
      day: date,
    }));
  // The next months that have such a day: "the 31st" skips the short ones.
  return Array.from({ length: 12 }, (_, index) => {
    const first = today.month - 1 + index;
    return { year: today.year + Math.floor(first / 12), month: (first % 12) + 1, day: date };
  }).filter(isRealDay);
};
const compare = (left: CivilDay, right: CivilDay) =>
  left.year - right.year || left.month - right.month || left.day - right.day;

/** The hours a clock time can mean, before the day is known. None when its parts disagree. */
const hoursOf = (
  { hour, half, exact }: Clock,
  period: Period | undefined,
): ReadonlyArray<number> => {
  if (hour > 23) return [];
  const morning = hour % 12;
  const side = half ?? (period === "am" || period === "pm" ? period : null);
  const hours = exact
    ? [hour]
    : side
      ? [side === "am" ? morning : morning + 12]
      : [morning, morning + 12];
  switch (period) {
    case "morning":
      return hours.filter((each) => each < 12);
    case "afternoon":
      return hours.filter((each) => each >= 12 && each < 18);
    case "evening":
    case "night":
      return hours.filter((each) => each >= 17);
    default:
      return hours;
  }
};

const LONGEST_MS = 366 * 86_400_000;
/** Sooner than this it would arrive while it is still being said back, or late. */
const SOONEST_MS = 60_000;

const resolve = (
  text: string | null,
  when: When,
  now: number,
  timeZone: string | undefined,
): ReadReminder => {
  const ask = (words: string, keep: When = when, offer: When | null = null) =>
    question(words, text, keep, now, offer);
  if (when.repeats)
    return ask("I can only remind you once, not again and again. When should I do it?", {});
  if (when.clash || (when.minutes !== undefined && (when.day || when.clock)))
    return ask("When exactly should I remind you?", {});
  const done = (dueAt: number): ReadReminder => {
    if (dueAt - now < SOONEST_MS)
      return ask("That's less than a minute away, too soon for a reminder. When should it be?", {});
    if (dueAt - now > LONGEST_MS)
      return ask("That is more than a year away. When should it be?", {});
    return text === null
      ? question("What should I remind you about?", null, when, now)
      : { kind: "set", text, dueAt };
  };
  if (when.minutes !== undefined)
    return when.minutes > 0 ? done(now + when.minutes * 60_000) : ask("How long from now?", {});
  if (!when.day && !when.clock && !when.period) return ask("When should I remind you?");
  if (!isAreaZone(timeZone))
    return ask("I don't know your time zone. How long from now should I remind you?", {});
  const local = civilAt(now, timeZone);
  const { day, period } = when;
  const lasts = day && "in" in day && day.in >= 2 && !period;
  // "In 3 days" is the same time of day, unless another one is given.
  const face = when.clock ?? (lasts ? clock(local.hour, local.minute, undefined, true) : null);
  if (!face) return ask("What time should I remind you?");
  const midnight = face.exact && face.hour === 0 && face.minute === 0 && when.clock !== undefined;
  if (midnight && day && !("in" in day && day.in === 0))
    return ask("Midnight at the start or the end of that day? Give me a time close to it.", {
      day,
    });

  let hours = midnight ? [0] : hoursOf(face, period);
  if (hours.length === 0) return ask("What time exactly?", day ? { day } : {});
  const days = midnight ? [addDays(local, 1)] : day ? daysOf(day, local) : [local];
  if (days.length === 0 || !days.some(isRealDay))
    return ask("That date doesn't exist. What day do you mean?", { clock: face });
  if (day && "weekday" in day && day.next && !midnight) {
    // "Next Friday" on a Wednesday: some people mean in two days and some in nine.
    const [soon, later] = days as [CivilDay, CivilDay];
    const sunday = addDays(local, (7 - weekdayOf(local)) % 7);
    if (compare(soon, sunday) <= 0)
      return ask(
        `${spokenDate(soon)}, or ${spokenDate(later)}?`,
        when.clock
          ? { clock: when.clock, ...(period ? { period } : {}) }
          : period
            ? { period }
            : {},
      );
  }
  const spokenFace = `${face.hour}${face.minute ? `:${String(face.minute).padStart(2, "0")}` : ""}`;
  const isToday = (each: CivilDay) => compare(each, local) === 0;
  for (const each of days.filter(isRealDay)) {
    if (compare(each, local) < 0) continue;
    if (hours.length === 2) {
      if (isToday(each)) {
        const wall = local.hour * 60 + local.minute;
        const ahead = hours.filter((hour) => hour * 60 + face.minute > wall);
        if (ahead.length === 0) continue;
        if (ahead.length === 2 && local.hour < 5)
          return ask(`${spokenFace} in the morning, or in the afternoon?`);
        hours = ahead.slice(0, 1);
      } else {
        // Nobody means 3 at night or 9 in the evening without saying so. 6 and 7 could be either.
        const usual = face.hour === 12 || face.hour < 6 ? 1 : face.hour > 7 ? 0 : null;
        if (usual === null) return ask(`${spokenFace} in the morning, or in the evening?`);
        hours = [hours[usual]!];
      }
    }
    const hour = hours[0]!;
    const time = { ...each, hour, minute: face.minute };
    const instants = instantsOf(time, timeZone);
    const { clock: _, period: __, ...rest } = when;
    if (instants.length === 0)
      return ask(
        `The clocks go forward then, so ${spokenClock(time)} doesn't exist that day. What time instead?`,
        { ...rest, day: dateOf(each) },
      );
    if (instants.at(-1)! <= now) {
      hours = midnight ? [0] : hoursOf(face, period);
      continue;
    }
    if (instants.length > 1)
      return ask(
        `The clocks go back then, so ${spokenClock(time)} happens twice. What time instead?`,
        { ...rest, day: dateOf(each) },
      );
    return done(instants[0]!);
  }
  const passed = `${hours.length === 1 ? spokenClock({ hour: hours[0]!, minute: face.minute }) : spokenFace} has already passed`;
  return !day || days.some(isToday)
    ? ask(`${passed} today. Should I make it tomorrow?`, when, { ...when, day: { in: 1 } })
    : ask("That day has already passed. When should it be?", { clock: face });
};
const spokenDate = (day: CivilDay) =>
  `${WEEKDAY_NAMES[weekdayOf(day)]}, ${MONTH_NAMES[day.month - 1]} ${day.day}`;
const dateOf = ({ year, month, day }: CivilDay): Day => ({ date: day, month, year });

const POLITE = String.raw`(?:(?:hey|hi|ok|okay|so|well|and|also|then|please|director|um|uh|yes|yeah|actually|can you|could you|would you|will you|i need you to|i want you to|i'd like you to)[\s,.]+)*`;
const HEAD = new RegExp(
  String.raw`${POLITE}(?:(remind me)|(?:set|create|add|make|give me|put in)(?: up)?(?: me)? (?:an?|another|one more) reminder(?: for me)?|(?:don't|do not) let me forget)(?=[\s,.:?!]|$)[\s,:]*(?:for (?!me\b))?`,
  "iy",
);
/**
 * What may come after "a reminder". Anything else is work: "a reminder email", "a reminder for the
 * team to ship it", "a reminder to the calendar page".
 */
const GOES_ON =
  /^[\s,]*(?:$|about\s|to (?!(?:the|an?|my|our|your|his|her|their|its|this|that|these|those|all|each|every)\s))/i;
/** "A reminder for 3 to call Sam" means the hour. "A reminder for 3 people" does not. */
const FOR_HOUR = new RegExp(
  String.raw`^(?=${HOUR}(?:\s+(?:to|about|that|today|tomorrow|tonight|on)\b|\s*,|$))`,
  "i",
);
const START = new RegExp(POLITE, "iy");
const LIST = new RegExp(
  String.raw`^${POLITE}(?:(?:what|which|how many)(?: are|'s| is|'re)?(?: all)?(?: of)? ?(?:my |the )?(?:\w+ )?reminders?(?: do i have| are there| have i(?: got)?| did i set| are (?:set|coming up|left))?|(?:list|show(?: me)?|read(?: me)?|tell me|check|go over)(?: all)?(?: of)?(?: my| the)?(?: \w+)? reminders|(?:do i have|have i got|are there|any)(?: any)?(?: \w+)? reminders?)(?: (?:set|left|today|tomorrow|coming up|right now|for me))*$`,
  "i",
);
/** "By Friday to pay": a time was meant, but not one that can be kept. */
const UNREAD_TIME =
  /^[\s,]*(?:by|before|after|around|in|at|on|next|this) (?:(?!\b(?:what|which|who|how|when|where|why|whether|if)\b).)*? to (\S.*)$/i;
const CANCEL = new RegExp(
  String.raw`^${POLITE}(?:cancel|delete|remove|drop|forget|scrap|clear|erase|get rid of)\s+(.*?)\breminder(s)?\b(?=$|\s+(?:to|about|for|that|at|on|in|of|from|i|you|today|tomorrow|tonight)\b)(.*)$`,
  "i",
);
const ON_THE_BOARD =
  /^\s*(?:to|on|onto|in) (?:the|my|our) board\b|\b(?:to|on|onto) (?:the|my|our) board$/i;
const NOT_AFTER_ALL = new RegExp(
  String.raw`^${POLITE}(?:don't|do not|you don't have to|no need to|never mind,? (?:don't )?)\s*remind me\s+(?:to|about|that|of)\s+(.+)$`,
  "i",
);
const tidy = (text: string) =>
  text
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(?:[\s,]+(?:please|thanks|thank you))?[.?!\s]*$/i, "")
    // The full stop of a closing "a.m." belongs to it.
    .replace(/\b([ap])\.m$/i, "$1.m.");
/** The person's own words, less the punctuation around them. */
const own = (text: string) => text.replace(/^[\s,:;.-]+|[\s,;:]+$/g, "");
const splitWhen = (text: string): { readonly when: When; readonly rest: string } => {
  for (const start of wordStarts(text)) {
    const found = whenAt(text, start);
    if (found)
      return { when: found.when, rest: `${text.slice(0, start)} ${text.slice(found.end)}` };
  }
  return { when: {}, rest: text };
};
const isEmpty = (when: When) => Object.keys(when).length === 0;

/**
 * What a sentence asks about reminders, or null when it is about something else, such as "remind me
 * what we decided". `timeZone` is the one the person's device reports.
 */
export const readReminder = (
  sentence: string,
  now: number,
  timeZone: string | undefined,
): ReminderRequest | null => {
  const text = tidy(sentence);
  if (LIST.test(text)) return { kind: "list" };
  const cancel = CANCEL.exec(text);
  // "Cancel the outcome about reminders" is about an outcome.
  if (cancel && !/\b(?:about|to|for|with|called|named)\b/i.test(cancel[1]!)) {
    const [, before = "", plural, after = ""] = cancel;
    const { when, rest } = splitWhen(`${before} ${after}`);
    const about = rest.replace(
      /\b(?:all|every|both|of|my|the|that|this|those|these|to|about|for|a|one|set)\b/gi,
      " ",
    );
    const words = about.replace(/\s+/g, " ").trim();
    const all = (plural !== undefined || /\bevery\b/i.test(before)) && !words && isEmpty(when);
    return { kind: "cancel", all, about: words, when };
  }
  const not = NOT_AFTER_ALL.exec(text);
  if (not) {
    const { when, rest } = splitWhen(not[1]!);
    return { kind: "cancel", all: false, about: rest.trim(), when };
  }

  START.lastIndex = 0;
  START.exec(text);
  const first = whenAt(text, START.lastIndex);
  const gap = /[\s,]*/y;
  gap.lastIndex = first?.end ?? 0;
  gap.exec(text);
  HEAD.lastIndex = gap.lastIndex;
  const head = HEAD.exec(text);
  if (!head) return null;
  const remindMe = head[1] !== undefined;
  const after = text.slice(HEAD.lastIndex);
  const rest = /\bfor\s$/i.test(head[0]) ? after.replace(FOR_HOUR, "at ") : after;
  // "Add a reminder to the board to call John" is one more thing on the board.
  if (!remindMe && ON_THE_BOARD.test(rest)) return null;
  const lead = first ?? whenAt(rest, 0);
  const forMe = /\bfor me[\s,]*$/i.test(head[0]);
  const timed =
    (lead !== null && lead !== first) ||
    (UNREAD_TIME.test(rest) && /^[\s,]*(?:by|before|after|around|next|this) /i.test(rest));
  if (/\breminder\b/i.test(head[0]) && !forMe && !timed && !GOES_ON.test(rest)) return null;
  const body = first ? rest : rest.slice(lead?.end ?? 0);
  const link = /^[\s,]*(to|that|about|of)(?:\s+|$)/i.exec(body);
  const limit = lead ? null : UNREAD_TIME.exec(body);
  if (limit) return resolve(own(limit[1]!), {}, now, timeZone);
  if (!link && remindMe && own(body) !== "") {
    // "Remind me what we decided", "remind me again": a question about the past.
    if (!lead || /^[\s,]*(?:what|which|who|how|if|when|where|why|whether)\b/i.test(body))
      return null;
  }
  let words = body.slice(link?.[0].length ?? 0);
  let when = lead?.when ?? {};
  // Once a clock time was said up front, everything after it is what to remind about. A fact, as in
  // "that the shop closes at 5", keeps its own time too.
  const settled = when.clock !== undefined || when.minutes !== undefined;
  if (!settled && link?.[1]?.toLowerCase() !== "that") {
    const tail = whenAtEnd(words);
    if (tail) {
      words = words.slice(0, tail.start);
      when = join(when, tail.when);
    }
  }
  if (remindMe && isEmpty(when) && /^(?:about|of)$/i.test(link?.[1] ?? "")) return null;
  return resolve(own(words) || null, when, now, timeZone);
};

/** Asks for a new reminder, finished or not. */
export const asksToRemind = (sentence: string, now: number, timeZone: string | undefined) => {
  const kind = readReminder(sentence, now, timeZone)?.kind;
  return kind === "set" || kind === "question";
};

const FILLER =
  /^(?:(?:um|uh|oh|well|so|ok|okay|yes|yeah|no|sorry|let's say|say|make it|make that|how about|what about|i meant|i mean|just|maybe|for|on|do|please|director)[\s,.]+)*/i;
const YES =
  /^(?:yes|yeah|yep|yup|sure|ok|okay|right|correct|please do|do that|sounds good|that works|yes please)$/i;
const NO =
  /^(?:no|nope|never mind|nevermind|forget it|forget about it|cancel|cancel that|leave it|don't|no thanks)$/i;

/** Who an answer was said to, and whether it already means something else on this call. */
export interface SaidHow {
  /** The words began with the Director's name. */
  readonly addressed: boolean;
  /** It is a change, a question or an order the Director knows without any reminder. */
  readonly claimed: boolean;
}

/**
 * The answer to the question a reminder is waiting on. Null when it answers something else, so the
 * words can go where they belong; "dropped" when the person no longer wants it.
 */
export const continueReminder = (
  pending: PendingReminder,
  answer: string,
  now: number,
  timeZone: string | undefined,
  { addressed, claimed }: SaidHow,
): ReadReminder | "dropped" | null => {
  const text = tidy(answer);
  if (NO.test(text)) return "dropped";
  if (pending.offer && YES.test(text)) return resolve(pending.text, pending.offer, now, timeZone);
  const said = text.replace(FILLER, "");
  if (pending.text === null) {
    // The time was fine, so what comes now is the reminder itself, unless it is plainly not. Almost
    // any words could be one, so others in the room have to say it as an answer: "to call Ada".
    if (claimed || (!addressed && !/^(?:to|about|that)\s/i.test(said))) return null;
    if (!said || YES.test(text) || /\?\s*$/.test(answer)) return null;
    if (
      /^(?:what|which|who|how|when|where|why|is|are|do|does|did|can|could|open|show)\b/i.test(said)
    )
      return null;
    const again = resolve(
      own(said.replace(/^(?:to|about|that)\s+/i, "")),
      pending.when,
      pending.saidAt,
      timeZone,
    );
    return again.kind === "set" && again.dueAt - now < SOONEST_MS
      ? question(
          `That time ${again.dueAt <= now ? "has just passed" : "is less than a minute away now"}. When should I remind you?`,
          again.text,
          {},
          now,
        )
      : again;
  }
  const bare = /^(?:in the |at )?(morning|afternoon|evening|night|am|pm|a\.m\.|p\.m\.)$/i.exec(
    said,
  )?.[1];
  const found = bare
    ? { when: { period: bare.replaceAll(".", "").toLowerCase() as Period }, end: said.length }
    : [said, `at ${said}`, `in ${said}`]
        .map((words) => ({ words, found: whenAt(words, 0) }))
        .find(({ words, found: each }) => each?.end === words.length)?.found;
  if (!found) return null;
  const { when } = found;
  if (when.minutes !== undefined) return resolve(pending.text, when, now, timeZone);
  const { clock: face, period, minutes: _, clash: __, repeats: ___, ...before } = pending.when;
  const next: When = {
    ...before,
    // A new time of day replaces the old one, and one said alone decides which 6 o'clock is meant.
    ...(when.clock ? {} : face ? { clock: when.period ? { ...face, half: null } : face } : {}),
    ...(period && !when.period && !(when.clock?.half ?? when.clock?.exact) ? { period } : {}),
    ...when,
  };
  return resolve(pending.text, next, now, timeZone);
};

/** Whether a reminder due then is one that words such as "my 3 o'clock" can mean. */
export const isDueWhen = (
  when: When,
  dueAt: number,
  now: number,
  timeZone: string | undefined,
): boolean => {
  if (isEmpty(when)) return true;
  if (!isAreaZone(timeZone) || when.minutes !== undefined) return false;
  const due = civilAt(dueAt, timeZone);
  const { clock: face, day, period } = when;
  if (day && !daysOf(day, civilAt(now, timeZone)).some((each) => compare(each, due) === 0))
    return false;
  return !face || (face.minute === due.minute && hoursOf(face, period).includes(due.hour));
};

const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`;

/** `in 20 minutes, at 3:20 PM`, `tomorrow at 9 AM`: said back so a wrong time is heard at once. */
export const spokenDue = (dueAt: number, now: number, timeZone: string | undefined): string => {
  const known = isAreaZone(timeZone);
  const at = known ? spokenWhen(dueAt, now, timeZone) : null;
  const minutes = Math.round((dueAt - now) / 60_000);
  if (minutes < 0) return at ?? "earlier";
  if (at && minutes >= 180) return at;
  const hours = Math.floor(minutes / 60);
  const left = [
    ...(hours ? [plural(hours, "hour")] : []),
    ...(minutes % 60 ? [plural(minutes % 60, "minute")] : []),
  ].join(" and ");
  const soon = minutes < 1 ? "in less than a minute" : `in ${left}`;
  return at ? `${soon}, ${at.replace(/^today /, "")}` : soon;
};
