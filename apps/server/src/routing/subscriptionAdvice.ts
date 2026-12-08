import type { AutoPilotPlanAdvice } from "@t3tools/contracts";

/** One priced paid turn: when it ran, on what account, and what it cost. */
export interface BilledTurn {
  /** When the turn settled, in milliseconds since the epoch. */
  readonly at: number;
  readonly instanceId: string;
  readonly usd: number;
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly outputTokens: number;
}

/** The turns of a window, plus those that could not be priced. */
export interface BilledWindow {
  readonly turns: ReadonlyArray<BilledTurn>;
  readonly unpricedTurns: number;
}

const TIME_ZONE = "America/New_York";
const DAY_MS = 24 * 60 * 60_000;
/** A month of days, as projections are usually quoted. */
const PROJECTION_DAYS = 30;

/** The New York calendar day a turn ran, as `YYYY-MM-DD`. */
export function newYorkDayKey(at: number): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

const round = (value: number) => Math.round(value * 100) / 100;

/**
 * Pay-per-token spend next to a monthly plan. The projection uses the last seven days, so one
 * heavy day is not read as a month; the month-to-date figure shows what has already been billed
 * this month, and the per-day split shows every day behind both, so the cause is visible rather
 * than only the total. Advice is a comparison of prices: it never changes a setting.
 */
export function planAdvice(
  window: BilledWindow,
  options: {
    readonly now: number;
    /** What a monthly plan costs. Zero or below turns the comparison off. */
    readonly planUsdPerMonth: number;
  },
): AutoPilotPlanAdvice {
  const { now, planUsdPerMonth } = options;
  const weekStart = now - 7 * DAY_MS;
  const days = new Map<
    string,
    { usd: number; turns: number; inputTokens: number; cached: number }
  >();
  const instances = new Map<string, { usd: number; turns: number }>();
  let weekUsd = 0;
  let monthUsd = 0;
  const thisMonth = newYorkDayKey(now).slice(0, 7);
  for (const turn of window.turns) {
    const day = newYorkDayKey(turn.at);
    const bucket = days.get(day);
    if (turn.at >= weekStart) {
      weekUsd += turn.usd;
      const account = instances.get(turn.instanceId) ?? { usd: 0, turns: 0 };
      account.usd += turn.usd;
      account.turns += 1;
      instances.set(turn.instanceId, account);
      const entry = bucket ?? { usd: 0, turns: 0, inputTokens: 0, cached: 0 };
      entry.usd += turn.usd;
      entry.turns += 1;
      entry.inputTokens += turn.inputTokens;
      entry.cached += turn.cachedTokens;
      days.set(day, entry);
    }
    if (day.startsWith(thisMonth)) monthUsd += turn.usd;
  }
  const projected = weekUsd > 0 ? (weekUsd / 7) * PROJECTION_DAYS : 0;
  const suggestsPlan = planUsdPerMonth > 0 && projected > planUsdPerMonth;
  return {
    planUsdPerMonth,
    projectedUsdPerMonth: round(projected),
    monthToDateUsd: round(monthUsd),
    suggestsPlan,
    savingsUsdPerMonth: suggestsPlan ? round(projected - planUsdPerMonth) : 0,
    byInstance: [...instances]
      .map(([instanceId, entry]) => ({
        instanceId: instanceId as AutoPilotPlanAdvice["byInstance"][number]["instanceId"],
        usd: round(entry.usd),
        turns: entry.turns,
      }))
      .sort((a, b) => b.usd - a.usd),
    days: [...days]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([day, entry]) => ({
        day,
        usd: round(entry.usd),
        turns: entry.turns,
        inputTokens: entry.inputTokens,
        cachedTokens: entry.cached,
      })),
    unpricedTurns: window.unpricedTurns,
    notice: false,
  };
}
