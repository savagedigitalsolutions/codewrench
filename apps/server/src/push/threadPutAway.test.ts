import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { quietWhilePutAway, threadIsPutAway } from "./threadPutAway.ts";

const NOW = Date.parse("2026-11-10T07:00:00Z");
const at = (iso: string) => DateTime.makeUnsafe(iso);

describe("put-away threads on phones", () => {
  it("treats settled and still-snoozed threads as put away", () => {
    expect(threadIsPutAway({ settledOverride: "settled", snoozedUntil: null }, NOW)).toBe(true);
    expect(
      threadIsPutAway({ settledOverride: null, snoozedUntil: at("2026-11-10T09:00:00Z") }, NOW),
    ).toBe(true);
    expect(
      threadIsPutAway({ settledOverride: null, snoozedUntil: at("2026-11-10T06:00:00Z") }, NOW),
    ).toBe(false);
  });

  it("lets only questions and approvals through", () => {
    const settled = { settledOverride: "settled", snoozedUntil: null } as const;
    expect(quietWhilePutAway(settled, "completed", NOW)).toBe(true);
    expect(quietWhilePutAway(settled, "failed", NOW)).toBe(true);
    expect(quietWhilePutAway(settled, "running", NOW)).toBe(true);
    expect(quietWhilePutAway(settled, "waiting_for_input", NOW)).toBe(false);
    expect(quietWhilePutAway(settled, "waiting_for_approval", NOW)).toBe(false);
    expect(quietWhilePutAway({ settledOverride: null, snoozedUntil: null }, "completed", NOW)).toBe(
      false,
    );
  });
});
