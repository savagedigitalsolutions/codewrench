import type { HostComputerOs, HostWindow } from "@t3tools/contracts";

import type { HelperApp, HelperWindowInfo } from "./helperProtocol.ts";
import { type HostHelper, HostHelperError } from "./HostHelperProcess.ts";
import { isBrowser, mayShowSites } from "./browserApps.ts";
import { blockedPageCategory, isSameWindowTitle } from "./handsPolicy.ts";
import {
  BLOCKED_CATEGORY_LABELS,
  checkWindow,
  type OwnApp,
  type SessionApps,
} from "./hostControlPolicy.ts";

/**
 * What a window shows, judged by the page's real address where the helper can read one. Only a
 * helper that says `hands: true` can; with any other the title rule of `checkWindow` stays.
 */
export interface PageRules {
  readonly helper: HostHelper;
  readonly os: HostComputerOs;
  readonly allowed: SessionApps;
  readonly own: OwnApp;
  /** Where CodeWrench itself is served from. */
  readonly ownHosts: ReadonlyArray<string>;
}

export type OpenWindow = HostWindow & { readonly pid: number };

export type PageVerdict =
  | {
      readonly ok: true;
      readonly app: HelperApp;
      readonly title: string | null;
      readonly address: string | null;
      /** The windows it may be, the likeliest first. Every one of them was judged. */
      readonly windowIds: ReadonlyArray<string>;
      /** False for something hanging out of a window, such as a menu, that no list may show. */
      readonly sure: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      /** The page may be fine, but a browser did not say which it is. Trying later can work. */
      readonly unread?: true;
    };

export const ADDRESS_UNREAD =
  "The address of that page could not be read just now, so nothing was sent. If a side panel or the developer tools are open in that window, close them. Then look again.";

/** How long a page's address may take before it counts as not read. */
export const ADDRESS_TIMEOUT_MS = 5_000;

/** Runs a read again when it fails, once, as a busy browser often answers the second time. */
const twice = <A>(read: () => Promise<A>): Promise<A> => read().catch(read);

/**
 * The page in one window. Null when the app says it has none, so the title rule stands. Undefined
 * when a browser failed to say or has no window to ask about, so nobody knows which page it is. On
 * Windows a browser hides the page of a window that others cover. So for one `isBehind` the front
 * window, that it cannot tell is expected there, and the title rule stands. A busy browser still
 * counts as not read.
 */
export const readAddress = (
  rules: PageRules,
  app: HelperApp,
  windowId: string | undefined,
  isBehind = false,
): Promise<string | null | undefined> => {
  if (windowId === undefined) return Promise.resolve(isBrowser(app) ? undefined : null);
  const read = () =>
    rules.helper
      .request({ op: "pageAddress", pid: app.pid, appId: app.id, windowId }, ADDRESS_TIMEOUT_MS)
      .then(({ address }) => address)
      .catch((error: unknown) => {
        if (
          isBehind &&
          rules.helper.os === "windows" &&
          error instanceof HostHelperError &&
          error.code === "unsupported"
        )
          return null;
        throw error;
      });
  return isBrowser(app) ? twice(read).catch(() => undefined) : read().catch(() => null);
};

export const openWindows = async (
  rules: PageRules,
  app: Pick<HelperApp, "pid" | "id">,
): Promise<ReadonlyArray<OpenWindow>> => {
  const { windows } = await rules.helper.request({ op: "windows", appIds: [app.id] });
  return windows.filter((window) => window.pid === app.pid);
};

/** The window of an app that has its keyboard. */
export const frontOf = (windows: ReadonlyArray<OpenWindow>) =>
  windows.find((window) => window.focused && !window.minimized) ??
  windows.find((window) => !window.minimized);

export const pageCategory = (
  rules: PageRules,
  app: Pick<HelperApp, "id" | "name">,
  title: string | null,
  address: string | null,
) =>
  blockedPageCategory(
    { title, address, inBrowser: mayShowSites(app, title) },
    { ownHosts: rules.ownHosts },
  );

export const pageRefusal = (category: keyof typeof BLOCKED_CATEGORY_LABELS) =>
  `That page looks like ${BLOCKED_CATEGORY_LABELS[category]}, which agents never control.`;

const judge = (
  rules: PageRules,
  window: HelperWindowInfo,
  address: string | null,
  windowIds: ReadonlyArray<string> = [],
  sure = false,
): PageVerdict => {
  const verdict = checkWindow(window, rules.allowed, rules.own, (title) =>
    window.app === null ? null : pageCategory(rules, window.app, title, address),
  );
  return verdict.ok ? { ...verdict, title: window.title, address, windowIds, sure } : verdict;
};

const isCovered = (rules: PageRules, window: HelperWindowInfo) =>
  checkWindow(window, rules.allowed, rules.own, () => null).ok;

/**
 * The windows an address can be read for. Where an app that is no browser cannot list them there is
 * none to read, and the title rule stands. Undefined when a browser cannot.
 */
const windowsOf = (rules: PageRules, app: HelperApp) =>
  isBrowser(app)
    ? twice(() => openWindows(rules, app)).catch(() => undefined)
    : openWindows(rules, app).catch(() => []);

const UNREAD: PageVerdict = { ok: false, reason: ADDRESS_UNREAD, unread: true };

/** The window in front, where keys go. */
export async function judgeFront(
  rules: PageRules,
  front: HelperWindowInfo,
  isSecondLook = false,
): Promise<PageVerdict> {
  if (front.app === null || !isCovered(rules, front)) return judge(rules, front, null);
  const windows = await windowsOf(rules, front.app);
  if (windows === undefined) return UNREAD;
  const window = frontOf(windows);
  if (window === undefined) {
    // One with a title is there, only not listed. Without any, a browser has no page open.
    return isBrowser(front.app) && front.title !== null ? UNREAD : judge(rules, front, null);
  }
  const isSame = isSameWindowTitle(window.title, front.title);
  // Its title changed in between, or another window came forward: look at both again.
  if (!isSame && !isSecondLook) {
    return judgeFront(rules, await rules.helper.request({ op: "frontmost" }), true);
  }
  const address = await readAddress(rules, front.app, window.windowId);
  if (address === undefined) return UNREAD;
  if (isSame) return judge(rules, front, address, [window.windowId], true);
  // Nobody can tell whether that address is this window's. It can refuse, but not allow.
  const listed = judge(rules, { ...front, title: window.title }, address);
  return listed.ok ? judge(rules, front, null, [window.windowId]) : listed;
}

const holds = (window: OpenWindow, point: { readonly x: number; readonly y: number }) => {
  const { x, y, width, height } = window.bounds;
  return point.x >= x && point.x < x + width && point.y >= y && point.y < y + height;
};

/**
 * The window under a point, where a click goes. The system names it only by app and title, so when
 * several fit, each is judged by its own address and one blocked page refuses them all.
 */
export async function judgeAt(
  rules: PageRules,
  window: HelperWindowInfo,
  point: { readonly x: number; readonly y: number },
): Promise<PageVerdict> {
  if (window.app === null || !isCovered(rules, window)) return judge(rules, window, null);
  const windows = await windowsOf(rules, window.app);
  if (windows === undefined) return UNREAD;
  const open = windows.filter((one) => !one.minimized);
  const front = frontOf(open);
  const under = open.filter((one) => holds(one, point));
  const named = under.filter((one) => isSameWindowTitle(one.title, window.title));
  // A menu or a list hanging out of the front window is in none of them.
  const fits = named.length > 0 ? named : under.length > 0 ? under : front ? [front] : [];
  const likeliest = fits.toSorted((a, b) => Number(b === front) - Number(a === front));
  const windowIds = likeliest.map((one) => one.windowId);
  let found: PageVerdict | undefined;
  for (const one of likeliest) {
    // The window with the keyboard holds the point and its page was read and allowed. Only one that
    // is kept above all others could be pressed instead, and that one is still judged by its title.
    const isBehind = found !== undefined && front?.focused === true && likeliest[0] === front;
    const address = await readAddress(rules, window.app, one.windowId, isBehind);
    if (address === undefined) return UNREAD;
    const own = judge(rules, { ...window, title: one.title }, address);
    if (!own.ok) return own;
    const verdict = judge(rules, window, address, windowIds, named.length > 0);
    if (!verdict.ok) return verdict;
    found ??= verdict;
  }
  return found ?? (isBrowser(window.app) ? UNREAD : judge(rules, window, null));
}

/**
 * Brings the window a click goes to to the front. macOS uses the first click in any other window
 * only for that, so the click itself would be lost. True when it was not in front, and what is
 * under the point must be looked at again. A menu or panel stays as it is: it could close. A window
 * that does not come forward is no reason to stop, as the click then does that.
 */
export async function bringForward(
  rules: PageRules,
  page: Extract<PageVerdict, { readonly ok: true }>,
): Promise<boolean> {
  if (!page.sure) return false;
  const { pid, id: appId } = page.app;
  const windows = await openWindows(rules, page.app).catch(() => []);
  if (windows.some((one) => one.focused && page.windowIds.includes(one.windowId))) return false;
  const [windowId, ...others] = page.windowIds;
  // Which of several that look the same was meant is not known, so none is put before the others.
  await rules.helper
    .request(
      windowId === undefined || others.length > 0
        ? { op: "activateApp", pid, appId }
        : { op: "focusWindow", pid, appId, windowId },
    )
    .catch(() => undefined);
  return true;
}
