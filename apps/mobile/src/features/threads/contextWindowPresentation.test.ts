import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { describe, expect, it } from "vite-plus/test";

import { contextWindowDetail, contextWindowLabel } from "./contextWindowPresentation";

const usage = (overrides: Partial<ContextWindowSnapshot>): ContextWindowSnapshot =>
  ({
    usedTokens: 48_000,
    maxTokens: null,
    usedPercentage: null,
    compactsAutomatically: null,
    ...overrides,
  }) as ContextWindowSnapshot;

describe("context window ring", () => {
  it("reads as a percentage when the window size is known, otherwise as tokens", () => {
    expect(contextWindowLabel(usage({ maxTokens: 200_000, usedPercentage: 61.6 }))).toBe("62%");
    expect(contextWindowLabel(usage({}))).toBe("48k");
  });

  it("explains a nearly full window that does not compact itself", () => {
    expect(
      contextWindowDetail(usage({ usedTokens: 190_000, maxTokens: 200_000, usedPercentage: 95 })),
    ).toBe(
      "190k of 200k tokens used.\n\nThe window is nearly full. Send /compact to summarize the conversation.",
    );
    expect(contextWindowDetail(usage({ compactsAutomatically: true }))).toContain(
      "compacts the conversation on its own",
    );
  });
});
