import { type ModelSelection, ProviderInstanceId } from "@t3tools/contracts";
import { type AccountMeter, meterTone } from "@t3tools/shared/accountMeters";
import { describe, expect, it } from "vite-plus/test";

import { placeFromOrg } from "./AccountPlacement.ts";
import { isRebalanced, planRebalance, type RebalanceOwner } from "./AccountRebalance.ts";

const meter = (
  instanceId: string,
  name: string,
  usedPercent: number | null,
  family: AccountMeter["family"] = "claude",
  lockedOut = false,
): AccountMeter => ({
  instanceId,
  name,
  family,
  usedPercent,
  resetsAt: null,
  lockedOut,
  tone: meterTone(usedPercent, lockedOut),
  trackedElsewhere: null,
});

const opus = (instanceId: string) =>
  ({ instanceId, model: "claude-opus-5-5" }) as unknown as ModelSelection;

const owner = (
  current: ModelSelection | null,
  lastMove: ModelSelection | null = null,
): RebalanceOwner => ({
  agentId: "org:sales",
  name: "Sales",
  fields: [{ field: "modelSelection", current, org: opus("claudeAgent"), lastMove }],
});

const offersAll = () => true;

describe("planRebalance", () => {
  it("moves an owner off an account past 80% to the sibling with room", () => {
    const moves = planRebalance({
      owners: [owner(opus("claudeAgent"))],
      meters: [meter("claudeAgent", "Claude", 84), meter("claude-2", "Claude 2", 20)],
      offers: offersAll,
    });
    expect(moves).toHaveLength(1);
    expect(moves[0]!.to.instanceId).toBe("claude-2");
    expect(moves[0]!.reason).toBe("Claude at 84% this week; Claude 2 at 20%");
  });

  it("leaves an owner Owner moved by hand alone", () => {
    const hand = { ...opus("claude-2"), model: "claude-sonnet-5-5" } as ModelSelection;
    const moves = planRebalance({
      owners: [owner(hand)],
      meters: [meter("claudeAgent", "Claude", 99), meter("claude-2", "Claude 2", 90)],
      offers: offersAll,
    });
    expect(moves).toEqual([]);
  });

  it("stays when the sibling has no room, is unknown, is another family or lacks the model", () => {
    const current = opus("claudeAgent");
    for (const meters of [
      [meter("claudeAgent", "Claude", 90), meter("claude-2", "Claude 2", 85)],
      [meter("claudeAgent", "Claude", 90), meter("claude-2", "Claude 2", null)],
      [meter("claudeAgent", "Claude", 90), meter("codex", "Codex", 5, "chatgpt")],
    ]) {
      expect(planRebalance({ owners: [owner(current)], meters, offers: offersAll })).toEqual([]);
    }
    expect(
      planRebalance({
        owners: [owner(current)],
        meters: [meter("claudeAgent", "Claude", 90), meter("claude-2", "Claude 2", 10)],
        offers: (instanceId) => instanceId !== "claude-2",
      }),
    ).toEqual([]);
  });

  it("moves a locked-out owner even when its weekly number is missing", () => {
    const moves = planRebalance({
      owners: [owner(opus("claudeAgent"))],
      meters: [meter("claudeAgent", "Claude", null, "claude", true), meter("claude-2", "C2", 5)],
      offers: offersAll,
    });
    expect(moves.map((move) => move.to.instanceId)).toEqual(["claude-2"]);
  });

  it("moves its own move back once the organisation's account has room, not before", () => {
    const moved = opus("claude-2");
    const back = planRebalance({
      owners: [owner(moved, moved)],
      meters: [meter("claudeAgent", "Claude", 3), meter("claude-2", "Claude 2", 60)],
      offers: offersAll,
    });
    expect(back.map((move) => move.to.instanceId)).toEqual(["claudeAgent"]);
    expect(
      planRebalance({
        owners: [owner(moved, moved)],
        meters: [meter("claudeAgent", "Claude", 82), meter("claude-2", "Claude 2", 60)],
        offers: offersAll,
      }),
    ).toEqual([]);
    expect(
      planRebalance({
        owners: [owner(moved, moved)],
        meters: [meter("claudeAgent", "Claude", null), meter("claude-2", "Claude 2", 60)],
        offers: offersAll,
      }),
    ).toEqual([]);
  });

  it("does not touch an owner on the sibling that the rebalance did not put there", () => {
    expect(
      planRebalance({
        owners: [owner(opus("claude-2"))],
        meters: [meter("claudeAgent", "Claude", 3), meter("claude-2", "Claude 2", 60)],
        offers: offersAll,
      }),
    ).toEqual([]);
  });

  it("uses model-scoped meters so 3P Antigravity exhaustion does not rebalance a Gemini owner", () => {
    const geminiSelection = (instanceId: string) => ({
      instanceId: ProviderInstanceId.make(instanceId),
      model: "gemini-4-neon",
    });
    const thirdPartySelection = (instanceId: string) => ({
      instanceId: ProviderInstanceId.make(instanceId),
      model: "claude-opus-4-6-thinking",
    });
    const geminiOwner: RebalanceOwner = {
      agentId: "org:eng",
      name: "Engineering",
      fields: [
        {
          field: "modelSelection",
          current: geminiSelection("agy-1"),
          org: geminiSelection("agy-1"),
          lastMove: null,
        },
      ],
    };
    const thirdPartyOwner: RebalanceOwner = {
      agentId: "org:sales",
      name: "Sales",
      fields: [
        {
          field: "modelSelection",
          current: thirdPartySelection("agy-1"),
          org: thirdPartySelection("agy-1"),
          lastMove: null,
        },
      ],
    };

    const overviewMeters = [
      meter("agy-1", "Antigravity 1", 95, "antigravity"),
      meter("agy-2", "Antigravity 2", 12, "antigravity"),
    ];
    const meterFor = (instanceId: string, model: string) => {
      if (instanceId === "agy-1") {
        return model.includes("gemini")
          ? meter("agy-1", "Antigravity 1", 10, "antigravity")
          : meter("agy-1", "Antigravity 1", 95, "antigravity", true);
      }
      return meter("agy-2", "Antigravity 2", 12, "antigravity");
    };

    const moves = planRebalance({
      owners: [geminiOwner, thirdPartyOwner],
      meters: overviewMeters,
      meterFor,
      offers: offersAll,
    });
    expect(moves.map((m) => [m.agentId, m.to.instanceId])).toEqual([["org:sales", "agy-2"]]);
  });
});

describe("planRebalance after a restart or an org.json edit", () => {
  it("leaves its move in place while no usage reading has landed after a start", () => {
    const moved = opus("claude-2");
    expect(
      planRebalance({
        owners: [owner(moved, moved)],
        meters: [meter("claudeAgent", "Claude", null), meter("claude-2", "Claude 2", null)],
        offers: offersAll,
      }),
    ).toEqual([]);
  });

  it("takes an owner it moved to the account org.json now names, once that account has room", () => {
    const moved = opus("claude-2");
    const edited: RebalanceOwner = {
      agentId: "org:sales",
      name: "Sales",
      fields: [{ field: "modelSelection", current: moved, org: opus("claude-3"), lastMove: moved }],
    };
    const meters = (claude3: number | null) => [
      meter("claudeAgent", "Claude", 91),
      meter("claude-2", "Claude 2", 57),
      meter("claude-3", "Claude 3", claude3),
    ];
    expect(
      planRebalance({ owners: [edited], meters: meters(10), offers: offersAll }).map(
        (move) => move.to,
      ),
    ).toEqual([opus("claude-3")]);
    for (const used of [null, 85]) {
      expect(planRebalance({ owners: [edited], meters: meters(used), offers: offersAll })).toEqual(
        [],
      );
    }
  });
});

describe("placeFromOrg", () => {
  const moved = opus("claude-2");

  it("keeps an owner where the rebalance put it while org.json's account is not known to have room", () => {
    expect(
      placeFromOrg({
        current: moved,
        org: opus("claudeAgent"),
        lastMove: moved,
        orgHasRoom: false,
      }),
    ).toEqual(moved);
    // A deliberate edit to an account that is not known to have room waits for the rebalance.
    expect(
      placeFromOrg({ current: moved, org: opus("claude-3"), lastMove: moved, orgHasRoom: false }),
    ).toEqual(moved);
  });

  it("applies org.json's account once it has room", () => {
    for (const org of [opus("claudeAgent"), opus("claude-3")]) {
      expect(placeFromOrg({ current: moved, org, lastMove: moved, orgHasRoom: true })).toEqual(org);
    }
  });

  it("applies org.json when the rebalance did not put the owner there or the model changed", () => {
    const org = opus("claudeAgent");
    // Never moved, moved by hand afterwards, or no current selection.
    expect(placeFromOrg({ current: moved, org, lastMove: null, orgHasRoom: false })).toEqual(org);
    expect(
      placeFromOrg({ current: moved, org, lastMove: opus("claude-3"), orgHasRoom: false }),
    ).toEqual(org);
    expect(placeFromOrg({ current: null, org, lastMove: moved, orgHasRoom: false })).toEqual(org);
    // org.json names another model: the model is org.json's to choose.
    const sonnet = { ...org, model: "claude-sonnet-5-5" } as ModelSelection;
    expect(
      placeFromOrg({ current: moved, org: sonnet, lastMove: moved, orgHasRoom: false }),
    ).toEqual(sonnet);
  });
});

describe("isRebalanced", () => {
  it("covers the Director and the owners that report to it", () => {
    expect(isRebalanced({ key: "director", reportsTo: null })).toBe(true);
    expect(isRebalanced({ key: "director", managed: true, reportsTo: null })).toBe(true);
    expect(isRebalanced({ key: "acme-sales", reportsTo: "director" })).toBe(true);
  });

  it("leaves alone an entry the loader does not manage or that sits outside the Director's team", () => {
    expect(isRebalanced({ key: "career-apply", managed: false, reportsTo: null })).toBe(false);
    expect(isRebalanced({ key: "director", managed: false, reportsTo: null })).toBe(false);
    expect(isRebalanced({ key: "acme-sales", managed: false, reportsTo: "director" })).toBe(false);
    expect(isRebalanced({ key: "helper", reportsTo: "acme-sales" })).toBe(false);
    expect(isRebalanced({ key: "solo", reportsTo: null })).toBe(false);
  });
});
