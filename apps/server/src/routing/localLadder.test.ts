import { ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { offloadLadder, resolveLadder } from "./automaticSelection.ts";
import { pickAccount, type PoolAccount } from "./autoPilot.ts";

// the owner's `local` instance: a Claude account pointed at 127.0.0.1:4017 serving two custom models.
// Nothing publishes prices for them, and neither slug carries a size word.
const localProvider = () =>
  ({
    instanceId: "local",
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "local",
    enabled: true,
    installed: true,
    status: "ready",
    availability: "available",
    auth: { status: "authenticated" },
    models: [
      { slug: "qwen38", name: "qwen38", isCustom: true },
      { slug: "qwen38-think", name: "qwen38-think", isCustom: true },
    ],
  }) as unknown as ServerProvider;

const localAccount = (over: Partial<PoolAccount> = {}): PoolAccount => ({
  provider: localProvider(),
  settings: { billing: "free", billingSet: false, use: true },
  reason: "available",
  remainingPercent: null,
  pace: null,
  ladder: offloadLadder(localProvider(), undefined, () => null),
  rateOf: () => null,
  checked: () => true,
  ...over,
});

const ahead = (): PoolAccount => ({
  provider: {
    instanceId: "claude",
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "claude",
    enabled: true,
    installed: true,
    status: "ready",
    availability: "available",
    auth: { status: "authenticated" },
    models: [
      { slug: "claude-haiku", name: "Haiku" },
      { slug: "claude-sonnet", name: "Sonnet", isDefault: true },
      { slug: "claude-opus", name: "Opus" },
    ],
  } as unknown as ServerProvider,
  settings: { billing: "subscription", billingSet: false, use: true },
  reason: "available",
  remainingPercent: 20,
  pace: { usedPercent: 80, elapsedPercent: 50 },
  ladder: { basic: "claude-haiku", standard: "claude-sonnet", advanced: "claude-opus" },
  rateOf: () => null,
  checked: () => false,
});

const onClaude = { instanceId: "claude", model: "claude-sonnet" } as never;

describe("offloadLadder", () => {
  it("gives an account with no name or price signal one standard rung", () => {
    // The defect: names said nothing and no price existed, so the ladder was empty and the free
    // account was permanently ineligible however cheap it ran.
    expect(resolveLadder(localProvider(), undefined, () => null)).toEqual({});
    expect(offloadLadder(localProvider(), undefined, () => null)).toEqual({ standard: "qwen38" });
  });

  it("leaves a ladder that names or prices produced alone", () => {
    const ladder = { basic: "cheap", standard: "mid", advanced: "dear" };
    expect(offloadLadder(localProvider(), ladder)).toEqual(ladder);
  });

  it("never adds a rung the person set themselves out of the way", () => {
    expect(offloadLadder(localProvider(), { basic: "qwen38-think" })).toEqual({
      basic: "qwen38-think",
    });
  });
});

describe("a free local account is reachable", () => {
  const pick = (ladder: PoolAccount["ladder"], capability: "standard" | "advanced") =>
    pickAccount({
      accounts: [ahead(), localAccount({ ladder })],
      current: onClaude,
      capability,
      paidUse: "stretch",
      spentTodayUsd: 0,
      dailyCapUsd: 5,
    });

  it("wins the pick for ordinary work once it has a rung", () => {
    expect(pick({ standard: "qwen38" }, "standard")).toMatchObject({
      selection: { instanceId: "local", model: "qwen38" },
      billing: "free",
    });
  });

  it("could never be picked while the ladder was empty", () => {
    expect(pick({}, "standard")).toBeNull();
  });

  it("is not offered hard work on an unknown model", () => {
    expect(pick({ standard: "qwen38" }, "advanced")).toBeNull();
  });
});
