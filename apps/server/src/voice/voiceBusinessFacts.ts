import { NonNegativeInt } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { checkedAt, readPrivateSnapshot } from "../director/DirectorDigest.ts";
import { civilAt, spokenClock } from "./voiceCivilTime.ts";
import type { BusinessAsk, DayPart, DaysAhead, Figure } from "./voiceBusinessAsk.ts";
import {
  containsSecret,
  contentWords,
  dayKey,
  longDate,
  shiftDay,
  zoneName,
  zoneOf,
} from "./voiceMemoryText.ts";
import {
  asOf,
  cannotSee,
  counted,
  isFresh,
  listed,
  namedAnswer,
  NamedFigures,
  namedMissing,
  namesOnFile,
  number,
  PlainName,
} from "./voiceNamedFigures.ts";
import { spokenTitle } from "./voiceSpokenOrders.ts";

const MAX_ENTRIES_SPOKEN = 4;

const amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
/** The source withholds a figure it doesn't trust yet, and then sends no value for it. */
const measure = <Value extends Schema.Top>(value: Value) =>
  Schema.Struct({
    value: Schema.NullOr(value),
    target: Schema.NullOr(amount),
    withheld: Schema.Boolean,
  });
const CalendarEntry = Schema.Struct({
  /** A date and time, or only a date when the entry lasts all day. */
  start: Schema.String,
  /** For an all-day entry this is the day after its last. */
  end: Schema.NullOr(Schema.String),
  allDay: Schema.Boolean,
  title: Schema.String,
  location: Schema.NullOr(Schema.String),
});
type CalendarEntry = typeof CalendarEntry.Type;
const civilDay = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const calendarPart = Schema.NullOr(
  Schema.Struct({ checkedAt, through: checkedAt, events: Schema.Array(CalendarEntry) }),
);
/** What the owner is called and what they talk about. Either form of the file may say, or neither. */
const spokenNames = {
  owner: Schema.optionalKey(PlainName),
  /** Companies and tools that are not connected here, so nothing else on the server knows them. */
  names: Schema.optionalKey(Schema.Array(PlainName).check(Schema.isMaxLength(24))),
};
/** The first form of the file, with the same four figures for everyone. */
const MonthFacts = Schema.Struct({
  version: Schema.Literal(1),
  month: Schema.NullOr(
    Schema.Struct({
      checkedAt,
      month: Schema.String.check(Schema.isPattern(/^\d{4}-(?:0[1-9]|1[0-2])$/)),
      bookings: measure(NonNegativeInt),
      inquiries: measure(NonNegativeInt),
      /** Net of refunds, so it can be below zero. */
      cash: measure(Schema.Finite),
      conversion: measure(amount),
    }),
  ),
  proposals: Schema.NullOr(
    Schema.Struct({
      checkedAt,
      open: NonNegativeInt,
      /** A day where the business is. Proposals expire at the end of it. */
      nextExpiry: Schema.NullOr(civilDay),
      expiringThisWeek: NonNegativeInt,
    }),
  ),
  calendar: calendarPart,
  ...spokenNames,
});
/** The form that names its own figures, so it fits any business. See docs/user/director.md. */
const NamedFacts = Schema.Struct({
  version: Schema.Literal(2),
  figures: Schema.NullOr(NamedFigures),
  proposals: Schema.NullOr(
    Schema.Struct({
      checkedAt,
      open: NonNegativeInt,
      /** The moment it expires, or only the day where the business is. */
      nextExpiry: Schema.NullOr(Schema.Union([civilDay, checkedAt])),
      expiringThisWeek: NonNegativeInt,
    }),
  ),
  calendar: calendarPart,
  ...spokenNames,
});
/** What the local runner saves for calls. Each part has its own time and can be missing alone. */
const BusinessFacts = Schema.Union([MonthFacts, NamedFacts]);
type Month = (typeof MonthFacts.Type)["month"];
export type BusinessFacts = typeof BusinessFacts.Type;
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(BusinessFacts), {
  onExcessProperty: "error",
});

/**
 * The month's figures, client proposals and calendar for a call. They are spoken in fixed sentences
 * and never given to a model, so no provider setting can carry them off this machine.
 */
export class VoiceBusinessFacts extends Context.Service<
  VoiceBusinessFacts,
  {
    /** Null when the file is missing, unreadable or not in the expected form. */
    readonly read: Effect.Effect<BusinessFacts | null>;
  }
>()("t3/voice/voiceBusinessFacts") {}

const make = Effect.gen(function* () {
  // Nothing about a failure is logged: a decode error would quote the figures.
  const read = yield* Effect.cachedWithTTL(
    Effect.promise(() =>
      readPrivateSnapshot("voice-facts.json", { maxBytes: 32_768, ownerOnly: true }),
    ).pipe(
      Effect.flatMap((raw) => (raw === null ? Effect.succeed(null) : decode(raw))),
      Effect.orElseSucceed(() => null),
    ),
    Duration.seconds(5),
  );
  return VoiceBusinessFacts.of({ read });
});

export const layer = Layer.effect(VoiceBusinessFacts, make);

const dollars = (value: number) =>
  `${Math.round(value) < 0 ? "minus " : ""}$${number(Math.abs(Math.round(value)))}`;

const FIGURE_NAMES: Readonly<Record<Figure, string>> = {
  bookings: "bookings",
  inquiries: "inquiries",
  cash: "cash collected",
  conversion: "the conversion rate",
};
const monthOf = (facts: BusinessFacts | null): Month => (facts?.version === 1 ? facts.month : null);
const figuresOf = (facts: BusinessFacts | null) => (facts?.version === 2 ? facts.figures : null);

const figureLine = (name: Figure, month: NonNullable<Month>, target: boolean): string => {
  const { value, target: goal, withheld } = month[name];
  if (withheld || value === null) return `I can't see ${FIGURE_NAMES[name]} right now.`;
  if (name === "conversion")
    return `${number(value)}% of inquiries booked${
      goal === null ? "" : `, against a target of ${number(goal)}%`
    }.`;
  const say =
    name === "cash"
      ? dollars
      : (count: number) =>
          name === "bookings" ? counted(count, "booking") : counted(count, "inquiry", "inquiries");
  const line = `${say(value)}${name === "cash" ? " collected" : ""}`;
  if (goal === null) return `${line}${target ? ", with no target set" : ""}.`;
  const aim = name === "cash" ? dollars(goal) : number(goal);
  const left = goal - value;
  const gap = !target
    ? ""
    : left > 0
      ? `, so ${name === "cash" ? dollars(left) : number(Math.ceil(left))} to go`
      : ", so it's met";
  return `${line} against a target of ${aim}${gap}.`;
};

/** On the first of a month the file can still hold the month before. */
const thisMonth = (month: Month, now: number, timeZone: string) =>
  month && isFresh(month.checkedAt, now) && month.month === dayKey(now, timeZone).slice(0, 7)
    ? month
    : null;
const figuresAsked = (ask: Extract<BusinessAsk, { kind: "figures" }>): ReadonlyArray<Figure> =>
  ask.only.length > 0 ? ask.only : ["bookings", "inquiries", "cash", "conversion"];
const noneSeen = (figures: ReadonlyArray<Figure>, month: NonNullable<Month>) =>
  figures.every((figure) => month[figure].withheld || month[figure].value === null);

const figuresAnswer = (
  ask: Extract<BusinessAsk, { kind: "figures" }>,
  latest: Month,
  now: number,
  timeZone: string,
): string => {
  const today = dayKey(now, timeZone);
  const month = thisMonth(latest, now, timeZone);
  if (!month) return cannotSee("the business numbers", latest?.checkedAt);
  const name = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long" }).format(
    Date.parse(`${month.month}-01`),
  );
  const only = figuresAsked(ask);
  if (noneSeen(only, month))
    return `I can't see ${listed(only.map((figure) => FIGURE_NAMES[figure]))} right now.`;
  const limit = ask.otherTime
    ? "I don't have figures for that time, only this month so far. "
    : ask.split
      ? "I only have the totals. "
      : "";
  const daysLeft = ask.target
    ? Number(shiftDay(`${shiftDay(`${month.month}-28`, 4).slice(0, 7)}-01`, -1).slice(8)) -
      Number(today.slice(8))
    : null;
  return [
    `${limit}${name} so far: ${only.map((figure) => figureLine(figure, month, ask.target)).join(" ")}`,
    ...(daysLeft === null
      ? []
      : [
          daysLeft === 0
            ? "Today is the last day of the month."
            : `${counted(daysLeft, "day")} left after today.`,
        ]),
    `That's ${asOf(month.checkedAt, now)}.`,
  ].join(" ");
};

const proposalsAnswer = (
  ask: Extract<BusinessAsk, { kind: "proposals" }>,
  proposals: BusinessFacts["proposals"],
  now: number,
  timeZone: string,
): string => {
  if (!proposals || !isFresh(proposals.checkedAt, now))
    return cannotSee("client proposals", proposals?.checkedAt);
  const { open, nextExpiry, expiringThisWeek } = proposals;
  const stamp = `That's ${asOf(proposals.checkedAt, now)}.`;
  if (open === 0) return `No client proposals are open. ${stamp}`;
  const today = dayKey(now, timeZone);
  const expires =
    nextExpiry !== null && nextExpiry.length > 10
      ? dayKey(Date.parse(nextExpiry), timeZone)
      : nextExpiry;
  // Where the day turns before it does at the business, that day still runs out today.
  const day = expires !== null && expires < today ? today : expires;
  const next =
    day === null
      ? "None has an expiry date."
      : `The next to expire goes ${onDay(day, now, timeZone)}.`;
  const week =
    expiringThisWeek === 0
      ? "None expires in the next 7 days."
      : `${number(expiringThisWeek)} ${expiringThisWeek === 1 ? "expires" : "expire"} in the next 7 days.`;
  return [
    ...(ask.expiryOnly
      ? []
      : [`${counted(open, "client proposal")} ${open === 1 ? "is" : "are"} open.`]),
    next,
    ...(day === null ? [] : [week]),
    stamp,
  ].join(" ");
};

const onDay = (day: string, now: number, timeZone: string): string => {
  const today = dayKey(now, timeZone);
  if (day === today) return "today";
  if (day === shiftDay(today, 1)) return "tomorrow";
  return `on ${longDate(day, day.slice(0, 4) !== today.slice(0, 4))}`;
};

const clock = (at: number, timeZone: string) => spokenClock(civilAt(at, zoneOf(timeZone)));
const minuteOfDay = (at: number, timeZone: string) => {
  const { hour, minute } = civilAt(at, zoneOf(timeZone));
  return hour * 60 + minute;
};
const PARTS: Readonly<Record<DayPart, readonly [number, number]>> = {
  morning: [0, 12 * 60],
  afternoon: [12 * 60, 17 * 60],
  evening: [17 * 60, 24 * 60],
};

interface Entry {
  readonly firstDay: string;
  readonly lastDay: string;
  /** Null for an entry that lasts all day. */
  readonly from: number | null;
  readonly to: number | null;
  readonly title: string;
  readonly location: string | null;
}
const toEntry = (event: CalendarEntry, timeZone: string): ReadonlyArray<Entry> => {
  const from = Date.parse(event.start);
  const to = event.end === null ? from : Math.max(from, Date.parse(event.end));
  if (!Number.isFinite(from) || !Number.isFinite(to)) return [];
  const { title, location } = event;
  if (event.allDay) {
    const firstDay = event.start.slice(0, 10);
    const last = event.end === null ? firstDay : shiftDay(event.end.slice(0, 10), -1);
    return [
      {
        firstDay,
        lastDay: last < firstDay ? firstDay : last,
        from: null,
        to: null,
        title,
        location,
      },
    ];
  }
  const lastDay = dayKey(Math.max(from, to - 1), timeZone);
  return [{ firstDay: dayKey(from, timeZone), lastDay, from, to, title, location }];
};
const isOn = (entry: Entry, days: DaysAhead, timeZone: string): boolean => {
  if (entry.lastDay < days.from || entry.firstDay > days.to) return false;
  if (days.part === null || entry.from === null || entry.to === null) return true;
  const [open, close] = PARTS[days.part];
  const begins = entry.firstDay < days.from ? 0 : minuteOfDay(entry.from, timeZone);
  const ends =
    entry.lastDay > days.from ? 24 * 60 : minuteOfDay(Math.max(entry.from, entry.to - 1), timeZone);
  return begins < close && ends >= open;
};

/**
 * Crew entries are titled "Name — 2027-03-13 - Photo (Lead)" and rarely say "shoot". A
 * consultation about one is not one.
 */
const isShoot = (title: string): boolean =>
  /\b(?:shoots?|photo\w*|video\w*|film\w*|headshots?|sessions?|weddings?|engagements?)\b/i.test(
    title,
  ) && !/\bconsult/i.test(title);
/** The date is said already, and "(Lead)" is for the crew. */
const withoutCrewNotes = (title: string): string =>
  title.replace(/\s*[—–-]\s*\d{4}-\d{2}-\d{2}\b/g, "").replace(/\s*\(lead\)\s*$/i, "");
/** One shoot can be on the calendar once for the client and once for each of the crew. */
const sameEntry = (entry: Entry): string =>
  [
    entry.firstDay,
    entry.lastDay,
    entry.from,
    entry.to,
    withoutCrewNotes(entry.title)
      .toLowerCase()
      .replace(
        /\s*(?:- *(?:photo\/video|photo|video)|\((?:photographer|videographer|second \w+)\))$/,
        "",
      ),
  ].join("|");
const onceEach = (entries: ReadonlyArray<Entry>): ReadonlyArray<Entry> => [
  ...new Map(entries.toReversed().map((entry) => [sameEntry(entry), entry])).values(),
];

const sayEntry = (entry: Entry, now: number, timeZone: string, withDay: boolean): string => {
  const title = containsSecret(entry.title)
    ? "an entry I won't read out"
    : spokenTitle(withoutCrewNotes(entry.title), 120).replace(/[.!?…]+$/, "") || "untitled";
  const place =
    entry.location && !containsSecret(entry.location) ? spokenTitle(entry.location) : null;
  const what = `${title === "untitled" ? "an entry without a clear title" : title}${
    place && place !== "untitled" ? `, ${place.replace(/[.!?…]+$/, "")}` : ""
  }`;
  const today = dayKey(now, timeZone);
  if (entry.from !== null && entry.to !== null && entry.from <= now)
    return `Now until ${entry.lastDay === today ? clock(entry.to, timeZone) : `${clock(entry.to, timeZone)} ${onDay(entry.lastDay, now, timeZone)}`}, ${what}.`;
  const days =
    entry.firstDay < today
      ? `all day through ${longDate(entry.lastDay, false)}`
      : entry.from === null
        ? withDay
          ? `all day ${onDay(entry.firstDay, now, timeZone)}`
          : "all day"
        : withDay
          ? `${onDay(entry.firstDay, now, timeZone)} at ${clock(entry.from, timeZone)}`
          : `at ${clock(entry.from, timeZone)}`;
  return `${days[0]!.toUpperCase()}${days.slice(1)}, ${what}.`;
};

/** `through` is where the list stops, normally midnight. A day it only partly covers is unseen. */
const lastDaySeen = (calendar: NonNullable<BusinessFacts["calendar"]>, timeZone: string) =>
  shiftDay(dayKey(Date.parse(calendar.through), timeZone), -1);

type Calendar = NonNullable<BusinessFacts["calendar"]>;
const comingEntries = (calendar: Calendar, now: number, timeZone: string) => {
  const today = dayKey(now, timeZone);
  return onceEach(
    calendar.events
      .flatMap((event) => toEntry(event, timeZone))
      .filter(
        (entry) =>
          entry.firstDay <= lastDaySeen(calendar, timeZone) &&
          (entry.to === null ? entry.lastDay >= today : entry.to > now || (entry.from ?? 0) > now),
      ),
  ).toSorted((a, b) => a.firstDay.localeCompare(b.firstDay) || (a.from ?? 0) - (b.from ?? 0));
};
const hasInTitle = (entry: Entry, wanted: ReadonlyArray<string>) => {
  const words = contentWords(entry.title);
  return wanted.every((word) =>
    word === "shoot" ? isShoot(entry.title) : words.some((own) => own.startsWith(word)),
  );
};

/** The question to ask about a name nobody called a calendar entry, when one coming up has it. */
export const calendarAskAbout = (
  topic: string,
  facts: BusinessFacts | null,
  now: number,
  timeZone: string = zoneOf(undefined),
): Extract<BusinessAsk, { kind: "calendar" }> | null => {
  const title = contentWords(topic);
  const calendar = facts?.calendar;
  return title.length > 0 &&
    calendar &&
    isFresh(calendar.checkedAt, now) &&
    comingEntries(calendar, now, timeZone).some((entry) => hasInTitle(entry, title))
    ? { kind: "calendar", days: null, title, next: true, past: false, free: false }
    : null;
};

const calendarAnswer = (
  ask: Extract<BusinessAsk, { kind: "calendar" }>,
  calendar: BusinessFacts["calendar"],
  now: number,
  timeZone: string,
): string => {
  if (!calendar || !isFresh(calendar.checkedAt, now))
    return cannotSee("the calendar", calendar?.checkedAt);
  const today = dayKey(now, timeZone);
  const lastSeen = lastDaySeen(calendar, timeZone);
  if (lastSeen < today) return cannotSee("the calendar", undefined);
  const { days } = ask;
  const horizon = `I can only see the company calendar through ${longDate(lastSeen, false)}.`;
  if (days && days.from > lastSeen) return horizon;
  const past = ask.past ? "I only see what's coming up. " : "";

  const coming = comingEntries(calendar, now, timeZone);
  const inRange = days ? coming.filter((entry) => isOn(entry, days, timeZone)) : coming;
  const titled = (entry: Entry) => hasInTitle(entry, ask.title);
  const found = inRange.filter(titled);
  const reach = days && days.to > lastSeen ? ` ${horizon}` : "";
  const only = ask.free ? " It's the only calendar I can see." : "";
  const stamp = `That's ${asOf(calendar.checkedAt, now)}.`;
  const when = days ? ` ${days.label}` : ` through ${longDate(lastSeen, false)}`;
  if (found.length === 0) {
    if (ask.title.length > 0 && inRange.length > 0)
      return `${past}No entry on the company calendar${when} has that in its title. There ${
        inRange.length === 1 ? "is" : "are"
      } ${counted(inRange.length, "other entry", "other entries")}.${reach} ${stamp}`;
    return `${past}The company calendar has nothing${days?.from === today ? " more" : ""}${when}.${only}${reach} ${stamp}`;
  }
  // With no day named, the next few are what was asked for.
  const spoken = found.slice(0, ask.next ? 1 : MAX_ENTRIES_SPOKEN);
  const more = found.length - spoken.length;
  // Crew entries seldom say what is being photographed, so a wedding can be among the others.
  const unsaid = ask.title.some((word) => word.startsWith("wedd"))
    ? inRange
        .slice(0, ask.next ? inRange.indexOf(found[0]!) : undefined)
        .filter((entry) => isShoot(entry.title) && !titled(entry)).length
    : 0;
  const lead = days
    ? `The company calendar has ${counted(found.length, "entry", "entries")}${when}.`
    : `Next on the company calendar:`;
  return [
    `${past}${lead}`,
    ...spoken.map((entry) =>
      sayEntry(entry, now, timeZone, days === null || days.from !== days.to),
    ),
    ...(more > 0 && days ? [`And ${more} more.`] : []),
    ...(unsaid > 0
      ? [
          `${counted(unsaid, "other shoot", "other shoots")} ${ask.next ? "before that " : ""}${
            unsaid === 1 ? "doesn't" : "don't"
          } say wedding in the title.`,
        ]
      : []),
    `Times are in ${zoneName(now, timeZone)}, ${asOf(calendar.checkedAt, now)}.${only}${reach}`,
  ].join(" ");
};

const limitsOf = ({ figures, proposals, calendar: entries }: typeof NamedFacts.Type) => {
  const known = [
    ...(figures && figures.length > 0 ? [namesOnFile(figures)] : []),
    ...(proposals ? ["the number of open client proposals and the next to expire"] : []),
    ...(entries ? ["the next days of the company calendar"] : []),
  ];
  return `I can't answer that on a call. ${
    known.length === 0
      ? "I have no business numbers right now."
      : `I only have ${known.join(", plus ")}.`
  }`;
};

/** The spoken answer, in fixed sentences. An old or missing part is never quoted as current. */
export const businessAnswer = (
  ask: BusinessAsk,
  facts: BusinessFacts | null,
  now: number,
  timeZone: string = zoneOf(undefined),
): string => {
  switch (ask.kind) {
    case "figures":
      return figuresAnswer(ask, monthOf(facts), now, timeZone);
    case "named":
      return namedAnswer(ask, figuresOf(facts), now, timeZone);
    case "proposals":
      return proposalsAnswer(ask, facts?.proposals ?? null, now, timeZone);
    case "calendar":
      return calendarAnswer(ask, facts?.calendar ?? null, now, timeZone);
    case "calendar_change":
      return "I can only read the calendar, not change it.";
    case "limits":
      if (facts?.version === 2) return limitsOf(facts);
      return "I can't answer that on a call. I only have this month's bookings, inquiries, cash and conversion, the number of open client proposals and the next to expire, and about two weeks of the company calendar.";
    case "private":
      return "I don't have that on calls: no pay, bank or household money, logins or contact details. Please look on your screen.";
  }
};

/** The answer above only says that the facts are old, missing or don't reach that far. */
export const businessMissing = (
  ask: BusinessAsk,
  facts: BusinessFacts | null,
  now: number,
  timeZone: string = zoneOf(undefined),
): boolean => {
  switch (ask.kind) {
    case "figures": {
      const month = thisMonth(monthOf(facts), now, timeZone);
      return ask.otherTime || ask.split || !month || noneSeen(figuresAsked(ask), month);
    }
    case "named":
      return namedMissing(ask, figuresOf(facts), now, timeZone);
    case "proposals":
      return !facts?.proposals || !isFresh(facts.proposals.checkedAt, now);
    case "calendar": {
      const calendar = facts?.calendar;
      if (!calendar || !isFresh(calendar.checkedAt, now)) return true;
      const lastSeen = lastDaySeen(calendar, timeZone);
      return (
        ask.past ||
        lastSeen < dayKey(now, timeZone) ||
        (ask.days !== null && ask.days.from > lastSeen)
      );
    }
    case "limits":
      return true;
    // Refused on purpose, which is an answer.
    case "calendar_change":
    case "private":
      return false;
  }
};
