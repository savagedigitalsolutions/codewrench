import { describe, expect, it } from "vite-plus/test";

import { serverBuildStamp } from "./serverBuild.ts";

describe("serverBuildStamp", () => {
  it("is the stamp the build embedded", () => {
    expect(serverBuildStamp("a043c8b53", "2026-11-03T19:05:00.000Z")).toEqual({
      commit: "a043c8b53",
      committedAt: "2026-11-03T19:05:00.000Z",
    });
  });

  it("is absent from source runs and unstamped builds", () => {
    // Tests run from source, where nothing was embedded.
    expect(serverBuildStamp()).toBeNull();
    expect(serverBuildStamp("", "")).toBeNull();
    expect(serverBuildStamp("a043c8b53", "not a date")).toBeNull();
  });
});
