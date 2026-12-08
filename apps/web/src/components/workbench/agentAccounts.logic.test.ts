import type { AgentApproval } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  threadSignInCards,
  describeUse,
  expiresIn,
  formatRunDuration,
  formatSpendAmount,
  watchTarget,
} from "./agentAccounts.logic";

describe("threadSignInCards", () => {
  const signIn = (id: string, threadId: string) =>
    ({
      _tag: "sign_in",
      id,
      agentId: "agent",
      agentLabel: "Agent",
      threadId,
      url: "https://example.com",
      host: "example.com",
      tabId: null,
      computerAgentId: null,
      wall: "login",
      createdAt: "2026-11-01T00:00:00.000Z",
    }) as AgentApproval;

  it("keeps only this thread's sign-in cards", () => {
    const spend = { ...signIn("spend", "one"), _tag: "spend" } as AgentApproval;
    const cards = threadSignInCards([signIn("mine", "one"), signIn("other", "two"), spend], "one");
    expect(cards.map((card) => card.id)).toEqual(["mine"]);
  });

  it("shows a shared card in every thread attached to it, and in no other", () => {
    const shared = {
      ...signIn("shared", "one"),
      alsoThreadIds: ["two"],
    } as unknown as AgentApproval;
    expect(threadSignInCards([shared], "two").map((card) => card.id)).toEqual(["shared"]);
    expect(threadSignInCards([shared], "three")).toEqual([]);
  });
});

describe("Watch", () => {
  it("prefers the newest browser tab, then a running terminal, else nothing", () => {
    expect(watchTarget(["tab-1", "tab-2"], ["term-1"])).toEqual({
      kind: "preview",
      tabId: "tab-2",
    });
    expect(watchTarget([], ["term-1", "term-2"])).toEqual({
      kind: "terminal",
      terminalId: "term-2",
    });
    expect(watchTarget([], [])).toBeNull();
  });
});

describe("run history and cards", () => {
  it("says how long a run took", () => {
    expect(formatRunDuration(45_000)).toBe("45s");
    expect(formatRunDuration(200_000)).toBe("3m 20s");
    expect(formatRunDuration(3_900_000)).toBe("1h 5m");
  });

  it("counts down to a card's expiry", () => {
    const now = Date.parse("2026-10-24T12:00:00Z");
    expect(expiresIn("2026-10-24T12:08:00Z", now)).toBe("Expires in 8 min");
    expect(expiresIn("2026-10-24T14:00:00Z", now)).toBe("Expires in 2 h");
    expect(expiresIn("2026-10-24T11:00:00Z", now)).toBe("Expires now");
  });

  it("formats an amount, and falls back for an unknown currency", () => {
    expect(formatSpendAmount("640.00", "USD")).toContain("640.00");
    expect(formatSpendAmount("5", "ZZ1")).toBe("5 ZZ1");
  });

  it("puts a use log line into words", () => {
    expect(describeUse({ outcome: "used", via: "file", agentLabel: "SEO agent" })).toBe(
      "Used as a file · SEO agent",
    );
    expect(describeUse({ outcome: "blocked", via: "typing", agentLabel: "Ops" })).toBe(
      "Refused: no access typed into a page · Ops",
    );
    expect(describeUse({ outcome: "denied", via: "owner", agentLabel: "Ops" })).toBe(
      "You denied · Ops",
    );
  });
});
