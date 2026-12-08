// Build-time opt-in only: ordinary previews must never inherit an upstream feed.
export const CODEWRENCH_WINDOWS_UPDATE_FEED =
  "https://github.com/support318/codewrench-downloads/releases/latest/download/";

export const CODEWRENCH_MAC_UPDATE_FEED =
  "https://github.com/support318/codewrench-mac-downloads/releases/latest/download/";

export function validateCodewrenchFeedUrl(raw: string): string {
  const url = new URL(raw);
  const normalized = url.href.endsWith("/") ? url.href : `${url.href}/`;
  if (normalized === CODEWRENCH_WINDOWS_UPDATE_FEED || normalized === CODEWRENCH_MAC_UPDATE_FEED)
    return normalized;
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.hostname === "t3.codes" ||
    url.hostname.endsWith(".t3.codes") ||
    url.hostname === "github.com" ||
    url.hostname === "objects.githubusercontent.com" ||
    !url.pathname.startsWith("/codewrench/")
  ) {
    throw new Error(
      "CodeWrench updates require a dedicated HTTPS /codewrench/ feed without credentials, query, or fragment.",
    );
  }
  return url.href.endsWith("/") ? url.href : `${url.href}/`;
}

export function codewrenchPublishConfig(input: {
  feedUrl: string | undefined;
  platform: string;
  identity: string | undefined;
}) {
  if (!input.feedUrl?.trim()) return undefined;
  const url = validateCodewrenchFeedUrl(input.feedUrl.trim());
  if (input.platform === "win") {
    if (url !== CODEWRENCH_WINDOWS_UPDATE_FEED) {
      throw new Error("Windows updates require the public CodeWrench downloads feed.");
    }
    return { provider: "generic" as const, url, channel: "latest" };
  }
  if (
    input.platform !== "mac" ||
    url === CODEWRENCH_WINDOWS_UPDATE_FEED ||
    !/^Developer ID Application: .+ \([A-Z0-9]{10}\)$/.test(input.identity?.trim() ?? "")
  ) {
    throw new Error(
      "CodeWrench Mac updates require a Mac feed and an explicit Developer ID Application signing identity.",
    );
  }
  return {
    provider: "generic" as const,
    url,
    channel: "latest",
  };
}
