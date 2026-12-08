import * as DateTime from "effect/DateTime";

/**
 * Claude's subscription-limit notice names its reset as wall-clock text, e.g.
 * "You've hit your session limit · resets 5am (UTC)" or "resets Oct 28, 11:10am
 * (Australia/Sydney)". When the SDK sends no rate-limit event with `resetsAt`,
 * this text is the only reset time there is; without it nothing can retry.
 */

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const RESET_PATTERN =
  /\bresets\s+(?:(?:on\s+)?([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i;

const DAY_MS = 24 * 60 * 60 * 1000;

function zonedParts(utcMs: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(utcMs);
  const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value);
  return {
    year: part("year"),
    month: part("month") - 1,
    day: part("day"),
    hour: part("hour"),
    minute: part("minute"),
    second: part("second"),
  };
}

function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const local = zonedParts(utcMs, timeZone);
  const asUtc = Date.UTC(
    local.year,
    local.month,
    local.day,
    local.hour,
    local.minute,
    local.second,
  );
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

function zonedDate(utcMs: number, timeZone: string) {
  const { year, month, day } = zonedParts(utcMs, timeZone);
  return { year, month, day };
}

const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** The instant a wall-clock time in `timeZone` names, settling the zone offset twice. */
function zonedInstant(
  date: { readonly year: number; readonly month: number; readonly day: number },
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const wall = Date.UTC(date.year, date.month, date.day, hour, minute);
  let instant = wall - zoneOffsetMs(wall, timeZone);
  instant = wall - zoneOffsetMs(instant, timeZone);
  return instant;
}

/** The reset instant as ISO text, or null when the text names none we can place. */
export function claudeResetTimeFromText(text: string, nowMs: number): string | null {
  const match = RESET_PATTERN.exec(text);
  if (match === null) return null;
  const [, monthText, dayText, hourText, minuteText, meridiem, zoneText] = match;
  const timeZone = zoneText!.trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
  } catch {
    return null;
  }
  const hour12 = Number(hourText);
  const minute = minuteText === undefined ? 0 : Number(minuteText);
  if (hour12 < 1 || hour12 > 12 || minute > 59) return null;
  const hour = (hour12 % 12) + (meridiem!.toLowerCase() === "pm" ? 12 : 0);

  if (monthText !== undefined && dayText !== undefined) {
    const month = MONTHS.indexOf(monthText.slice(0, 3).toLowerCase());
    const day = Number(dayText);
    if (month < 0 || day < 1 || day > 31) return null;
    const { year } = zonedDate(nowMs, timeZone);
    for (const candidateYear of [year, year + 1]) {
      const instant = zonedInstant({ year: candidateYear, month, day }, hour, minute, timeZone);
      // A reset already a day past is next year's date, not a stale one.
      if (instant > nowMs - DAY_MS) return isoAt(instant);
    }
    return null;
  }
  // No date: the next time the clock reads that time in that zone.
  for (let offsetDays = 0; offsetDays <= 2; offsetDays += 1) {
    const date = zonedDate(nowMs + offsetDays * DAY_MS, timeZone);
    const instant = zonedInstant(date, hour, minute, timeZone);
    if (instant > nowMs) return isoAt(instant);
  }
  return null;
}
