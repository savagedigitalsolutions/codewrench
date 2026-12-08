import { describe, expect, it } from "vite-plus/test";
import {
  codewrenchPublishConfig,
  CODEWRENCH_WINDOWS_UPDATE_FEED,
  CODEWRENCH_MAC_UPDATE_FEED,
  validateCodewrenchFeedUrl,
} from "./lib/codewrench-update-policy.ts";

describe("CodeWrench feed boundary", () => {
  it("requires a dedicated HTTPS location", () => {
    for (const url of [
      "http://updates.example.com/codewrench/mac/",
      "https://updates.t3.codes/codewrench/",
      "https://github.com/codewrench/",
      "https://user:secret@updates.example.com/codewrench/",
      "https://updates.example.com/latest/",
      "https://updates.example.com/codewrench/?token=secret",
      "https://updates.example.com/codewrench/#latest",
      "https://updates.example.com/codewrench/../t3/",
    ])
      expect(() => validateCodewrenchFeedUrl(url)).toThrow();
    expect(validateCodewrenchFeedUrl("https://updates.example.com/codewrench/mac")).toBe(
      "https://updates.example.com/codewrench/mac/",
    );
  });
  it("fails closed for unsigned, ad-hoc and non-Mac signed feed builds", () => {
    const feedUrl = "https://updates.example.com/codewrench/mac/";
    for (const identity of [undefined, "-", "Apple Development: Example (ABCDE12345)"]) {
      expect(() => codewrenchPublishConfig({ feedUrl, platform: "mac", identity })).toThrow();
    }
    const identity = "Developer ID Application: Example (ABCDE12345)";
    expect(() => codewrenchPublishConfig({ feedUrl, platform: "linux", identity })).toThrow();
    expect(codewrenchPublishConfig({ feedUrl, platform: "mac", identity })).toEqual({
      provider: "generic",
      url: feedUrl,
      channel: "latest",
    });
    expect(
      codewrenchPublishConfig({ feedUrl: undefined, platform: "mac", identity: "-" }),
    ).toBeUndefined();
  });
  it("allows the public Windows feed without requiring a Mac signing identity", () => {
    expect(
      codewrenchPublishConfig({
        feedUrl: CODEWRENCH_WINDOWS_UPDATE_FEED,
        platform: "win",
        identity: undefined,
      }),
    ).toEqual({ provider: "generic", url: CODEWRENCH_WINDOWS_UPDATE_FEED, channel: "latest" });
    for (const feedUrl of [
      "https://github.com/savagedigitalsolutions/codewrench/releases/latest/download/",
      "https://github.com/support318/codewrench-downloads/releases/latest/download/?token=secret",
      "https://updates.example.com/codewrench/mac/",
    ]) {
      expect(() =>
        codewrenchPublishConfig({ feedUrl, platform: "win", identity: undefined }),
      ).toThrow();
    }
    expect(() =>
      codewrenchPublishConfig({
        feedUrl: CODEWRENCH_WINDOWS_UPDATE_FEED,
        platform: "mac",
        identity: "Developer ID Application: Example (ABCDE12345)",
      }),
    ).toThrow();
  });
});

it("isolates public Mac and Windows feeds and requires Developer ID", () => {
  const feedUrl = CODEWRENCH_MAC_UPDATE_FEED;
  const identity = "Developer ID Application: Example Developer (TEAMID1234)";
  expect(codewrenchPublishConfig({ feedUrl, platform: "mac", identity })).toEqual({
    provider: "generic",
    url: feedUrl,
    channel: "latest",
  });
  for (const platform of ["win", "linux"])
    expect(() => codewrenchPublishConfig({ feedUrl, platform, identity })).toThrow();
  expect(() => codewrenchPublishConfig({ feedUrl, platform: "mac", identity: "-" })).toThrow();
  expect(() => validateCodewrenchFeedUrl(feedUrl + "?token=x")).toThrow();
  expect(() =>
    validateCodewrenchFeedUrl(feedUrl.replace("codewrench-mac-downloads", "workbench")),
  ).toThrow();
});
