import { describe, expect, it } from "@effect/vitest";

import { mobileApplicationActiveWakeup } from "./app-state-wakeups";

describe("mobileApplicationActiveWakeup", () => {
  it("ignores activation without a background suspension", () => {
    expect(mobileApplicationActiveWakeup(null, 20_000)).toBeNull();
  });

  it.each([1_000, 10_000, 60_000, 3_600_000])(
    "checks the existing connection instead of replacing it after %i ms away",
    (duration) => {
      expect(mobileApplicationActiveWakeup(20_000, 20_000 + duration)).toBe(
        "application-active-probe",
      );
    },
  );
});
