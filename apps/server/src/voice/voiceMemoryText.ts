import * as DateTime from "effect/DateTime";

import { civilAt, isTimeZone } from "./voiceCivilTime.ts";

/**
 * Text helpers shared by the Director's call memory and lookups: what must never be stored or
 * read out, how notes are matched, and how a date is spoken. Everything here is pure.
 */

const ownZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
/** Days and clock times follow the device on the call. This server's zone stands in for none. */
export const zoneOf = (timeZone: string | undefined): string =>
  isTimeZone(timeZone) ? timeZone : isTimeZone(ownZone) ? ownZone : "UTC";

const TOKEN_SHAPES: ReadonlyArray<RegExp> = [
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\b(?:sk|rk|pk)[-_][A-Za-z0-9_-]{12,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._-]{16,}/i,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i,
];
const SECRET_NAME =
  "(?:password|passcode|passphrase|pass ?word|pin(?: (?:code|number))?|api[ _-]?key|secret(?:[ _-]?key)?|access[ _-]?key|private key|(?:access |auth |api )?token|security code|cvv|verification code|one[- ]time code|login code|2fa code|social security(?: number)?|ssn|routing number|account number|card number)";
/** "the password is hunter2", "PIN: 4471", "API_KEY=..." */
const NAMED_SECRET = new RegExp(
  `\\b${SECRET_NAME}\\b[^.?!\\n]{0,40}?(?:\\b(?:is|are|was|were|equals)\\b|[:=])\\s*["'\`]?[^\\s"'\`]`,
  "i",
);
/** "use password hunter22 for the portal" */
const NAMED_VALUE = new RegExp(`\\b${SECRET_NAME}\\b\\s+(?=\\S*\\d)\\S{4,}`, "i");
const SSN = /\b\d{3}-\d{2}-\d{4}\b/;
const LONG_NUMBER = /\b\d(?:[ -]?\d){12,18}\b/;
const DIGIT_WORDS = /\b(?:(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)\b[\s,-]*){6,}/i;
/** "sign in as sam with pass bluebird" */
const NAMED_PASS =
  /\b(?:with|using|user \S+(?: and)?) pass\b[ :=]+(?!(?:from|marks?|rates?|through|along|over|that|this|which)\b)[^\s.,;]{4,}/i;
/** "the x-api-key header was 9f2c...", "authorization header: ..." */
const HEADER_VALUE =
  /\b(?:x-[a-z-]*(?:key|token|auth|secret)[a-z-]*|(?:authorization|cookie)(?= headers?\b|\s*[:=]))[^\n]{0,24}?(?:\b(?:is|was|of)\b|[:=])\s*\S{4,}/i;
const LONG_HEX = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{32,}\b/i;
/** "the gate code is 4471", "code: 90210" */
const SPOKEN_CODE = /\bcodes?\b\D{0,24}\d{3,}/i;
const OPAQUE =
  /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{20,}\b/;

/** Spoken or written credentials. A false alarm only costs one note, so this errs on the wide side. */
export const containsSecret = (text: string): boolean =>
  TOKEN_SHAPES.some((shape) => shape.test(text)) ||
  NAMED_SECRET.test(text) ||
  NAMED_VALUE.test(text) ||
  SSN.test(text) ||
  LONG_NUMBER.test(text) ||
  DIGIT_WORDS.test(text) ||
  SPOKEN_CODE.test(text) ||
  NAMED_PASS.test(text) ||
  HEADER_VALUE.test(text) ||
  LONG_HEX.test(text) ||
  OPAQUE.test(text);

/** A variable's name (`$API_KEY`, `process.env.X`) is not its value. */
const WRITTEN_SECRET = new RegExp(
  `\\b${SECRET_NAME}\\b[^\\n]{0,20}?(?:\\bis\\b|[:=|])[\\s*"'\`|]*(?![$]|process[.]|[a-z][a-z0-9]*_)(?=[^\\s"'\`|]*[A-Za-z])(?=[^\\s"'\`|]*[\\d!@#$%^&?])[^\\s"'\`|]{6,}`,
  "i",
);
/**
 * A page that holds a real credential, as opposed to one that talks about them. Narrower than
 * `containsSecret`, which every line read out must also pass, so a document id does not hide a page.
 */
export const containsWrittenSecret = (text: string): boolean =>
  TOKEN_SHAPES.some((shape) => shape.test(text)) || SSN.test(text) || WRITTEN_SECRET.test(text);
export const withoutSecretLines = (text: string): string =>
  text
    .split("\n")
    .filter((line) => !containsSecret(line))
    .join("\n");

/** One line of plain speech: no markup, no links, cut at a word. */
export const plainSpeech = (text: string, max: number): string => {
  const flat = text
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\bhttps?:\/\/\S+/gi, "a link")
    .replace(/<[^>\n]*>/g, " ")
    .replace(/^\s*(?:#{1,6}|[-*+>]|\d+[.)])\s+/gm, "")
    .replace(/[*_`|<>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const sentence = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
  if (sentence > max * 0.5) return cut.slice(0, sentence + 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max * 0.5)).trimEnd()}…`;
};

/**
 * Wraps text somebody else may have written before a model sees it. The markers cannot be closed
 * from inside, and callers never give such a prompt a way to act.
 */
export const untrustedBlock = (tag: string, text: string): string =>
  `<${tag}>\n${text.replaceAll("<", "‹").replaceAll(">", "›")}\n</${tag}>`;

const STOP = new Set(
  "a about after all also am an and any are around as at be been before but by can could did do does for from get give go had has have he her his how i if in into is it its just let like me my no not now of on one or our out over please say said she should so some than that the their them then there these they thing things this those to too up us was we were what when where which who why will with would you your director".split(
    " ",
  ),
);
const stem = (word: string) =>
  word.length > 4 ? word.replace(/(?:ings?|ed|ies|es|s|e|y)$/, "") : word.replace(/s$/, "");

/** The meaning-carrying words of a phrase, lightly stemmed so "prices" meets "pricing". */
export const contentWords = (text: string): ReadonlyArray<string> => [
  ...new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
      .filter((word) => word.length > 1 && !STOP.has(word))
      .map(stem),
  ),
];

/** Words that turn up in any talk about work, so sharing one says nothing about the subject. */
const COMMON = new Set(
  contentWords(
    "actually add again always anyone anything app back bad best better big bit board busy call change check client close come day days decide decided different do doing done each early easy end evening every everyone everything far fast fine finish finished first fix good great hard hear hello help hey hi idea important issue item job keep kind know last late later left list little long look looking lot main make many matter maybe mean minute moment month more morning most move much need never new next nice night nothing ok okay old only open other page part people person place plan point prefer prefers problem project put question quick quickly quite ready real really right run running same see send set short show sit site small someone something soon sort start started status still stop stuff sure take talk task team tell thank thanks think time today tomorrow tonight try two update use used very wait waiting want way website week weeks well while whole work worked working worry wrong yes yesterday yet",
  ),
);
/** The words of a phrase that name what it is about. */
export const subjectWords = (text: string): ReadonlyArray<string> =>
  contentWords(text).filter((word) => !COMMON.has(word));

/** The share of `wanted` words that `text` also contains, 0 to 1. */
export const overlap = (wanted: ReadonlyArray<string>, text: string): number => {
  if (wanted.length === 0) return 0;
  const present = new Set(contentWords(text));
  return wanted.filter((word) => present.has(word)).length / wanted.length;
};

/**
 * Whether `text` is about a named topic, strictly enough to delete it. "The studio banner" is not a
 * note that only shares "studio": one or two words must all be there, and two thirds of more.
 */
export const isAbout = (topic: ReadonlyArray<string>, text: string): boolean =>
  topic.length > 0 && overlap(topic, text) >= (topic.length <= 2 ? 1 : 0.66);

/** The calendar day in `timeZone` as `YYYY-MM-DD`; these compare correctly as text. */
export const dayKey = (at: number, timeZone?: string): string => {
  const { year, month, day } = civilAt(at, zoneOf(timeZone));
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
};
export const shiftDay = (key: string, days: number): string => {
  return DateTime.formatIsoDateUtc(DateTime.add(DateTime.makeUnsafe(key), { days }));
};
export const weekday = (key: string): number =>
  DateTime.toPartsUtc(DateTime.makeUnsafe(key)).weekDay;

export const longDate = (key: string, withYear: boolean) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "long",
    month: "long",
    day: "numeric",
    ...(withYear ? { year: "numeric" as const } : {}),
  }).format(Date.parse(key));

/** "Eastern Time", "United Kingdom Time": how people say which clock is meant. */
export const zoneName = (at: number, timeZone?: string): string => {
  const zone = zoneOf(timeZone);
  const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longGeneric" })
    .formatToParts(at)
    .find((part) => part.type === "timeZoneName")?.value;
  return !name || /^GMT(?:[+-]00:00)?$/.test(name) ? "UTC" : name;
};

/** "Thursday, December 24, 2026, 8:47 AM Eastern Time", as the clock in `timeZone` shows it. */
export const clockNow = (now: number, timeZone?: string): string =>
  `${longDate(dayKey(now, timeZone), true)}, ${new Intl.DateTimeFormat("en-US", {
    timeZone: zoneOf(timeZone),
    hour: "numeric",
    minute: "2-digit",
  })
    .format(now)
    .replace(/\s+/g, " ")} ${zoneName(now, timeZone)}`;

/** "today", "yesterday", or "on Monday, December 21". */
export const spokenDay = (at: number, now: number, timeZone?: string): string => {
  const key = dayKey(at, timeZone);
  const today = dayKey(now, timeZone);
  if (key === today) return "today";
  if (key === shiftDay(today, -1)) return "yesterday";
  return `on ${longDate(key, key.slice(0, 4) !== today.slice(0, 4))}`;
};

export interface DayRange {
  readonly from: string;
  readonly to: string;
  readonly label: string;
  /** Where those days were counted, so whoever compares with them counts the same way. */
  readonly timeZone?: string | undefined;
}
export const WEEKDAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];
const WHEN =
  /\b(?:(?:from|on|in|during|back) )?(today|yesterday|this morning|this week|last week|this month|last month|(?:last )?(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday))(?:'s)?\b/;

/** Pulls a day or range out of a cleaned request and returns what is left of it. */
export const parseWhen = (
  words: string,
  now: number,
  timeZone?: string,
): { readonly range: DayRange | null; readonly rest: string } => {
  const match = WHEN.exec(words);
  if (!match) return { range: null, rest: words };
  const rest = `${words.slice(0, match.index)} ${words.slice(match.index + match[0].length)}`
    .replace(/\s+/g, " ")
    .trim();
  const today = dayKey(now, timeZone);
  const name = match[1]!;
  const monday = shiftDay(today, -((weekday(today) + 6) % 7));
  const range = ((): DayRange => {
    switch (name) {
      case "today":
      case "this morning":
        return { from: today, to: today, label: "today" };
      case "yesterday": {
        const day = shiftDay(today, -1);
        return { from: day, to: day, label: "yesterday" };
      }
      case "this week":
        return { from: monday, to: today, label: "this week" };
      case "last week":
        return { from: shiftDay(monday, -7), to: shiftDay(monday, -1), label: "last week" };
      case "this month":
        return { from: `${today.slice(0, 7)}-01`, to: today, label: "this month" };
      case "last month": {
        const end = shiftDay(`${today.slice(0, 7)}-01`, -1);
        return { from: `${end.slice(0, 7)}-01`, to: end, label: "last month" };
      }
      default: {
        const wanted = WEEKDAYS.indexOf(name.replace("last ", ""));
        const back = (weekday(today) - wanted + 7) % 7 || 7;
        const day = shiftDay(today, -back);
        return { from: day, to: day, label: `on ${longDate(day, false)}` };
      }
    }
  })();
  return { range: timeZone === undefined ? range : { ...range, timeZone }, rest };
};
