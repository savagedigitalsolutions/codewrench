import * as DateTime from "effect/DateTime";

/**
 * Claude's subscription-limit notice names its reset as wall-clock text, e.g.
 * "You've hit your session limit · resets 5am (UTC)" or "resets Oct 28, 11:10am
 * (Australia/Sydney)". Gateways and routers (such as LiteLLM) instead name a
 * relative retry delay, e.g. "Try again in 60 seconds". When the SDK sends no
 * rate-limit event with `resetsAt`, this text is the only reset time there is;
 * without it nothing can retry.
 */

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const RESET_PATTERN =
  /\bresets\s+(?:(?:on\s+)?([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i;

const RELATIVE_RETRY_PATTERN =
  /\b(?:try\s+again|retry(?:\s+again)?|wait)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i;

const RETRY_AFTER_HEADER_PATTERN =
  /\bretry[- ]after\s*[:=]\s*(\d+(?:\.\d+)?)\s*(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)?\b/i;

/**
 * Transient router/gateway deployment cooldown messages (for example LiteLLM's
 * "No deployments available for selected model, Try again in 60 seconds. All
 * deployments for selected model are in cooldown."). These are short-lived
 * routing backoffs when an upstream local/proxy deployment reloads, not
 * Anthropic subscription quota exhaustion.
 */
const ROUTER_COOLDOWN_PATTERN =
  /\b(?:all\s+deployments?\s+(?:for\s+(?:the\s+)?selected\s+model\s+)?(?:are|is)\s+in\s+cooldown|no\s+deployments?\s+available\s+for\s+(?:the\s+)?selected\s+model|deployments?\s+(?:for\s+[^.\n]+?\s+)?(?:are|is)\s+in\s+cooldown|model(?:\s+group)?\s+is\s+in\s+cooldown|deployment\s+has\s+all\s+max_parallel_requests\s+slots\s+in\s+use|already\s+has\s+max_parallel_requests=\d+\s+requests?\s+in\s+flight)\b/i;

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RETRY_DELAY_MS = 7 * DAY_MS;

function unitToMs(unit: string | undefined): number {
  const normalized = (unit ?? "s").toLowerCase();
  if (
    normalized === "ms" ||
    normalized.startsWith("msec") ||
    normalized.startsWith("millisecond")
  ) {
    return 1;
  }
  if (normalized === "s" || normalized.startsWith("sec")) {
    return 1_000;
  }
  if (normalized === "m" || normalized.startsWith("min")) {
    return 60 * 1_000;
  }
  if (normalized === "h" || normalized.startsWith("hr") || normalized.startsWith("hour")) {
    return 60 * 60 * 1_000;
  }
  return 0;
}

/** Whether the error text describes a transient router/gateway deployment cooldown. */
export function isClaudeRouterCooldownText(text: string): boolean {
  return ROUTER_COOLDOWN_PATTERN.test(text);
}

/** Parses a bounded relative retry delay (e.g. "Try again in 60 seconds") in milliseconds. */
export function claudeRetryDelayMsFromText(text: string): number | null {
  const match = RELATIVE_RETRY_PATTERN.exec(text) ?? RETRY_AFTER_HEADER_PATTERN.exec(text);
  if (match === null) return null;
  const amount = Number(match[1]);
  const unitMs = unitToMs(match[2]);
  if (!Number.isFinite(amount) || amount <= 0 || unitMs <= 0) return null;
  const delayMs = Math.ceil(amount * unitMs);
  if (!Number.isFinite(delayMs) || delayMs <= 0 || delayMs > MAX_RETRY_DELAY_MS) return null;
  return delayMs;
}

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
  if (match !== null) {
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

  const retryDelayMs = claudeRetryDelayMsFromText(text);
  return retryDelayMs !== null ? isoAt(nowMs + retryDelayMs) : null;
}
