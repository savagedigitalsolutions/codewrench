import * as Schema from "effect/Schema";

import { checkedAt } from "../director/DirectorDigest.ts";
import { clean } from "./voiceDirectorChanges.ts";
import {
  containsSecret,
  contentWords,
  dayKey,
  shiftDay,
  weekday,
  type DayRange,
} from "./voiceMemoryText.ts";
import { spokenTitle } from "./voiceSpokenOrders.ts";
import { NAME_GAP, type SaidSpan, type Span } from "./voiceSpokenTime.ts";

/** The runner refreshes every 15 minutes; past this the figures are not quoted at all. */
const MAX_AGE_MS = 45 * 60_000;
const MAX_FIGURES = 24;
const MAX_SPOKEN = 6;

/** Names come from a file someone else writes, so they are short plain words that mean something. */
export const PlainName = Schema.String.check(
  Schema.isPattern(/^[\p{L}\p{N}][\p{L}\p{M}\p{N} &'’/%+-]{0,39}$/u),
  Schema.makeFilter((name: string) => contentWords(name).length > 0 && spokenForm(name) !== ""),
);
const PERIOD =
  /^\d{4}(?:-(?:Q[1-4]|W(?:0[1-9]|[1-4]\d|5[0-3])|(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?))?$/;
/** "2027-02-30" and a 53rd week the year doesn't have look right, but they never come round. */
const isRealPeriod = (period: string): boolean => {
  if (/^\d{4}-\d\d-\d\d$/.test(period)) {
    return !Number.isNaN(Date.parse(period)) && shiftDay(period, 0) === period;
  }
  if (!period.endsWith("-W53")) return true;
  // A year has 53 weeks when it starts or ends on a Thursday.
  const year = period.slice(0, 4);
  return [`${year}-01-01`, `${year}-12-31`].some((day) => weekday(day) === 4);
};

/** One number the business wants to hear on a call, under the names people say for it. */
const NamedFigure = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,39}$/)),
  name: PlainName,
  also: Schema.optionalKey(Schema.Array(PlainName).check(Schema.isMaxLength(12))),
  unit: Schema.Literals(["count", "percent", "money"]),
  /** Three letters such as USD, for money only. */
  currency: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/))),
  value: Schema.NullOr(Schema.Finite),
  /** An amount to reach. One to stay under would be read out the wrong way round. */
  target: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  /** 2027, 2027-Q1, 2027-03, 2027-W10 or 2027-03-09. Null is how things stand right now. */
  period: Schema.NullOr(
    Schema.String.check(Schema.isPattern(PERIOD), Schema.makeFilter(isRealPeriod)),
  ),
  checkedAt,
  /** The source doesn't trust it yet, so it is not read out. */
  withheld: Schema.Boolean,
}).check(
  Schema.makeFilter((figure) => (figure.unit === "money") === (figure.currency !== undefined)),
);
export type NamedFigure = typeof NamedFigure.Type;
export const NamedFigures = Schema.Array(NamedFigure).check(
  Schema.isMaxLength(MAX_FIGURES),
  Schema.makeFilter(
    (figures: ReadonlyArray<{ readonly id: string }>) =>
      new Set(figures.map(({ id }) => id)).size === figures.length,
  ),
);

/** A question about figures the saved file names itself. */
export interface NamedAsk {
  readonly kind: "named";
  /** Ids from the file. Empty asks for all of them. */
  readonly only: ReadonlyArray<string>;
  /** Asks how far off the target is. */
  readonly target: boolean;
  /** Asks about a time none of them covers. */
  readonly otherTime: boolean;
  /** Asks who, where from or which kind; only totals are known. */
  readonly split: boolean;
}

export const number = (value: number) =>
  new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(value);
export const counted = (count: number, one: string, many = `${one}s`) =>
  `${number(count)} ${count === 1 ? one : many}`;
const ageOf = (stamp: string, now: number) => Math.max(0, now - Date.parse(stamp));
export const isFresh = (stamp: string, now: number) =>
  Date.parse(stamp) <= now + 60_000 && ageOf(stamp, now) <= MAX_AGE_MS;
export const asOf = (stamp: string, now: number) => {
  const minutes = Math.round(ageOf(stamp, now) / 60_000);
  return minutes < 1 ? "as of just now" : `as of ${counted(minutes, "minute")} ago`;
};
export const cannotSee = (what: string, stamp: string | undefined) =>
  `I can't see ${what} right now.${stamp ? " What I have is too old to quote." : ""}`;
export const listed = (names: ReadonlyArray<string>, joint = "or") =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} ${joint} ${names.at(-1)}`;

const spanOf = (period: string): Span =>
  period.includes("Q")
    ? "quarter"
    : period.includes("W")
      ? "week"
      : period.length === 4
        ? "year"
        : period.length === 7
          ? "month"
          : "day";
const daysOf = (period: string): DayRange => {
  const year = period.slice(0, 4);
  const endOf = (month: string) =>
    // The 28th plus four days is always in the next month.
    shiftDay(`${shiftDay(`${year}-${month}-28`, 4).slice(0, 7)}-01`, -1);
  switch (spanOf(period)) {
    case "year":
      return { from: `${year}-01-01`, to: `${year}-12-31`, label: "" };
    case "quarter": {
      const last = Number(period.slice(6)) * 3;
      const from = `${year}-${String(last - 2).padStart(2, "0")}-01`;
      return { from, to: endOf(String(last).padStart(2, "0")), label: "" };
    }
    case "month":
      return { from: `${period}-01`, to: endOf(period.slice(5)), label: "" };
    case "week": {
      // The fourth of January is always in the first week, and weeks start on Monday.
      const fourth = `${year}-01-04`;
      const from = shiftDay(
        fourth,
        7 * (Number(period.slice(6)) - 1) - ((weekday(fourth) + 6) % 7),
      );
      return { from, to: shiftDay(from, 6), label: "" };
    }
    case "day":
      return { from: period, to: period, label: "" };
  }
};

/** Speech and names in one form, so "Café & Bar" is heard as "cafe and bar". */
export const spokenForm = (text: string) =>
  clean(
    text.normalize("NFKD").replace(/\p{M}/gu, "").replace(/&/g, " and ").replace(/%/g, " percent "),
  );

/** "New" is not one of the news. */
const ONE_FORM = new Set(["news", "status", "progress", "series", "business"]);
/** Either number of a word, since "how many invoice" and "invoices" ask for the same thing. */
const eitherNumber = (word: string) =>
  word.length < 3 || ONE_FORM.has(word)
    ? word
    : word.endsWith("ies")
      ? `${word.slice(0, -3)}(?:y|ies)`
      : /[^aeiou]y$/.test(word)
        ? `${word.slice(0, -1)}(?:y|ies)`
        : /[^s]s$/.test(word)
          ? `${word}?`
          : `${word}(?:s|es)?`;
const phraseOf = (name: string) =>
  new RegExp(
    `(?<![a-z0-9'])${spokenForm(name).split(" ").map(eitherNumber).join(" ")}(?![a-z0-9'])`,
  );

/** Words for work on the board, or about anything at all. A figure can be called one of them too. */
const EVERYDAY =
  /^(?:(?:agent|answer|approval|board|call|change|decision|email|goal|idea|issue|item|job|lane|message|note|order|plan|problem|project|question|reminder|report|request|result|review|run|schedule|session|step|summary|task|thing|thread|time|update|work)s?|new|news|status|state|progress|business|open|done|today|day|week|month|waiting|blocked|running|finished|failed|next|latest)$/;
/** "Who leads this" and "what leads to that" are not about leads. */
const LEADS =
  /\b(?:who|what|which|that|it|this) leads\b(?! (?:do|did|have) we\b)|\bleads (?:to|on|the|this|that)\b/;
/**
 * Whether a name was only an ordinary word this time. "What's the status?" is not about a figure
 * called Status, nor "who is the lead?" about one called Leads. Asking for a number always is.
 */
const saidInPassing = (words: string, heard: string, name: string) =>
  EVERYDAY.test(heard) ||
  (heard === "leads"
    ? LEADS.test(words)
    : !heard.includes(" ") && spokenForm(name) === `${heard}s`);

/**
 * The figures whose names were said, the longest names first, and the words without them.
 * `counting` is whether the question asks for a number.
 */
export const namesSaid = (
  words: string,
  figures: ReadonlyArray<NamedFigure>,
  counting: boolean,
) => {
  const names = figures
    .flatMap((figure) => [figure.name, ...(figure.also ?? [])].map((name) => ({ figure, name })))
    .toSorted((a, b) => b.name.length - a.name.length);
  const said: string[] = [];
  const found = new Set<NamedFigure>();
  let rest = words;
  /** The same words with a mark where each name was, for reading the time that was said. */
  let timed = words;
  for (const [phrase, called] of new Map(names.map(({ name }) => [phraseOf(name).source, name]))) {
    const heard = new RegExp(phrase).exec(rest);
    if (!heard || (!counting && saidInPassing(words, heard[0], called))) continue;
    said.push(heard[0]);
    for (const { figure, name } of names) if (phraseOf(name).source === phrase) found.add(figure);
    rest = rest.replace(new RegExp(phrase, "g"), " ").replace(/\s+/g, " ").trim();
    timed = timed.replace(new RegExp(phrase, "g"), NAME_GAP);
  }
  return { found: figures.filter((figure) => found.has(figure)), said, rest, timed };
};

/** The ones for the time asked about. With none of those, all of them, and it is another time. */
export const forSpan = (figures: ReadonlyArray<NamedFigure>, span: SaidSpan) => {
  const fitting =
    span === null
      ? figures
      : // How things stand now is also how they stand today.
        figures.filter(({ period }) => (period === null ? "day" : spanOf(period)) === span);
  return fitting.length > 0
    ? { only: fitting.map(({ id }) => id), otherTime: false }
    : { only: figures.map(({ id }) => id), otherTime: true };
};
/** The same figures as before, for the time a short question after them names. */
export const nextSpan = (
  figures: ReadonlyArray<NamedFigure>,
  only: ReadonlyArray<string>,
  span: SaidSpan,
) => {
  const before = new Set(figures.filter(({ id }) => only.includes(id)).map(({ name }) => name));
  return forSpan(
    only.length === 0 ? figures : figures.filter(({ name }) => before.has(name)),
    span,
  );
};
export const hasSpan = (figures: ReadonlyArray<NamedFigure>, span: SaidSpan) =>
  figures.some(({ period }) => period !== null && spanOf(period) === span);

const money = (value: number, currency: string) => {
  const whole = Math.round(value);
  const said = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    // Only a dollar sign is sure to be read out right.
    currencyDisplay: currency === "USD" ? "symbol" : "name",
    maximumFractionDigits: 0,
  }).format(Math.abs(whole));
  return `${whole < 0 ? "minus " : ""}${said}`;
};
const amountOf = ({ unit, currency }: NamedFigure, value: number) =>
  unit === "money"
    ? money(value, currency!)
    : `${value < 0 ? "minus " : ""}${number(Math.abs(value))}${unit === "percent" ? "%" : ""}`;

const nameOf = ({ name }: NamedFigure) => {
  const said = containsSecret(name) ? "untitled" : spokenTitle(name, 40);
  return said === "untitled" ? "a figure without a clear name" : said;
};
const capital = (text: string) => `${text[0]!.toUpperCase()}${text.slice(1)}`;
const isUnseen = ({ value, withheld }: NamedFigure) => withheld || value === null;
/** Recent, and about a stretch of time that is still running where the caller is. */
const isCurrent = ({ checkedAt: stamp, period }: NamedFigure, now: number, today: string) => {
  if (!isFresh(stamp, now)) return false;
  if (period === null) return true;
  const { from, to } = daysOf(period);
  return from <= today && today <= to;
};
const picked = (ask: NamedAsk, figures: ReadonlyArray<NamedFigure>) =>
  ask.only.length === 0 ? figures : figures.filter(({ id }) => ask.only.includes(id));

const line = (figure: NamedFigure, target: boolean): string => {
  const { value, target: goal = null, unit } = figure;
  if (value === null || figure.withheld) return `I can't see ${nameOf(figure)} right now.`;
  const said = `${capital(nameOf(figure))}: ${amountOf(figure, value)}`;
  if (goal === null) return `${said}${target ? ", with no target set" : ""}.`;
  const left = goal - value;
  const gap =
    left > 0
      ? `, so ${amountOf(figure, unit === "count" ? Math.ceil(left) : left)} to go`
      : ", so it's met";
  return `${said} against a target of ${amountOf(figure, goal)}${target ? gap : ""}.`;
};

const leadOf = (period: string | null) => {
  if (period === null) return "Right now";
  const span = spanOf(period);
  if (span === "month")
    return `${new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long" }).format(
      Date.parse(`${period}-01`),
    )} so far`;
  return span === "day" ? "Today so far" : `This ${span} so far`;
};
const spanNames = (figures: ReadonlyArray<NamedFigure>) => [
  ...new Set(
    figures.map(({ period }) => {
      if (period === null) return "how things stand now";
      const span = spanOf(period);
      return span === "day" ? "today so far" : `this ${span} so far`;
    }),
  ),
];

/** The spoken answer, in fixed sentences. An old, missing or withheld figure is never quoted. */
export const namedAnswer = (
  ask: NamedAsk,
  figures: ReadonlyArray<NamedFigure> | null,
  now: number,
  timeZone: string,
): string => {
  const today = dayKey(now, timeZone);
  const wanted = picked(ask, figures ?? []);
  if (wanted.length === 0) return cannotSee("the business numbers", undefined);
  const names = [...new Set(wanted.map(nameOf))];
  const all = names.length > 4 ? "the business numbers" : listed(names);
  const current = wanted.filter((figure) => isCurrent(figure, now, today));
  if (current.length === 0) return cannotSee(all, wanted[0]!.checkedAt);
  if (current.every(isUnseen)) return cannotSee(all, undefined);

  const spoken = current
    .toSorted((a, b) => Number(isUnseen(a)) - Number(isUnseen(b)))
    .slice(0, MAX_SPOKEN);
  const old = wanted.filter((figure) => !current.includes(figure));
  const more = current.length - spoken.length;
  const periods = [...new Set(spoken.map(({ period }) => period))];
  const limit = ask.otherTime
    ? `I don't have figures for that time, only ${listed(spanNames(current), "and")}. `
    : ask.split
      ? "I only have the totals. "
      : "";
  const only = periods.length === 1 ? periods[0]! : null;
  const daysLeft =
    ask.target && only !== null && spanOf(only) !== "day"
      ? (Date.parse(daysOf(only).to) - Date.parse(today)) / 86_400_000
      : null;
  const stamps = spoken
    .filter((figure) => !isUnseen(figure))
    .map((figure) => figure.checkedAt)
    .toSorted((a, b) => Date.parse(a) - Date.parse(b));
  const oldest = asOf(stamps[0]!, now);
  return [
    `${limit}${periods
      .map(
        (period) =>
          `${leadOf(period)}. ${spoken
            .filter((figure) => figure.period === period)
            .map((figure) => line(figure, ask.target))
            .join(" ")}`,
      )
      .join(" ")}`,
    ...(old.length === 0
      ? []
      : [`I can't see ${old.length > 4 ? "the others" : listed(old.map(nameOf))} right now.`]),
    ...(more > 0 ? [`And ${more} more you can ask for by name.`] : []),
    ...(daysLeft === null
      ? []
      : [
          daysLeft === 0
            ? `Today is the last day of the ${spanOf(only!)}.`
            : `${counted(daysLeft, "day")} left after today.`,
        ]),
    asOf(stamps.at(-1)!, now) === oldest ? `That's ${oldest}.` : `The oldest is ${oldest}.`,
  ].join(" ");
};

/** The answer above only says that the figures are old, missing or don't reach that far. */
export const namedMissing = (
  ask: NamedAsk,
  figures: ReadonlyArray<NamedFigure> | null,
  now: number,
  timeZone: string,
): boolean => {
  const today = dayKey(now, timeZone);
  return (
    ask.otherTime ||
    ask.split ||
    !picked(ask, figures ?? []).some((figure) => isCurrent(figure, now, today) && !isUnseen(figure))
  );
};

/** The figures by name, for saying what can be asked. */
export const namesOnFile = (figures: ReadonlyArray<NamedFigure>) => {
  const names = [...new Set(figures.map(nameOf))];
  const more = names.length - MAX_SPOKEN;
  return listed(more > 0 ? [...names.slice(0, MAX_SPOKEN), `${more} more`] : names, "and");
};
