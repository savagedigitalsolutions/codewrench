import { describe, expect, it } from "vite-plus/test";

import { truncateAtWord } from "./String.ts";

describe("truncateAtWord", () => {
  it("leaves text that fits alone", () => {
    expect(truncateAtWord("  Two pull requests are ready.  ", 40)).toBe(
      "Two pull requests are ready.",
    );
  });

  it("cuts at the last space and stays within the limit, ellipsis included", () => {
    const cut = truncateAtWord("Two pull requests are ready for review", 20);
    expect(cut).toBe("Two pull requests…");
    expect(cut.length).toBeLessThanOrEqual(20);
  });

  it("cuts a single long word where it must, without splitting an emoji", () => {
    expect(truncateAtWord("a".repeat(30), 10)).toBe(`${"a".repeat(9)}…`);
    expect(truncateAtWord(`${"a".repeat(8)}😀😀`, 10)).toBe(`${"a".repeat(8)}…`);
  });
});
