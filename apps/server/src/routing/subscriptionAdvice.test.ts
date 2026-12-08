import { describe, expect, it } from "vite-plus/test";
import { newYorkDayKey, planAdvice, type BilledWindow } from "./subscriptionAdvice.ts";

const now = Date.UTC(2026, 9, 23, 12);
const at = (iso: string) => Date.parse(iso);
const turn = (iso: string, instanceId: string, usd: number, input = 1_000, cached = 0) => ({
  at: at(iso),
  instanceId,
  usd,
  inputTokens: input,
  cachedTokens: cached,
  outputTokens: 100,
});
// Two turns in the last seven days, one earlier this month, and an earlier month.
const window: BilledWindow = {
  turns: [
    turn("2026-10-23T11:00:00Z", "openrouter", 1, 2_000, 1_500),
    turn("2026-10-22T11:00:00Z", "cheaperinference", 0.5),
    turn("2026-10-10T11:00:00Z", "openrouter", 0.25),
    turn("2026-09-20T11:00:00Z", "openrouter", 9),
  ],
  unpricedTurns: 2,
};

describe("the New York day a turn belongs to", () => {
  it("reads an evening in UTC as the day before", () => {
    expect(newYorkDayKey(at("2026-10-19T02:00:00Z"))).toBe("2026-10-18");
    expect(newYorkDayKey(at("2026-10-19T13:00:00Z"))).toBe("2026-10-19");
  });
});

describe("pay-per-token next to a monthly plan", () => {
  it("projects the last seven days and shows where the spend went", () => {
    const advice = planAdvice(window, { now, planUsdPerMonth: 200 });
    expect(advice.projectedUsdPerMonth).toBe(6.43);
    // Earlier this month counts, the previous month does not.
    expect(advice.monthToDateUsd).toBe(1.75);
    expect(advice.suggestsPlan).toBe(false);
    expect(advice.savingsUsdPerMonth).toBe(0);
    expect(advice.byInstance).toEqual([
      { instanceId: "openrouter", usd: 1, turns: 1 },
      { instanceId: "cheaperinference", usd: 0.5, turns: 1 },
    ]);
    expect(advice.days).toEqual([
      { day: "2026-10-22", usd: 0.5, turns: 1, inputTokens: 1_000, cachedTokens: 0 },
      { day: "2026-10-23", usd: 1, turns: 1, inputTokens: 2_000, cachedTokens: 1_500 },
    ]);
    expect(advice.unpricedTurns).toBe(2);
    expect(advice.notice).toBe(false);
  });

  it("advises a plan only once the projection is dearer than it", () => {
    const advice = planAdvice(window, { now, planUsdPerMonth: 5 });
    expect(advice.suggestsPlan).toBe(true);
    expect(advice.savingsUsdPerMonth).toBe(1.43);
  });

  it("says nothing when the plan price is zero", () => {
    const advice = planAdvice(window, { now, planUsdPerMonth: 0 });
    expect(advice.suggestsPlan).toBe(false);
    expect(advice.projectedUsdPerMonth).toBe(6.43);
  });

  it("has nothing to project without billed turns", () => {
    const advice = planAdvice({ turns: [], unpricedTurns: 0 }, { now, planUsdPerMonth: 200 });
    expect(advice.projectedUsdPerMonth).toBe(0);
    expect(advice.monthToDateUsd).toBe(0);
    expect(advice.byInstance).toEqual([]);
    expect(advice.days).toEqual([]);
  });
});
