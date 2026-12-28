import { describe, expect, it } from "@effect/vitest";

import {
  MOBILE_RECONNECT_AFTER_BACKGROUND_MS,
  mobileApplicationActiveWakeup,
} from "./app-state-wakeups";

describe("mobileApplicationActiveWakeup", () => {
  it("ignores activation without a background suspension", () => {
    expect(mobileApplicationActiveWakeup(null, 20_000)).toBeNull();
  });

  it.each([0, 1_000, 10_000, MOBILE_RECONNECT_AFTER_BACKGROUND_MS - 1])(
    "checks the existing connection after short %i ms switches",
    (duration) => {
      expect(mobileApplicationActiveWakeup(20_000, 20_000 + duration)).toBe(
        "application-active-probe",
      );
    },
  );

  it.each([MOBILE_RECONNECT_AFTER_BACKGROUND_MS, 60_000, 3_600_000])(
    "immediately replaces suspended sockets after %i ms in the background",
    (duration) => {
      expect(mobileApplicationActiveWakeup(20_000, 20_000 + duration)).toBe(
        "application-active-reconnect",
      );
    },
  );
});
