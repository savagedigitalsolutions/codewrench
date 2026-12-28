import * as DateTime from "effect/DateTime";

/**
 * Clock times in the zone a person's own device reports. Nothing here assumes a zone: a caller that
 * has none asks for one. Everything is pure.
 */

/** A calendar day. Months count from 1. */
export interface CivilDay {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}
export interface CivilTime extends CivilDay {
  readonly hour: number;
  readonly minute: number;
}

const formats = new Map<string, Intl.DateTimeFormat | null>();
const formatFor = (zone: string): Intl.DateTimeFormat | null => {
  const known = formats.get(zone);
  if (known !== undefined) return known;
  let format: Intl.DateTimeFormat | null = null;
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      calendar: "gregory",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
  } catch {
    // An unknown zone: the caller asks instead of guessing.
  }
  // Zones come from devices, so the cache is kept from growing with made-up names.
  if (formats.size > 200) formats.clear();
  formats.set(zone, format);
  return format;
};

/** A named zone such as `Europe/Paris`. A bare offset is refused: it cannot follow clock changes. */
export const isTimeZone = (zone: unknown): zone is string =>
  typeof zone === "string" &&
  /^[A-Za-z][A-Za-z0-9_+/-]{1,63}$/.test(zone) &&
  formatFor(zone) !== null;

/**
 * A zone as a device names its own, Area/City. An old short one is refused: "EST" has no summer time,
 * so it would be an hour off for half the year, and an app may not know it at all.
 */
export const isAreaZone = (zone: unknown): zone is string =>
  isTimeZone(zone) && (zone === "UTC" || /^[A-Z][A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){1,2}$/.test(zone));

/** What the clock on the wall says in `zone`, which must be a real one. */
export const civilAt = (at: number, zone: string): CivilTime => {
  const parts = new Map(
    formatFor(zone)!
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  const read = (type: Intl.DateTimeFormatPartTypes) => Number(parts.get(type));
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: read("hour"),
    minute: read("minute"),
  };
};

/** The wall clock as if it were UTC, so two of them can be compared and subtracted. */
const asUtc = (time: CivilTime) =>
  Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute);

const DAY_MS = 86_400_000;

/**
 * Every instant at which the clock in `zone` shows `time`: normally one, none in the hour that is
 * skipped when clocks go forward, and two in the hour that is repeated when they go back.
 */
export const instantsOf = (time: CivilTime, zone: string): ReadonlyArray<number> => {
  const wall = asUtc(time);
  const offsets = new Set(
    [wall - DAY_MS, wall, wall + DAY_MS].map((near) => asUtc(civilAt(near, zone)) - near),
  );
  return [...offsets]
    .map((offset) => wall - offset)
    .filter((at) => asUtc(civilAt(at, zone)) === wall)
    .toSorted((left, right) => left - right);
};

export const addDays = (day: CivilDay, days: number): CivilDay => {
  const at = DateTime.makeUnsafe(Date.UTC(day.year, day.month - 1, day.day + days));
  const { year, month, day: date } = DateTime.toPartsUtc(at);
  return { year, month, day: date };
};

const dayNumber = (day: CivilDay) => Math.round(asUtc({ ...day, hour: 0, minute: 0 }) / DAY_MS);
/** 0 is Sunday. */
export const weekdayOf = (day: CivilDay) => (((dayNumber(day) + 4) % 7) + 7) % 7;
export const isRealDay = (day: CivilDay) => {
  const same = addDays(day, 0);
  return same.year === day.year && same.month === day.month && same.day === day.day;
};

export const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;
export const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** `3 PM`, `9:05 AM`. */
export const spokenClock = (time: Pick<CivilTime, "hour" | "minute">) =>
  `${time.hour % 12 || 12}${time.minute ? `:${String(time.minute).padStart(2, "0")}` : ""} ${
    time.hour < 12 ? "AM" : "PM"
  }`;

/** `today`, `tomorrow` or `Monday, January 4`, with the year once it is not this one. */
export const spokenCivilDay = (day: CivilDay, today: CivilDay) => {
  const ahead = dayNumber(day) - dayNumber(today);
  if (ahead === 0) return "today";
  if (ahead === 1) return "tomorrow";
  const name = `${WEEKDAY_NAMES[weekdayOf(day)]}, ${MONTH_NAMES[day.month - 1]} ${day.day}`;
  return day.year === today.year ? name : `${name}, ${day.year}`;
};

/** `tomorrow at 9 AM`, as the clock in `zone` will show it. */
export const spokenWhen = (at: number, now: number, zone: string) => {
  const time = civilAt(at, zone);
  return `${spokenCivilDay(time, civilAt(now, zone))} at ${spokenClock(time)}`;
};
