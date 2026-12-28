import type { OrgModelGuide, ServerProvider } from "@t3tools/contracts";
import { type AccountMeter, meterTone } from "@t3tools/shared/accountMeters";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  accountPacing,
  agentFloor,
  explainChoice,
  floorState,
  PACE_MARGIN_POINTS,
  paceHeadroom,
  rankByPace,
} from "./AccountPacing.ts";

const now = Date.parse("2026-12-21T12:00:00.000Z");
const DAY = 24 * 60 * 60_000;
const after = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(now + ms));

const meter = (over: Partial<AccountMeter> = {}): AccountMeter => ({
  instanceId: "claude-2",
  name: "Claude 2",
  family: "claude",
  usedPercent: 50,
  resetsAt: after(3.5 * DAY),
  lockedOut: false,
  tone: meterTone(50, false),
  trackedElsewhere: null,
  ...over,
});

const guide = {
  version: 1,
  accounts: { "claude-2": { name: "Claude 2", agentFloorPercent: 40 }, codex: { name: "Codex" } },
  models: {},
  jobs: {},
} as unknown as OrgModelGuide;

describe("agent floor", () => {
  it("is off when the guide, the account or the field is absent", () => {
    expect(agentFloor(null, "claude-2")).toBeNull();
    expect(agentFloor(guide, "unknown")).toBeNull();
    expect(agentFloor(guide, "codex")).toBeNull();
    expect(agentFloor(guide, "claude-2")).toBe(40);
    expect(floorState(meter({ usedPercent: 99 }), null)).toBe("clear");
    expect(floorState(undefined, null)).toBe("clear");
    expect(floorState(meter({ usedPercent: 99 }), 0)).toBe("clear");
  });

  it("allows 41% left and stops at 40% and 39%", () => {
    expect([59, 60, 61].map((usedPercent) => floorState(meter({ usedPercent }), 40))).toEqual([
      "clear",
      "reached",
      "reached",
    ]);
  });

  it("tells a missing reading from a locked-out account", () => {
    expect(floorState(undefined, 40)).toBe("unread");
    expect(floorState(meter({ usedPercent: null }), 40)).toBe("unread");
    expect(floorState(meter({ usedPercent: null, lockedOut: true }), 40)).toBe("reached");
  });
});

describe("weekly pace", () => {
  it("is the share of the week gone less the share of the allowance used", () => {
    expect(paceHeadroom(meter({ usedPercent: 20 }), now)).toBeCloseTo(30);
    expect(paceHeadroom(meter({ usedPercent: 80 }), now)).toBeCloseTo(-30);
  });

  it("is unknown without a reading, a reset time, or a reset inside the week", () => {
    for (const unknown of [
      undefined,
      meter({ usedPercent: null }),
      meter({ resetsAt: null }),
      meter({ resetsAt: "soon" }),
      meter({ resetsAt: after(-1) }),
      meter({ resetsAt: after(8 * DAY) }),
      meter({ lockedOut: true }),
    ])
      expect(paceHeadroom(unknown, now)).toBeNull();
  });
});

describe("rankByPace", () => {
  const rank = (headroom: Record<string, number | null>, first?: string) =>
    rankByPace(Object.keys(headroom), (id) => headroom[id] ?? null, first).join(" ");

  it("puts the account furthest ahead of its pace first", () => {
    expect(rank({ a: -20, b: 0, c: 30 })).toBe("c b a");
  });

  it("keeps the guide's order without readings, and an unread account keeps its place", () => {
    expect(rank({ a: null, b: null, c: null })).toBe("a b c");
    expect(rank({ a: null, b: -10, c: 40 }, "a")).toBe("a c b");
  });

  it("never lets an unread account take the turn of one listed before it", () => {
    expect(rank({ a: -40, b: null, c: 50 }, "a")).toBe("c a b");
    expect(rank({ a: -40, b: null, c: null }, "a")).toBe("a b c");
    expect(rank({ a: 20, b: null, c: 60 })).toBe("c a b");
  });

  it("does not flip while two accounts trade places inside the margin", () => {
    for (let step = -PACE_MARGIN_POINTS; step <= PACE_MARGIN_POINTS; step += 1)
      expect(rank({ a: 10, b: 10 + step })).toBe("a b");
    expect(rank({ a: 10, b: 10 + PACE_MARGIN_POINTS + 1 })).toBe("b a");
  });

  it("takes the guide's first choice off the lead only when it is over its own pace", () => {
    expect(rank({ a: 1, b: 60 }, "a")).toBe("a b");
    expect(rank({ a: 1, b: 60 })).toBe("b a");
    expect(rank({ a: -1, b: 60 }, "a")).toBe("b a");
    expect(rank({ a: -10, b: 0 }, "a")).toBe("a b");
  });
});

describe("accountPacing", () => {
  const provider = (usedPercent: number, ageMs = 0) =>
    ({
      instanceId: "claude-2",
      driver: "claudeAgent",
      displayName: "Claude 2",
      models: [],
      usageLimits: {
        checkedAt: after(-ageMs),
        windows: [
          { kind: "weekly", id: "week", label: "Week", usedPercent, resetsAt: after(3.5 * DAY) },
        ],
      },
    }) as unknown as ServerProvider;
  const claude = { instanceId: "claude-2", model: "claude-opus-5-5" };
  const codex = { instanceId: "codex", model: "gpt-6.3-astra" };

  it("reads a fresh week, and treats one over five minutes old as unread", () => {
    expect(accountPacing(guide, [provider(20)], now).floor(claude)).toBe("clear");
    expect(accountPacing(guide, [provider(20)], now).headroom(claude)).toBeCloseTo(30);
    const stale = accountPacing(guide, [provider(20, 5 * 60_000 + 1)], now);
    expect(stale.floor(claude)).toBe("unread");
    expect(stale.headroom(claude)).toBeNull();
  });

  it("ignores the floor of an account that cannot report usage, but not after a failed probe", () => {
    const silent = (reason: string) =>
      ({
        ...provider(0),
        usageLimits: { checkedAt: after(0), windows: [], unavailable: { reason } },
      }) as unknown as ServerProvider;
    expect(accountPacing(guide, [silent("unsupported")], now).floor(claude)).toBe("clear");
    const failed = accountPacing(guide, [silent("probeFailed")], now);
    expect(failed.floor(claude)).toBe("unread");
    expect(failed.readingWait(claude)).toBe("Waiting for a usage reading from Claude 2.");
  });

  it("says which account was chosen and why each earlier one was not", () => {
    const pacing = accountPacing(guide, [provider(69)], now);
    expect(explainChoice([claude, codex], codex, (pick) => pacing.describe(pick))).toBe(
      "Chose ChatGPT (no weekly pace reading). Passed over: Claude 2 (31% of its week left, and agents stop at 40%).",
    );
    expect(explainChoice([claude], null, (pick) => pacing.describe(pick))).toBe(
      "No account chosen. Passed over: Claude 2 (31% of its week left, and agents stop at 40%).",
    );
  });
});
