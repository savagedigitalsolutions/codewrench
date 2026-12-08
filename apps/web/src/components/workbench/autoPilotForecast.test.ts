import { expect, it } from "vite-plus/test";
import { paceForecast, roughTime } from "./autoPilotForecast";

const now = Date.parse("2026-10-22T19:00:00Z");
const resetsAt = "2026-10-26T07:00:00Z";

it("forecasts when a plan running ahead runs out before its reset", () => {
  // Half the week gone, 80% used: the last 20% lasts another eighth of a week.
  const forecast = paceForecast({ usedPercent: 80, elapsedPercent: 50, resetsAt }, now);
  expect(forecast?.runsOutAt).toBe(now + 0.25 * 0.5 * 7 * 24 * 60 * 60_000);
  expect(forecast?.resetsAt).toBe(Date.parse(resetsAt));
});

it("says a plan on pace lasts until the reset", () => {
  expect(
    paceForecast({ usedPercent: 30, elapsedPercent: 50, resetsAt }, now)?.runsOutAt,
  ).toBeNull();
});

it("says nothing without a reset or any use", () => {
  expect(paceForecast({ usedPercent: 80, elapsedPercent: 50 }, now)).toBeNull();
  expect(paceForecast({ usedPercent: 0, elapsedPercent: 50, resetsAt }, now)).toBeNull();
  expect(paceForecast(null, now)).toBeNull();
});

it("writes a rough local time", () => {
  expect(roughTime(Date.parse("2026-10-22T19:00:00Z"), "America/New_York")).toBe("Thu ~3pm");
});

it("prices what Trial Run would have saved", async () => {
  const { trialSummary } = await import("./routingPicks");
  const side = (threads: number, microUsd: number) => ({ threads, tokens: 1000, microUsd });
  const savings = {
    lighter: side(3, 2_500_000),
    stronger: side(1, 500_000),
    unpricedThreads: 1,
    jevMicroUsd: 0,
    since: null,
  };
  expect(trialSummary(savings)).toBe(
    "Trial Run estimates $2.00 less in API-equivalent cost across 4 threads (1 thread unpriced).",
  );
  expect(trialSummary({ ...savings, lighter: side(0, 0), stronger: side(0, 0) })).toBeNull();
  expect(trialSummary(undefined)).toBeNull();
});
