import { describe, expect, it } from "@effect/vitest";

import { SHARED_BROWSER_POLICY } from "./computerLayout.ts";

const policy = JSON.parse(SHARED_BROWSER_POLICY) as {
  readonly URLBlocklist: ReadonlyArray<string>;
  readonly URLAllowlist: ReadonlyArray<string>;
};

describe("SHARED_BROWSER_POLICY", () => {
  it("keeps Gmail, local files and Chromium's own pages blocked", () => {
    for (const blocked of ["mail.google.com", "inbox.google.com", "file://*", "chrome://*"]) {
      expect(policy.URLBlocklist).toContain(blocked);
    }
  });

  it("lets Missive open", () => {
    expect(policy.URLBlocklist.some((entry) => entry.includes("missive"))).toBe(false);
  });

  it("allows only the toolbar pages the address bar needs", () => {
    expect(policy.URLAllowlist).toEqual([
      "chrome://omnibox-popup.top-chrome",
      "chrome://top-chrome",
    ]);
    expect(policy.URLAllowlist.some((entry) => entry.includes("settings"))).toBe(false);
  });
});
