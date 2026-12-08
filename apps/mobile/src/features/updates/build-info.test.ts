import { describe, expect, it } from "vite-plus/test";

import { describeAppUpdate, describeServerBuild } from "./build-info";

describe("build info", () => {
  it("names the running bundle", () => {
    expect(describeAppUpdate({ updateId: null, createdAt: null, isEmbeddedLaunch: true })).toBe(
      "Built into this install",
    );
    expect(
      describeAppUpdate({
        updateId: "c434cd30-cb82-4ff1-a0ec-f711b1b14fda",
        createdAt: new Date("2026-11-04T00:32:31.582Z"),
        isEmbeddedLaunch: false,
      }),
    ).toBe("c434cd30 · 2026-11-04 00:32 UTC");
  });

  it("shows the server version with its commit when the build is stamped", () => {
    expect(describeServerBuild({ serverVersion: "0.0.21" })).toBe("0.0.21");
    expect(
      describeServerBuild({
        serverVersion: "0.0.21",
        serverBuild: { commit: "905be726d0000", committedAt: "2026-11-10T05:40:12Z" },
      }),
    ).toBe("0.0.21 · 905be72 · 2026-11-10 05:40 UTC");
  });
});
