// Browsers for the hands probe. A server that cannot be reached says nothing about the helper.
import * as NodeChildProcess from "node:child_process";

/** The file did not arrive, so what needs it was not checked. Never thrown for a file that did. */
export class NotDownloaded extends Error {}

/**
 * Gives `download(url, file)`. All downloads together get `budgetMs`, so that a slow line leaves
 * the rest of the test its time.
 */
export function downloader(budgetMs, curl = "/usr/bin/curl") {
  let left = budgetMs;
  return (url, file) => {
    const { host } = new URL(url);
    // curl takes 0 as no limit at all.
    if (left < 1) throw new NotDownloaded(`no download time left for ${host}`);
    const limits = ["--connect-timeout", "20", "--max-time", (left / 1000).toFixed(3)];
    const started = performance.now();
    const { status, error } = NodeChildProcess.spawnSync(
      curl,
      ["-fsSL", ...limits, "-o", file, url],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
    left -= performance.now() - started;
    if (error) throw error;
    if (status !== 0) throw new NotDownloaded(`curl ended with ${status} for ${host}`);
  };
}
