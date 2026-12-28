import type { AgentTaskItem } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  HANDLED_SHOWN_MS,
  activeHandledNeedsYouResult,
  needsYouBlockRows,
  needsYouTargets,
  pruneHandledNeedsYou,
  recordHandledNeedsYou,
  resolveHomeNeedsYouExpanded,
  shouldShowNeedsYouSeeAll,
  summarizeNeedsYouRows,
  type HandledNeedsYouEntry,
} from "./home-needs-you";

describe("needsYouTargets", () => {
  const environments = [
    { environmentId: "a", label: "Server", connectionState: "connected" },
    { environmentId: "b", label: "Laptop", connectionState: "connected" },
    { environmentId: "c", label: "Old", connectionState: "disconnected" },
  ];

  it("reads every connected server, or only the one Home is scoped to", () => {
    expect(needsYouTargets(environments, null).map((env) => env.environmentId)).toEqual(["a", "b"]);
    expect(needsYouTargets(environments, "b").map((env) => env.environmentId)).toEqual(["b"]);
    expect(needsYouTargets(environments, "c")).toEqual([]);
  });
});

describe("needsYouBlockRows", () => {
  it("shows the first few and counts the rest", () => {
    const rows = [1, 2, 3, 4, 5].map((n) => ({ n }) as never);
    expect(needsYouBlockRows(rows, 3)).toMatchObject({ more: 2 });
    expect(needsYouBlockRows(rows, 3).shown).toHaveLength(3);
    expect(needsYouBlockRows(rows.slice(0, 2), 3)).toMatchObject({ more: 0 });
  });
});

describe("resolveHomeNeedsYouExpanded", () => {
  it("defaults to expanded and respects persisted collapse state", () => {
    expect(resolveHomeNeedsYouExpanded(undefined)).toBe(true);
    expect(resolveHomeNeedsYouExpanded(null)).toBe(true);
    expect(resolveHomeNeedsYouExpanded({})).toBe(true);
    expect(resolveHomeNeedsYouExpanded({ homeNeedsYouExpanded: true })).toBe(true);
    expect(resolveHomeNeedsYouExpanded({ homeNeedsYouExpanded: false })).toBe(false);
  });
});

describe("shouldShowNeedsYouSeeAll", () => {
  it("shows See All when collapsed even with 1-3 items, and when expanded only if more > 0", () => {
    expect(shouldShowNeedsYouSeeAll({ expanded: true, more: 0 })).toBe(false);
    expect(shouldShowNeedsYouSeeAll({ expanded: true, more: 2 })).toBe(true);
    expect(shouldShowNeedsYouSeeAll({ expanded: false, more: 0 })).toBe(true);
    expect(shouldShowNeedsYouSeeAll({ expanded: false, more: 2 })).toBe(true);
  });
});

describe("summarizeNeedsYouRows", () => {
  const row = (
    need: AgentTaskItem["need"],
    accessKind?: "sign-in" | "spend" | "secret",
  ): { readonly item: Pick<AgentTaskItem, "need" | "access"> } => ({
    item: accessKind
      ? {
          need,
          access: {
            kind: accessKind,
            requestId: "req-1",
            service: "GitHub",
            url: null,
            amountUsd: null,
            reason: null,
          },
        }
      : { need },
  });

  it("returns an empty string when nothing waits", () => {
    expect(summarizeNeedsYouRows([])).toBe("");
  });

  it("summarizes approvals and questions with compact pluralized labels", () => {
    expect(summarizeNeedsYouRows([row("approval"), row("approval"), row("input")])).toBe(
      "2 approvals \u00b7 1 question",
    );
  });

  it("prioritizes access kind over fallback need on sign-in, spend, and secret items", () => {
    expect(
      summarizeNeedsYouRows([
        row("input", "sign-in"),
        row("approval", "spend"),
        row("approval", "spend"),
        row("approval", "secret"),
      ]),
    ).toBe("1 sign-in \u00b7 2 spends \u00b7 1 secret");
  });

  it("includes plans, check-ins, failures, and uncertain/other items cleanly", () => {
    expect(
      summarizeNeedsYouRows([
        row("plan"),
        row("check-in"),
        row("failed"),
        row("failed"),
        row("uncertain"),
      ]),
    ).toBe("1 plan \u00b7 1 check-in \u00b7 2 failed \u00b7 1 other");
    expect(summarizeNeedsYouRows([row(null)])).toBe("1 item");
    expect(summarizeNeedsYouRows([row(null), row("uncertain")])).toBe("2 items");
  });
});

describe("handled Needs you expiry", () => {
  it("keeps handled results for 10 minutes and expires stale entries", () => {
    const start = 1_000_000;
    let map: ReadonlyMap<string, HandledNeedsYouEntry> = new Map();
    map = recordHandledNeedsYou(map, "home|thread:1|r1", "Approved", start);
    expect(activeHandledNeedsYouResult(map, "home|thread:1|r1", start + HANDLED_SHOWN_MS - 1)).toBe(
      "Approved",
    );
    expect(
      activeHandledNeedsYouResult(map, "home|thread:1|r1", start + HANDLED_SHOWN_MS),
    ).toBeNull();

    // Preserves identity when nothing expired.
    expect(pruneHandledNeedsYou(map, start + 60_000)).toBe(map);

    // Evicts expired entries once HANDLED_SHOWN_MS elapses.
    const pruned = pruneHandledNeedsYou(map, start + HANDLED_SHOWN_MS);
    expect(pruned.size).toBe(0);
  });

  it("prunes expired entries whenever a new card is handled", () => {
    const start = 1_000_000;
    let map: ReadonlyMap<string, HandledNeedsYouEntry> = new Map();
    map = recordHandledNeedsYou(map, "old", "Approved", start);
    map = recordHandledNeedsYou(map, "fresh", "Denied", start + HANDLED_SHOWN_MS + 5_000);
    expect(map.has("old")).toBe(false);
    expect(map.get("fresh")?.result).toBe("Denied");
  });
});
