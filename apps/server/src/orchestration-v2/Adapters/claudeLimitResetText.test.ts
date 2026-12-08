import { describe, expect, it } from "@effect/vitest";

import { claudeResetTimeFromText } from "./claudeLimitResetText.ts";

const at = (iso: string) => Date.parse(iso);

describe("claudeResetTimeFromText", () => {
  it("reads the 2026-10-27 session limit notice as that morning's 05:00 UTC", () => {
    expect(
      claudeResetTimeFromText(
        "You've hit your session limit · resets 5am (UTC)",
        at("2026-10-27T04:52:36Z"),
      ),
    ).toBe("2026-10-27T05:00:00.000Z");
  });

  it("rolls a passed wall-clock time to the next day", () => {
    expect(claudeResetTimeFromText("resets 5am (UTC)", at("2026-10-27T06:00:00Z"))).toBe(
      "2026-10-28T05:00:00.000Z",
    );
  });

  it("places minutes and a named zone", () => {
    // Australia/Sydney is UTC+11 in late October (daylight time).
    expect(
      claudeResetTimeFromText(
        "You've hit your session limit · resets 11:10am (Australia/Sydney)",
        at("2026-10-27T00:00:00Z"),
      ),
    ).toBe("2026-10-27T00:10:00.000Z");
  });

  it("places an explicit date", () => {
    expect(
      claudeResetTimeFromText(
        "You've hit your weekly limit · resets Oct 30, 9pm (America/New_York)",
        at("2026-10-27T05:00:00Z"),
      ),
    ).toBe("2026-10-31T01:00:00.000Z");
  });

  it("returns null for text without a reset or with an unknown zone", () => {
    expect(claudeResetTimeFromText("Claude API rate limit reached.", 0)).toBeNull();
    expect(claudeResetTimeFromText("resets 5am (Mars/Olympus)", 0)).toBeNull();
  });
});
