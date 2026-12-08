const WEEK_MS = 7 * 24 * 60 * 60_000;

export interface PaceForecast {
  /** When the plan runs out at its rate so far; null when it lasts until the reset. */
  readonly runsOutAt: number | null;
  readonly resetsAt: number;
}

/**
 * When a weekly allowance runs out at the rate it has been used this week. Null when the account
 * reports no reset, nothing is used yet, or the numbers do not add up; the panel then says nothing
 * rather than guess.
 */
export function paceForecast(
  pace:
    | {
        readonly usedPercent: number;
        readonly elapsedPercent: number;
        readonly resetsAt?: string | undefined;
      }
    | null
    | undefined,
  now: number,
): PaceForecast | null {
  const resetsAt = Date.parse(pace?.resetsAt ?? "");
  if (!pace || !Number.isFinite(resetsAt) || resetsAt <= now) return null;
  if (pace.usedPercent <= 0 || pace.elapsedPercent <= 0) return null;
  if (pace.usedPercent >= 100) return { runsOutAt: now, resetsAt };
  const elapsedMs = (pace.elapsedPercent / 100) * WEEK_MS;
  const runsOutAt = now + ((100 - pace.usedPercent) * elapsedMs) / pace.usedPercent;
  return { runsOutAt: runsOutAt < resetsAt ? runsOutAt : null, resetsAt };
}

/** "Thu ~3pm" in the viewer's own time zone. */
export function roughTime(at: number, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    hour: "numeric",
    ...(timeZone ? { timeZone } : {}),
  }).formatToParts(at);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("weekday")} ~${part("hour")}${part("dayPeriod").toLowerCase()}`;
}
