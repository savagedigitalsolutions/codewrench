import { describe, expect, it } from "vite-plus/test";

import { resolveBuildStamp } from "./build-stamp.ts";

const SHA = "a043c8b53a043c8b53a043c8b53a043c8b53a043";

describe("resolveBuildStamp", () => {
  it("stamps HEAD with its commit time in UTC", () => {
    const calls: string[][] = [];
    const stamp = resolveBuildStamp({
      env: {},
      git: (args) => {
        calls.push([...args]);
        return args[0] === "rev-parse" ? `${SHA}\n` : "2026-11-03T14:05:00-05:00";
      },
    });
    expect(stamp).toEqual({ commit: SHA, committedAt: "2026-11-03T19:05:00.000Z" });
    expect(calls[0]).toEqual(["rev-parse", "--verify", "HEAD^{commit}"]);
  });

  it("uses the named commit when the build is not in its checkout", () => {
    const calls: string[][] = [];
    resolveBuildStamp({
      env: { CODEWRENCH_BUILD_COMMIT: " a043c8b53 " },
      git: (args) => {
        calls.push([...args]);
        return args[0] === "rev-parse" ? SHA : "2026-11-03T19:05:00Z";
      },
    });
    expect(calls[0]).toEqual(["rev-parse", "--verify", "a043c8b53^{commit}"]);
  });

  it("stays silent without git or with nonsense", () => {
    expect(
      resolveBuildStamp({
        env: {},
        git: () => {
          throw new Error("not a git repository");
        },
      }),
    ).toBeNull();
    expect(resolveBuildStamp({ env: {}, git: () => "HEAD" })).toBeNull();
    expect(
      resolveBuildStamp({ env: {}, git: (args) => (args[0] === "rev-parse" ? SHA : "soon") }),
    ).toBeNull();
  });
});
