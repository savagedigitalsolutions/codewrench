import { isBrowserName } from "@t3tools/shared/waysToBlockedApps";

/** The browser in a window's title, after the page's own. */
export const BROWSER_IN_TITLE =
  /^(?:google chrome|chromium|microsoft edge|mozilla firefox|firefox|brave|opera|vivaldi|arc|safari|comet)\b/iu;

/** What programs that show web pages are called: bundle ids on a Mac, executables on Windows. */
const BROWSER_IDS =
  /^(?:com\.google\.chrome|org\.chromium\.|com\.apple\.safari|org\.mozilla\.(?:firefox|nightly)|com\.microsoft\.edgemac|com\.brave\.browser|com\.operasoftware\.|com\.vivaldi\.|company\.thebrowser\.|ai\.perplexity\.comet|com\.openai\.atlas|com\.duckduckgo\.|com\.kagi\.|app\.zen-browser|net\.waterfox|io\.gitlab\.librewolf|(?:chrome|chromium|msedge|firefox|brave|opera|launcher_opera|vivaldi|arc|comet|atlas|duckduckgo|zen|waterfox|librewolf|iexplore)\.exe$)/iu;

/** Whether an app is a browser, so a page of it that cannot be read is a page nobody checked. */
export const isBrowser = ({ id, name }: { readonly id: string; readonly name: string }) =>
  BROWSER_IDS.test(id) || BROWSER_IN_TITLE.test(name.trim());

/**
 * Whether a window's title may be a web page's. Wider than `isBrowser`, for browsers that are not on
 * the list but say what they are.
 */
export const mayShowSites = (
  app: { readonly id: string; readonly name: string },
  title: string | null,
) =>
  isBrowser(app) ||
  isBrowserName(app.name) ||
  /browser/iu.test(app.name) ||
  (title ?? "").split(/\s+[-\u2013\u2014]\s+/u).some((part) => BROWSER_IN_TITLE.test(part));
