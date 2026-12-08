import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_MAX_SEARCH_TOKENS,
  TEXT_SEARCH_MATCH_SCORE,
  matchesAllSearchTokens,
  normalizeSearchPhrase,
  scoreTextSearchMatch,
  splitSearchHighlightSegments,
  tokenizeSearchQuery,
} from "./searchQuery.ts";

describe("tokenizeSearchQuery", () => {
  it("trims, lowercases, splits on whitespace, and deduplicates preserving order", () => {
    expect(tokenizeSearchQuery("  Mobile   OUTBOX\tmobile\nSync  ")).toEqual([
      "mobile",
      "outbox",
      "sync",
    ]);
  });

  it("returns an empty array for empty or whitespace-only queries", () => {
    expect(tokenizeSearchQuery("")).toEqual([]);
    expect(tokenizeSearchQuery("   \t\n  ")).toEqual([]);
  });

  it("caps unique tokens at DEFAULT_MAX_SEARCH_TOKENS by default and respects custom caps", () => {
    expect(DEFAULT_MAX_SEARCH_TOKENS).toBe(6);
    expect(tokenizeSearchQuery("one one two three four five six seven eight")).toEqual([
      "one",
      "two",
      "three",
      "four",
      "five",
      "six",
    ]);
    expect(tokenizeSearchQuery("alpha beta gamma delta", 2)).toEqual(["alpha", "beta"]);
    expect(tokenizeSearchQuery("alpha beta", 0)).toEqual([]);
  });
});

describe("normalizeSearchPhrase", () => {
  it("collapses internal whitespace and lowercases", () => {
    expect(normalizeSearchPhrase("  Mobile \t  Outbox \n Sync ")).toBe("mobile outbox sync");
    expect(normalizeSearchPhrase("   ")).toBe("");
  });
});

describe("matchesAllSearchTokens", () => {
  it("matches when all tokens appear in a single field regardless of word order", () => {
    expect(matchesAllSearchTokens(["Outbox sync stuck on mobile"], "mobile outbox")).toBe(true);
  });

  it("matches when tokens span across multiple fields such as project and thread title", () => {
    expect(
      matchesAllSearchTokens(["workbench", "Fix outbox queue", null], "workbench outbox"),
    ).toBe(true);
  });

  it("does not bridge a single token across adjacent field boundaries", () => {
    expect(matchesAllSearchTokens(["work", "bench"], "workbench")).toBe(false);
  });

  it("returns false when any token is missing or query is blank", () => {
    expect(matchesAllSearchTokens(["Fix outbox queue"], "mobile outbox")).toBe(false);
    expect(matchesAllSearchTokens(["Fix outbox queue"], "   ")).toBe(false);
    expect(matchesAllSearchTokens([null, undefined, ""], "outbox")).toBe(false);
  });

  it("accepts pre-tokenized token arrays", () => {
    expect(matchesAllSearchTokens(["Fix mobile", "feat/outbox"], ["mobile", "outbox"])).toBe(true);
    expect(matchesAllSearchTokens(["Fix mobile"], [])).toBe(false);
  });
});

describe("scoreTextSearchMatch", () => {
  it("orders contiguous primary > tokenized primary > secondary phrase > combined tokens > null", () => {
    const query = "mobile outbox";

    const primaryPhrase = scoreTextSearchMatch({
      primaryFields: ["Fix mobile outbox sync"],
      secondaryFields: ["workbench"],
      query,
    });
    const primaryTokensSingleField = scoreTextSearchMatch({
      primaryFields: ["Outbox sync on mobile"],
      secondaryFields: ["workbench"],
      query,
    });
    const primaryTokensSplitBranch = scoreTextSearchMatch({
      primaryFields: ["Fix outbox", "feat/mobile-sync"],
      secondaryFields: ["workbench"],
      query,
    });
    const secondaryPhraseInPreview = scoreTextSearchMatch({
      primaryFields: ["Sync investigation"],
      secondaryFields: ["The mobile outbox queue stalled"],
      query,
    });
    const crossFieldPhrase = scoreTextSearchMatch({
      primaryFields: ["outbox sync"],
      secondaryFields: ["mobile"],
      query,
    });
    const combinedTokens = scoreTextSearchMatch({
      primaryFields: ["Fix outbox queue"],
      secondaryFields: ["workbench mobile app"],
      query,
    });
    const partialMiss = scoreTextSearchMatch({
      primaryFields: ["Fix outbox queue"],
      secondaryFields: ["desktop app"],
      query,
    });

    expect(primaryPhrase).toBe(TEXT_SEARCH_MATCH_SCORE.primaryPhrase);
    expect(primaryTokensSingleField).toBe(TEXT_SEARCH_MATCH_SCORE.primaryTokens);
    expect(primaryTokensSplitBranch).toBe(TEXT_SEARCH_MATCH_SCORE.primaryTokens);
    expect(secondaryPhraseInPreview).toBe(TEXT_SEARCH_MATCH_SCORE.secondaryPhrase);
    expect(crossFieldPhrase).toBe(TEXT_SEARCH_MATCH_SCORE.secondaryPhrase);
    expect(combinedTokens).toBe(TEXT_SEARCH_MATCH_SCORE.combinedTokens);
    expect(partialMiss).toBeNull();

    expect(primaryPhrase!).toBeGreaterThan(primaryTokensSingleField!);
    expect(primaryTokensSingleField!).toBeGreaterThan(secondaryPhraseInPreview!);
    expect(secondaryPhraseInPreview!).toBeGreaterThan(combinedTokens!);
  });

  it("returns null for empty queries", () => {
    expect(
      scoreTextSearchMatch({
        primaryFields: ["Fix mobile outbox"],
        query: "   ",
      }),
    ).toBeNull();
  });
});

describe("splitSearchHighlightSegments", () => {
  it("highlights individual tokens in non-contiguous multi-word snippets", () => {
    expect(
      splitSearchHighlightSegments("The outbox fails on mobile devices", "mobile outbox"),
    ).toEqual([
      { text: "The ", highlighted: false, start: 0 },
      { text: "outbox", highlighted: true, start: 4 },
      { text: " fails on ", highlighted: false, start: 10 },
      { text: "mobile", highlighted: true, start: 20 },
      { text: " devices", highlighted: false, start: 26 },
    ]);
  });

  it("merges contiguous phrase matches cleanly", () => {
    expect(splitSearchHighlightSegments("Fix Mobile Outbox now", "mobile   outbox")).toEqual([
      { text: "Fix ", highlighted: false, start: 0 },
      { text: "Mobile Outbox", highlighted: true, start: 4 },
      { text: " now", highlighted: false, start: 17 },
    ]);
  });
});
