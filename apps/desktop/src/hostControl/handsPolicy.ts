// @effect-diagnostics nodeBuiltinImport:off -- Paths are only read as text here, for either system, whichever this runs on.
import * as NodePath from "node:path";

import type { HostComputerOs, HostElement, HostInstalledApp } from "@t3tools/contracts";
import {
  BANK_NAMES,
  type BlockedCategory,
  blockedCategoryOfAppName,
  blockedSiteCategory,
  blockedTitleCategory,
  isUnderSite,
  strictestCategory,
} from "@t3tools/shared/blockedApps";
import { menusShown } from "@t3tools/shared/openMenu";
import {
  ANSWERS,
  type ConfirmKind,
  EXPLAINS,
  isSendToMenu,
  isUnreadableName,
  nameReadings,
  NEUTRAL,
  plainName,
  riskOfReading,
  riskOfWarning,
} from "@t3tools/shared/riskyNames";
import {
  blockedCategoryOfMenu,
  chosenIn,
  nameOfFile,
  pressedByLetters,
  strictestWay,
  type Way,
  type WayScreen,
  wayOfClick,
  wayOfElement,
  wayOfEnter,
  wayOfOpening,
} from "@t3tools/shared/waysToBlockedApps";

import { BROWSER_IN_TITLE, isBrowser } from "./browserApps.ts";
import { oneLine } from "./dialogText.ts";

import {
  BLOCKED_CATEGORY_LABELS,
  blockedAppCategory,
  isOptInCategory,
  type OwnApp,
  type PolicyApp,
  type SessionApps,
} from "./hostControlPolicy.ts";

/**
 * The limits on working by name: which pages, targets, apps and files are refused, and which
 * controls wait for the owner's yes. Pure decisions, no side effects. The rules themselves are
 * written above `HostHandsAction` in the contract.
 */

// Pages

/** Sites that are fine apart from the part where people write to each other. */
const SITES_WITH_MESSAGES = [
  "facebook.com",
  "instagram.com",
  "linkedin.com",
  "x.com",
  "twitter.com",
  "tiktok.com",
  "reddit.com",
  "icloud.com",
  "zoom.us",
];
const MESSAGE_PATHS = new Set([
  "messages",
  "message",
  "messaging",
  "inbox",
  "direct",
  "chat",
  "dm",
  "conversations",
  "team-chat",
  "teamchat",
]);
/** People are answered from here too, though a site is not blocked for having them. */
const ANSWER_PATHS = new Set(["threads", "comments"]);
const MAIL_LABELS = new Set(["mail", "webmail", "email", "owa", "roundcube", "zimbra"]);
const MAIL_PATHS = new Set(["webmail", "roundcube", "owa", "zimbra", "squirrelmail"]);
/** Not `payments`: that is a list of them, as in the owner's own portal, not a page that pays. */
const PAY_PATHS = new Set(
  (
    "checkout checkouts secure-checkout guest-checkout pay pay-now pay-invoice payment " +
    "make-payment make-a-payment"
  ).split(" "),
);
const BANK_PATH = /^(?:(?:online|internet|mobile|net|e)[-_]?)?banking$/u;
/** Pages about paying, not pages that pay. */
const READING_LABELS = new Set("docs developer developers help support blog news".split(" "));
/** The same as a part of an address, for all that comes after it. Shops sell under `/support`. */
const READING_PATHS = new Set("docs developer developers help blog news wiki".split(" "));
const CODE_HOSTS = ["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"];
/** Where an address names somebody's work, a package or a subject, by how its path starts. */
const NAMED_WORK: ReadonlyArray<readonly [site: string, path: RegExp]> = [
  ["figma.com", /^\/(?:design|file|board|proto)\//u],
  // The workspace comes first there.
  ["linear.app", /^\/[^/]+\/team\//u],
  ["npmjs.com", /^\/package\//u],
  ["stackoverflow.com", /^\/questions\//u],
];
/** A file somebody reads. What its folders are called says nothing. */
const SOURCE_FILE =
  /\.(?:[cm]?[jt]sx?|json|css|scss|mdx?|txt|py|rb|go|rs|java|kt|swift|sql|ya?ml|toml|sh)$/u;
/** A bank is too often a river's or a venue's: only names built like a bank's count. */
const BANK_NAME =
  /^(?:my)?bank(?!head|sy|sia|stown|side|sphoto|rate|rupt|less|note|shot|roll)|banking(?!dive|journal|news)|bank(?:online|us|usa|na|fcu)?$|creditunion$|fcu$/u;
/**
 * A riverbank is a place and a databank a list. Banks have these words in their names too, so they
 * count only as all there is before "bank". Burbank, food banks and biobanks are no banks in any name.
 */
const NO_BANK =
  /^(?:river|fair|mil|world|data|image|power|toy|book|job|question|test|phone)bank|(?:bur|food|blood|milk|photo|seed|bio)bank/gu;
const isBankName = (label: string) => BANK_NAME.test(label.replace(NO_BANK, ""));
/** What people call the address of their own password vault. */
const VAULT_LABELS = new Set(["vault", "vaultwarden", "bitwarden", "passbolt", "passwords"]);
/** A vault's name as a whole section of a title. An article about one says more than that. */
const VAULT_TITLE = /^(?:vaultwarden|bitwarden|passbolt|1password|lastpass)(?: web)?(?: vault)?$/iu;
/**
 * The day off, where it cannot be the end of a bank's name: at the start of a title or a section of
 * it, or after one of these. "US" is not among them, as US Bank is a bank. Nor do they count where
 * they end one, as in National Australia Bank and Allied Irish Bank.
 */
const BANK_HOLIDAY = new RegExp(
  "(?<=^\\s*|\\s[-\u2013\u2014|]\\s+|(?<![\\p{L}\\p{N}])(?<!(?:national|allied|anglo)\\s+)(?:" +
    "uk|united kingdom|britain|british|england|english|wales|welsh|scotland|scottish|ireland|irish|" +
    "india|australia|new zealand|canada|france|germany|italy|spain|" +
    "spring|summer|autumn|winter|easter|christmas|" +
    "january|february|march|april|may|june|july|august|september|october|november|december|" +
    "the|a|this|next|last|every|all|upcoming)\\s+)bank holidays?\\b",
  "giu",
);
/** What a title says about which part of a site with messages this is. */
const PRIVATE_TITLE = /\b(?:e?mail|inbox|messenger|messages|messaging|chats?|conversations)\b/iu;

export interface PagePolicyOptions {
  /** Hosts CodeWrench itself is served from: an agent must not answer its own prompts there. */
  readonly ownHosts?: ReadonlyArray<string>;
}

const bareHost = (host: string) => host.toLowerCase().replace(/\.+$/u, "");
/** The name in `www.example.co.uk` that its owner registered: `example`. */
const registeredName = (labels: ReadonlyArray<string>) => {
  const second = labels.length > 2 && /^(?:com?|org|net|gov|ac)$/u.test(labels.at(-2)!);
  return labels.at(second && labels.at(-1)!.length === 2 ? -3 : -2) ?? "";
};

/** Every word looked for is plain ASCII, so only those escapes matter, however often repeated. */
function unescaped(text: string): string {
  for (let round = 0, before = ""; round < 5 && before !== text; round += 1) {
    before = text;
    text = text.replace(/%([0-7][\da-f])/giu, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
  }
  return text.toLowerCase();
}
const FILE_ENDING = /\.[a-z][a-z\d]{1,4}$/u;
/** `Inbox.php;id=1` is `inbox`. */
const stemOf = (part: string) => part.replace(/;.*$/u, "").replace(FILE_ENDING, "");
const segmentsOf = (url: URL): ReadonlyArray<string> =>
  unescaped(`${url.pathname}/${url.hash.replace(/^#!?/u, "")}`)
    .split(/[/\\?&]/u)
    .map(stemOf)
    .filter(Boolean);
const partsOf = (path: string) => path.split(/[/\\?&]/u).filter(Boolean);
const paysOrBanks = (part: string) => PAY_PATHS.has(part) || BANK_PATH.test(part);
/**
 * Whether a path ends in a file somebody reads, so what its folders are called says nothing. The
 * server may answer `/checkout.php/a.js` and `/checkout;a.js` with its checkout, so those are none.
 */
function isSourceFile(path: string): boolean {
  const parts = partsOf(path.split(/[?&]/u)[0]!).map((part) => part.replace(/;.*$/u, ""));
  const file = parts.pop() ?? "";
  if (parts.some((part) => FILE_ENDING.test(part))) return false;
  return SOURCE_FILE.test(file) && !paysOrBanks(stemOf(file));
}
/** Whether a page pays or banks, by any part of its address that does not only read about it. */
function isPayPath(url: URL): boolean {
  const isShopAdmin = url.hostname.startsWith("admin.");
  const path = unescaped(url.pathname);
  const hash = unescaped(url.hash.replace(/^#!?/u, ""));
  if (hash === "checkout" && !partsOf(path).some((part) => READING_PATHS.has(part))) return true;
  return [path, hash.startsWith("/") ? hash : ""].some((text) => {
    if (isSourceFile(text)) return false;
    const parts = partsOf(text);
    const reads = parts.findIndex((part) => READING_PATHS.has(part));
    return parts
      .slice(0, reads === -1 ? undefined : reads)
      .map(stemOf)
      .some((part, index, all) => {
        if (isShopAdmin && all[index - 1] === "settings") return false;
        // One record in a site's own admin, as in `/admin/payment/123`.
        if (all[index - 1] === "admin" && index === all.length - 2) return false;
        return paysOrBanks(part);
      });
  });
}
/** Whether somebody's own password vault is there. They run these under any name of their own. */
function isVault(url: URL, labels: ReadonlyArray<string>, segments: ReadonlyArray<string>) {
  const below = labels.slice(0, Math.max(0, labels.lastIndexOf(registeredName(labels))));
  return (
    below.some((label) => VAULT_LABELS.has(label)) ||
    (below.includes("keeper") && segments[0] === "vault") ||
    /^#!?\/vault/u.test(unescaped(url.hash))
  );
}
/** Names of what somebody searched for, which says nothing about the page. */
const SEARCHED = new Set(
  "q query search search_query s k term keyword keywords text wd field-keywords find_desc".split(
    " ",
  ),
);
/** What a query picks, as in `?tab=messages` or `?inbox`. Its names alone only label a value. */
const picksOf = (url: URL): ReadonlyArray<string> =>
  `${url.search.slice(1)}&${url.hash.replace(/^#!?/u, "").replace(/^.*\?/u, "")}`
    .split("&")
    .flatMap((pair) => {
      const [name = "", value = ""] = pair.split(/=(.*)/su);
      const label = name.toLowerCase();
      if (value && (SEARCHED.has(label) || (label === "p" && /search/iu.test(url.pathname)))) {
        return [];
      }
      return unescaped(value || name).split(/[/\\?]/u);
    })
    .map(stemOf);
/** An escape that no reader agrees on, so what the address names is not known for sure. */
function hasBrokenEscapes(url: URL): boolean {
  try {
    decodeURIComponent(url.pathname);
    return false;
  } catch {
    return true;
  }
}

interface ReadAddress {
  readonly url: URL;
  /** Only the site was given, as Safari's address bar does, so the path is unknown. */
  readonly siteOnly: boolean;
}

/**
 * Browsers report an address in several shapes: whole, or as their address bar shows it, with the
 * scheme left off or spaces decoded. Null means it says nothing about the page.
 */
function readAddress(address: string): ReadAddress | null {
  const text = address
    .trim()
    .replace(/^view-source:/iu, "")
    .replace(/^(?:blob|filesystem):(?=https?:)/iu, "");
  if (/^about:/iu.test(text)) {
    if (/^about:(?:blank|srcdoc|newtab|home|privatebrowsing)?(?:[?#]|$)/iu.test(text)) return null;
    const url = URL.parse(text);
    if (url === null) return null;
    const reading = /^reader$/iu.test(url.pathname) ? url.searchParams.get("url") : null;
    return reading && /^https?:/iu.test(reading) ? readAddress(reading) : { url, siteOnly: false };
  }
  if (/^(?:data|javascript|blob):/iu.test(text)) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(text);
  if (!hasScheme && /\s/u.test(text.split(/[/?#]/u)[0]!)) return null;
  const url = URL.parse(hasScheme ? text : `https://${text}`);
  if (url === null || text === "") return null;
  if (!hasScheme && !/[.:]/u.test(url.host) && url.hostname !== "localhost") return null;
  return { url, siteOnly: !hasScheme && !/[/?#]./u.test(text) };
}

const isWeb = (url: URL) => url.protocol === "https:" || url.protocol === "http:";

const isLoopback = (host: string) =>
  isUnderSite(host, "localhost") ||
  host.startsWith("127.") ||
  ["0.0.0.0", "[::]", "[::1]"].includes(host) ||
  host.startsWith("[::ffff:7f");

/** Whether CodeWrench is served there, under any spelling of this computer's own name. */
function isOwnPage(url: URL, ownHosts: ReadonlyArray<string>): boolean {
  const host = bareHost(url.hostname);
  return ownHosts.some((name) => {
    const own = URL.parse(/^https?:\/\//iu.test(name) ? name : `http://${name}`);
    if (own === null) return false;
    const samePort = own.port === url.port;
    if (bareHost(own.hostname) === host) return own.port === "" || samePort;
    if (own.port === "") return isLoopback(host) && isLoopback(bareHost(own.hostname));
    return samePort && isLoopback(host);
  });
}

function webCategory(url: URL, options: PagePolicyOptions): BlockedCategory | null {
  const host = bareHost(url.hostname);
  const labels = host.split(".");
  const segments = segmentsOf(url);
  if (isOwnPage(url, options.ownHosts ?? [])) return "codewrench";
  if (labels.some((label) => label.includes("codewrench"))) return "codewrench";
  const blocked = blockedSiteCategory(host);
  if (blocked !== null) return blocked;
  if (isVault(url, labels, segments)) return "passwords";
  if (labels.at(-1) === "bank" || BANK_NAMES.has(registeredName(labels))) return "banking";
  // Many banks keep their customers' pages on another company's site, under their own name.
  if (labels.slice(0, -1).some(isBankName)) return "banking";
  if (labels.slice(0, -2).some((label) => MAIL_LABELS.has(label))) return "mail";
  if (segments.some((segment) => MAIL_PATHS.has(segment))) return "mail";
  if (isUnderSite(host, "icloud.com") && segments.includes("mail")) return "mail";
  if (registeredName(labels) === "google" && segments[0] === "mail") return "mail";
  if (SITES_WITH_MESSAGES.some((site) => isUnderSite(host, site))) {
    if ([...segments, labels[0]!].some((part) => MESSAGE_PATHS.has(part))) return "messaging";
  }
  if (READING_LABELS.has(labels[0]!) || CODE_HOSTS.some((site) => isUnderSite(host, site)))
    return null;
  if (NAMED_WORK.some(([site, path]) => isUnderSite(host, site) && path.test(url.pathname)))
    return null;
  const pays = labels.slice(0, -1).some((label) => PAY_PATHS.has(label)) || isPayPath(url);
  return pays ? "banking" : null;
}

const BROWSER_SCHEMES = new Set(
  (
    "about: chrome: chrome-extension: chrome-search: chrome-untrusted: chrome-error: devtools: " +
    "edge: brave: opera: vivaldi: comet: arc: extension: moz-extension: resource: " +
    "safari-extension: safari-web-extension:"
  ).split(" "),
);

/**
 * A browser's own pages: settings, saved passwords, extensions. Only a blank new tab is open.
 * Undefined is some other app's own address, which says nothing.
 */
function browserPageCategory(url: URL): BlockedCategory | null | undefined {
  const page = `${url.host}${url.pathname}`.toLowerCase();
  if (`${url.protocol}${page}`.includes("codewrench")) return "codewrench";
  if (/password|logins/u.test(page)) return "passwords";
  const isSettings = /^\/*(?:settings|preferences|extensions|flags|config)\b/u.test(page);
  if (!BROWSER_SCHEMES.has(url.protocol)) return isSettings ? "system" : undefined;
  const blank = /^(?:newtab|new-tab-page|new-tab-page-third-party|startpage|home)\/?$/u;
  return blank.test(page) ? null : "system";
}

/** What a browser writes between the two. Edge also puts the profile's name there. */
const TAB_STATE =
  /^(?:audio|camera|microphone|recording|high memory|memory|network|part of|pinned|personal|work|profile \d)/iu;

/**
 * Whether a title is the one the CodeWrench web app gives itself: its name, with the stage in
 * brackets for some builds (`DocumentTitleSync` in apps/web), then what the browser adds. Its
 * server can have any address, so this holds whatever the address says.
 */
function isOwnTitle(title: string): boolean {
  const [name = "", ...rest] = title
    .replace(/\p{Cf}/gu, "")
    .trim()
    .split(/\s+[-\u2013\u2014]\s+/u);
  if (!/^codewrench(?: \([^()]{1,20}\))?(?: and \d+ more pages?)?$/iu.test(name)) return false;
  if (rest.length === 0) return true;
  const browser = rest.findIndex((part) => BROWSER_IN_TITLE.test(part));
  if (browser === -1) return false;
  const isEdge = /^microsoft edge/iu.test(rest[browser]!);
  return (browser === 1 && isEdge) || rest.slice(0, browser).every((part) => TAB_STATE.test(part));
}

/** Whether a title is a password vault's own, whose server can have any address too. */
const isVaultTitle = (title: string) =>
  title
    .replace(/\p{Cf}/gu, "")
    .split(/\s+[-\u2013\u2014|]\s+/u)
    .some((section) => VAULT_TITLE.test(section.trim()));

/** Whether an app shows the computer's files, where Delete deletes one. */
export const isFileManager = ({ id }: { readonly id: string }) =>
  /^(?:com\.apple\.finder|explorer\.exe)$/iu.test(id);

/**
 * Whether two titles are one window's. The system and the list of windows get them in different
 * ways, and some browsers add their own name, and the profile's, to only one of the two.
 */
export function isSameWindowTitle(left: string | null, right: string | null): boolean {
  const [short, long] = [left, right]
    .map((title) => (title ?? "").replace(/[\s\p{Cf}]+/gu, " ").trim())
    .toSorted((a, b) => a.length - b.length) as [string, string];
  if (short === long) return true;
  if (short === "" || !long.startsWith(short)) return false;
  const [between, ...added] = long.slice(short.length).split(/\s[-\u2013\u2014]\s/u);
  return between === "" && added.some((part) => BROWSER_IN_TITLE.test(part));
}

/**
 * The category a page falls in. Its real address decides when there is one, so a page called
 * "Conversations", "Payments" or "Online Banking" is not refused for its name. Without one the title
 * words stand. The one title still read beside an address is on a site that is blocked only in part,
 * when the address stops at the site's name and so leaves out which part this is.
 *
 * The address must be the document's own, not the text in the address bar: anyone can type there.
 */
export function blockedPageCategory(
  page: {
    readonly address?: string | null | undefined;
    readonly title: string | null;
    /** Whether a browser shows it. Left out, it is judged as if one did. */
    readonly inBrowser?: boolean;
  },
  options: PagePolicyOptions = {},
): BlockedCategory | null {
  const read = page.address ? readAddress(page.address) : null;
  const title = page.title ?? "";
  if (isOwnTitle(title)) return "codewrench";
  if (isVaultTitle(title)) return "passwords";
  const byTitle = blockedTitleCategory(title.replace(BANK_HOLIDAY, " "), page.inBrowser ?? true);
  if (read === null) return /codewrench/iu.test(title) ? "codewrench" : byTitle;
  if (read.url.protocol === "file:") return byTitle;
  if (!isWeb(read.url)) {
    const category = browserPageCategory(read.url);
    return category === undefined ? byTitle : category;
  }
  const category = webCategory(read.url, options);
  if (category !== null) return category;
  if (hasBrokenEscapes(read.url)) return byTitle;
  const host = bareHost(read.url.hostname);
  const partUnknown = read.siteOnly && SITES_WITH_MESSAGES.some((site) => isUnderSite(host, site));
  return partUnknown && PRIVATE_TITLE.test(title) ? "messaging" : null;
}

/**
 * Whether people are written to from this page although its site is not blocked, such as the
 * inbox of the owner's own portal. A bare click or Return can send there, so both need a yes.
 * An address without its path, or with one nobody can read, may be such a page, so it counts.
 */
export function isSendingPage(address: string | null | undefined): boolean {
  const read = address ? readAddress(address) : null;
  if (read === null || !isWeb(read.url)) return false;
  if (read.siteOnly || hasBrokenEscapes(read.url)) return true;
  return [...segmentsOf(read.url), ...picksOf(read.url)].some(
    (part) => MESSAGE_PATHS.has(part) || ANSWER_PATHS.has(part),
  );
}

// Controls that wait for the owner

/** What a control with this name does that needs a yes, or null. */
export function confirmKindOfName(name: string): ConfirmKind | null {
  for (const reading of nameReadings(name)) {
    const kind = EXPLAINS.test(reading) ? null : riskOfReading(reading);
    if (kind !== null) return kind;
  }
  return isUnreadableName(name) ? "unclear" : null;
}

const confirmKindOfDialogText = (says: string): ConfirmKind | null =>
  riskOfWarning(says) ?? confirmKindOfName(says);

/** Controls name what they do themselves, so they do not speak for the button beside them. */
const PRESSABLE = new Set(["button", "link", "menu", "menu_item", "tab", "checkbox", "radio"]);
/** Rows of clients and pictures in a gallery: what they are called, or not, says nothing. */
const HOLDS_NAMES = new Set(["row", "cell", "list_item", "image", "group", "text"]);
/** Pressing one only puts the cursor there. */
const TYPED_INTO = new Set(["text_field", "text_area"]);
export const isTypedInto = (element: HostElement) => TYPED_INTO.has(element.role);
/** A single line, or a box with suggestions that can be typed into. */
const isLine = ({ role, actions }: HostElement) =>
  role === "text_field" || (role === "combo_box" && actions.includes("set_text"));
/** What a field that only looks for something is called, on a name in plain letters. */
const SEARCHES = /(?:^| )(?:search|find|filter|buscar|suche|suchen|rechercher|cerca)(?= |$)/u;
/** A dialog is small. A whole page is not, and its text is not about one button. */
const DIALOG_MAX_ELEMENTS = 60;

/** How the elements of a listing sit inside each other. */
function nestingOf(elements: ReadonlyArray<HostElement>) {
  const byRef = new Map(elements.map((entry) => [entry.ref, entry]));
  const holderOf = ({ parent }: HostElement) =>
    parent === undefined ? undefined : byRef.get(parent);
  const inside = new Map<string | undefined, HostElement[]>();
  for (const entry of elements) {
    const holder = holderOf(entry)?.ref;
    inside.set(holder, [...(inside.get(holder) ?? []), entry]);
  }
  return {
    besides: (element: HostElement) => inside.get(holderOf(element)?.ref) ?? [],
    /** What holds an element, the nearest first. */
    around: (element: HostElement): ReadonlyArray<HostElement> => {
      const found: HostElement[] = [];
      let at = holderOf(element);
      while (at !== undefined && !found.includes(at)) {
        found.push(at);
        at = holderOf(at);
      }
      return found;
    },
    /** All that is inside one, or in the whole window. Null when that is more than a dialog has. */
    under: (ref: string | undefined): ReadonlyArray<HostElement> | null => {
      const found: HostElement[] = [];
      const seen = new Set<string>();
      const next = [...(inside.get(ref) ?? [])];
      while (next.length > 0) {
        const entry = next.pop()!;
        if (seen.has(entry.ref)) continue;
        seen.add(entry.ref);
        found.push(entry);
        if (found.length > DIALOG_MAX_ELEMENTS) return null;
        next.push(...(inside.get(entry.ref) ?? []));
      }
      return found;
    },
  };
}

/** The text of the largest container around an element that is still the size of a dialog. */
function textAround(element: HostElement, elements: ReadonlyArray<HostElement>): string[] {
  const nesting = nestingOf(elements);
  // What sits right beside it always counts, however long the list is.
  let text: ReadonlyArray<HostElement> = nesting.besides(element);
  const containers: HostElement[] = [];
  const around = nesting.around(element);
  for (const holder of around) {
    const all = nesting.under(holder.ref);
    if (all === null) break;
    containers.push(holder);
    text = all;
  }
  if (containers.length === around.length) text = nesting.under(undefined) ?? text;
  return [...containers, ...text].flatMap((entry) =>
    entry.ref === element.ref || PRESSABLE.has(entry.role)
      ? []
      : [entry.name, TYPED_INTO.has(entry.role) ? "" : (entry.value ?? "")].filter(Boolean),
  );
}

export interface WindowOwner {
  readonly app: PolicyApp;
  readonly os: HostComputerOs;
  readonly allowTerminals: boolean;
}

export const windowOf = (
  rules: { readonly os: HostComputerOs; readonly allowed: SessionApps },
  app: PolicyApp,
): WindowOwner => ({ app, os: rules.os, allowTerminals: rules.allowed.allowTerminals });

/** What pressing this element would do that needs the owner's yes, or null. */
export function confirmKindOfElement(
  element: HostElement,
  page: {
    readonly elements: ReadonlyArray<HostElement>;
    readonly title: string | null;
    readonly address?: string | null | undefined;
    /** The listing left some out, perhaps the question this button answers. */
    readonly truncated?: boolean;
    /** The window shows the computer's files. */
    readonly isFiles?: boolean;
    /** Whose window it is. Without it nothing is looked for that leads to a blocked app. */
    readonly window?: WindowOwner;
    /** Windows: a menu has the keyboard, or key tips are showing. Missing when it is not known. */
    readonly menuMode?: boolean | undefined;
    readonly keyTips?: boolean | undefined;
  },
): ConfirmKind | null {
  if (TYPED_INTO.has(element.role) || isSendToMenu(element)) return null;
  const byName = confirmKindOfName(element.name);
  // A client's name in another alphabet is no question; a button's may be.
  if (byName !== null && !(byName === "unclear" && HOLDS_NAMES.has(element.role))) return byName;
  const name = plainName(element.name);
  if (name !== "" && !NEUTRAL.test(name)) return null;
  // A dialog's own title asks its question. A web page's is only the page's name.
  const title = page.address ? "" : (page.title ?? "");
  for (const text of [...textAround(element, page.elements), title]) {
    const kind = confirmKindOfDialogText(text);
    if (kind !== null) return kind;
  }
  if (name === "" && element.actions.some((action) => action === "press")) {
    // A paper-plane or a bin often has no name at all.
    if (isSendingPage(page.address)) return "send";
    return HOLDS_NAMES.has(element.role) ? null : "unclear";
  }
  // The question may be in a part that was left out, or that is too far away to be sure of.
  const unread =
    page.truncated === true || (!page.address && page.elements.length > DIALOG_MAX_ELEMENTS);
  return unread && ANSWERS.test(name) ? "unclear" : null;
}

/** What a listing says about one window, for judging a click or a key in it. */
export type PageParts = Parameters<typeof confirmKindOfElement>[1];

/** Something a click or a key would set off that needs the owner's yes, or that is refused. */
export interface Press {
  readonly kind: ConfirmKind;
  /** The kind of blocked app it brings up. No yes allows that. */
  readonly blocked?: BlockedCategory;
  /** What the owner is asked about. For the dialog only. */
  readonly subject: string;
  /** The same for the same control, so what was agreed to can be compared with what is there. */
  readonly key: string;
}
/**
 * `unknown`: the whole window was listed and nothing there says what it would do. `unseen`: the
 * window was not listed, or not all of it, so the button may simply be missing from the list.
 */
export type PressVerdict = Press | "harmless" | "unknown" | "unseen";

const pressOn = (kind: ConfirmKind, { role, name }: Pick<HostElement, "role" | "name">): Press => ({
  kind,
  subject: name,
  key: `${kind}|${role}|${name}`,
});

const pressOf = (element: HostElement, page: PageParts): Press | null => {
  const kind = confirmKindOfElement(element, page);
  return kind && pressOn(kind, element);
};

const screenOf = (page: PageParts, { app, os, allowTerminals }: WindowOwner): WayScreen => ({
  app: app.name,
  isWindows: os === "windows",
  isBrowser: isBrowser(app),
  title: page.title,
  address: page.address,
  elements: page.elements,
  truncated: page.truncated === true,
  menuMode: page.menuMode,
  keyTips: page.keyTips,
  allowTerminals,
});

/** Whether pressing a file by name opens it. Windows does, and a Mac only selects it. */
export const pressOpens = (how: string, window: WindowOwner | undefined) =>
  how === "press" && window?.os === "windows";

/** Where a press leads. An element read again may say less than it did in the list, so both count. */
export const wayOfPress = (
  elements: ReadonlyArray<HostElement>,
  page: PageParts,
  opens = false,
): Way => {
  if (!page.window) return null;
  const screen = screenOf(page, page.window);
  return strictestWay(elements.map((element) => wayOfElement(element, screen, opens)));
};

/** The kind of blocked app a menu item brings up, or null. */
export const blockedMenuCategory = (
  path: ReadonlyArray<string>,
  { app, allowTerminals }: WindowOwner,
): BlockedCategory | null => {
  const category = blockedCategoryOfMenu(path, app.name);
  return category !== null && isOptInCategory(category) && allowTerminals ? null : category;
};

export const leadsToBlocked = (category: BlockedCategory) =>
  `That leads to something agents never control: ${BLOCKED_CATEGORY_LABELS[category]}. Nothing was sent.`;

/** The press for a way that is refused or asked about, or null. */
const pressOfWay = (way: Way, element: Pick<HostElement, "role" | "name">): Press | null => {
  if (way === null) return null;
  const press = pressOn("unclear", element);
  return way === "unclear" ? press : { ...press, key: `blocked|${press.key}`, blocked: way };
};

/** Whether nobody can say that a click or a key there is harmless without seeing what it is on. */
export const isUncertainPage = (address: string | null | undefined) =>
  !address || isSendingPage(address);

/** Parts of a window that hold others. One alone under a point is empty space, or something unlisted. */
const BACKGROUND = new Set(["group", "list", "toolbar", "window", "web_area", "other"]);
const isBackground = ({ role, actions }: HostElement) =>
  BACKGROUND.has(role) || (role === "menu" && !actions.includes("press"));
/** Where a listing leaves some out, these may be all it shows of a button inside or behind them. */
const mayHideMore = ({ role, name, actions }: HostElement) =>
  role === "row"
    ? !actions.some((action) => action === "press" || action === "select")
    : (role === "image" || role === "text") && plainName(name) === "";

/** These open what they hold, so what is missing from inside one may be what a click presses. */
const HOLDS_CONTROLS = new Set(["row", "cell", "list_item", "link"]);
const TAKES_CLICKS = new Set([
  ...PRESSABLE,
  ...HOLDS_CONTROLS,
  ...TYPED_INTO,
  "combo_box",
  "slider",
]);

interface Point {
  readonly x: number;
  readonly y: number;
}

const area = ({ bounds }: HostElement) => bounds.width * bounds.height;
/** What is at a point, the smallest first. */
const elementsAt = (point: Point, elements: ReadonlyArray<HostElement>) =>
  elements
    .filter(({ bounds: { x, y, width, height } }) => {
      return point.x >= x && point.x < x + width && point.y >= y && point.y < y + height;
    })
    // Containers are listed first, so of two the same size the later one is inside.
    .toReversed()
    .toSorted((a, b) => area(a) - area(b));

/** Enough of a name to know it by. The rest of a question must stay in sight. */
const NAME_SHOWN = 80;

/**
 * Where a point is, in words for the owner: the control there, or else the part of the window. A list
 * does not say what lies in front, so of two controls that do not hold each other both are named.
 * Null when a list does not say, or leaves some of the window out, so another thing may lie there.
 */
export function placeAtPoint(point: Point, page: PageParts): string | null {
  if (page.truncated) return null;
  const found = elementsAt(point, page.elements).filter(
    ({ role }) => role !== "window" && role !== "web_area",
  );
  const words = ({ role, name }: HostElement) => {
    const kind = role.replaceAll("_", " ");
    const short = oneLine(name, NAME_SHOWN);
    return short ? `${short} (${kind})` : `something without a name (${kind})`;
  };
  const [smallest] = found;
  if (smallest === undefined) return null;
  const control = found.find(({ role }) => TAKES_CLICKS.has(role));
  const nesting = nestingOf(page.elements);
  const isApartFrom = (one: HostElement) => (other: HostElement) =>
    one !== other && !nesting.around(one).includes(other) && !nesting.around(other).includes(one);
  const others = found
    .filter(({ role, actions }) => TAKES_CLICKS.has(role) || actions.includes("press"))
    .filter(isApartFrom(control ?? smallest));
  const [other] = others;
  if (other) {
    const one = control ?? smallest;
    // The larger one first.
    const both = found.indexOf(other) > found.indexOf(one) ? [other, one] : [one, other];
    const isClear =
      !others.some(isApartFrom(other)) &&
      both.some((each) => isSaid(smallest, each)) &&
      both.some(({ name }) => name.trim() !== "");
    return isClear ? [...new Set(both.map(words))].join(" or ") : null;
  }
  // A named part of a control, such as an icon in a row, may be a button of its own.
  const parts = control && isSaid(smallest, control) ? [control] : [smallest, control];
  const named = parts.some((part) => part?.name.trim());
  // What has no name is told by what holds it.
  const holder = named ? undefined : found.find(({ name }) => name.trim() !== "");
  return [...new Set([...parts, holder])]
    .filter((part) => part !== undefined)
    .map(words)
    .join(" in ");
}
/** Whether a part adds nothing to what its control is called. */
const isSaid = (part: HostElement, control: HostElement) =>
  part === control || ["", plainName(control.name)].includes(plainName(part.name));

/**
 * What a click at a point would press. The smallest element there may be the label or icon of a
 * button, and what lies over what is not listed, so every button at the point counts too.
 * `opens`: a double click, which opens a file.
 */
export function pressAtPoint(
  point: Point,
  page: PageParts,
  opens = false,
  among: ReadonlyArray<HostElement> = page.elements,
): PressVerdict {
  const leading = page.window ? wayAtPoint(point, screenOf(page, page.window), opens, among) : null;
  if (leading?.blocked) return leading;
  const verdict = controlAtPoint(point, page, among);
  return typeof verdict === "object" ? verdict : (leading ?? verdict);
}

/** What there leads to a blocked app. A button under the smallest one counts too. */
function wayAtPoint(
  point: Point,
  screen: WayScreen,
  opens: boolean,
  among: ReadonlyArray<HostElement>,
): Press | null {
  const [smallest, ...larger] = elementsAt(point, among);
  if (smallest === undefined) return null;
  const found = [smallest, ...larger.filter(({ role }) => PRESSABLE.has(role))].flatMap(
    (element) => {
      const name = nameOfFile(element, screen) ?? element.name;
      return pressOfWay(wayOfClick(element, screen, opens), { role: element.role, name }) ?? [];
    },
  );
  return found.find(({ blocked }) => blocked) ?? found[0] ?? null;
}

function controlAtPoint(
  point: Point,
  page: PageParts,
  among: ReadonlyArray<HostElement>,
): PressVerdict {
  const [smallest, ...larger] = elementsAt(point, among);
  const nothingKnown = page.truncated ? "unseen" : "unknown";
  if (smallest === undefined) return nothingKnown;
  const pressable = larger.filter(({ role }) => PRESSABLE.has(role));
  for (const element of [smallest, ...pressable]) {
    const press = pressOf(element, page);
    if (press) return press;
  }
  if (page.truncated) {
    const hit = [smallest, ...larger].find(({ role }) => TAKES_CLICKS.has(role));
    const inside =
      hit && HOLDS_CONTROLS.has(hit.role) ? nestingOf(page.elements).under(hit.ref) : [];
    if (hit && inside?.length !== 0) {
      const name = plainName(hit.name);
      // What only shows the name again holds no control of its own.
      const isLabel = (element: HostElement) =>
        (element.role === "text" || element.role === "image") && plainName(element.name) === name;
      if (name === "" || !inside?.every(isLabel)) return "unseen";
      if (smallest === hit || inside.includes(smallest)) return "harmless";
      // Anything else at the point lies over it, and is judged for itself.
      if (plainName(smallest.name) === "" || isBackground(smallest) || mayHideMore(smallest))
        return "unseen";
    }
  }
  if (pressable.some((element) => !isBackground(element))) return "harmless";
  return isBackground(smallest) || (page.truncated && mayHideMore(smallest))
    ? nothingKnown
    : "harmless";
}

/**
 * What a click would press in a menu or list drawn over the window. The window's own listing has
 * its parts too, but also what it covers, so only what is surely part of it counts.
 */
export function pressInPopup(point: Point, page: PageParts, opens = false): PressVerdict {
  const nesting = nestingOf(page.elements);
  const [first] = page.elements;
  const rootOf = (element: HostElement) => nesting.around(element).at(-1) ?? element;
  const isPart = (element: HostElement) => {
    if (nesting.around(element).some(({ role }) => role === "combo_box")) return true;
    const root = rootOf(element);
    // Where the window itself is listed, what is outside it is something of its own.
    if (first?.role === "window") return root !== first && root.role !== "web_area";
    return root.role === "menu";
  };
  // A menu of the page itself may lie over that list, so it must be harmless as well.
  const isMenu = ({ role }: HostElement) => role === "menu" || role === "menu_item";
  const isInMenu = (element: HostElement) =>
    isMenu(element) || nesting.around(element).some(isMenu);
  // So must what can be pressed on a page that is not listed as a part of its window.
  const isLoose = (element: HostElement) =>
    PRESSABLE.has(element.role) && first?.role === "window" && rootOf(element).role === "web_area";
  const verdicts = [() => false, isInMenu, isLoose].map((isMore) =>
    pressAtPoint(
      point,
      page,
      opens,
      page.elements.filter((element) => isPart(element) || isMore(element)),
    ),
  );
  const verdict =
    verdicts.find((one) => typeof one === "object" && one.blocked) ??
    verdicts.find((one) => one !== "harmless") ??
    "harmless";
  return verdict === "unknown" ? "unseen" : verdict;
}

/** What the keys of one action could set off. */
export interface PressedKeys {
  readonly return: boolean;
  readonly space: boolean;
  /** Letters and Delete, which are shortcuts on many pages. */
  readonly letters: boolean;
  /** Text typed after a Tab, which goes to a control nobody has seen yet. */
  readonly afterTab: string;
  /** Deletes what is selected: with a shortcut for it, or with a bare key only some places take so. */
  readonly deletes?: "always" | "bare";
  /** How many characters go to Windows, where one of them alone presses an item of an open menu. */
  readonly menuLetters?: number;
  /** Alt goes with them, which takes them to the menu bar even from a field. */
  readonly menuBar?: true;
  /** Those characters, to find what they press. Never kept or logged. */
  readonly typed?: ReadonlyArray<string>;
  /** Opens what is selected in the Mac's Finder. */
  readonly opens?: true;
}

/** Whether these keys can press something there, so what has the keyboard matters. */
export const canPress = (keys: PressedKeys, address: string | null, isFiles = false) =>
  (isFiles && keys.opens === true) ||
  keys.return ||
  keys.space ||
  keys.deletes !== undefined ||
  keys.menuLetters !== undefined ||
  /\s/u.test(keys.afterTab) ||
  ((keys.letters || keys.afterTab !== "") && isSendingPage(address));

/** A window's own title asks its question. A web page's is only the page's name. */
function pressOfTitle({ title, address }: PageParts): Press | null {
  const kind = address || !title ? null : confirmKindOfDialogText(title);
  return kind && pressOn(kind, { role: "window", name: title! });
}

/** The first of these whose name says it needs a yes. */
function firstRisky(elements: ReadonlyArray<HostElement>, page: PageParts): Press | null {
  for (const element of elements) {
    const press = pressOf(element, page);
    if (press && press.kind !== "unclear") return press;
  }
  return null;
}
const controlsOf = ({ elements }: PageParts) =>
  elements.filter(({ role }) => role === "button" || role === "link");

/** Buttons that only keep what is in a form. */
const SAVES = /^save(?: changes| and (?:close|continue|exit|new))?$/u;
/** Buttons that finish the form they are in, so Return in a line of it presses them. */
const FINISHES = /^(?:submit|ok|okay|log ?in|sign ?(?:in|up)|register|done|finish)$/u;
/** Buttons that finish a small form, or are a tool beside a field of another one. */
const TOOLS = /^(?:add|search|find|filter|go|apply|next|continue|create|update)$/u;
const hasButton = (elements: ReadonlyArray<HostElement>, ...names: ReadonlyArray<RegExp>) =>
  elements.some(
    ({ role, name }) => role === "button" && names.some((one) => one.test(plainName(name))),
  );

/**
 * What the holders of a field say, from its own group out to the page, or null when they do not. A
 * button that finishes the form ends the look for a line, where a link beside that button is no
 * part of the form. A tool only counts when nothing further out needs a yes. In a box of many lines
 * the same holds for Save, and nothing else counts there.
 */
function pressAround(field: HostElement, page: PageParts): Press | "harmless" | null {
  const nesting = nestingOf(page.elements);
  let settled: "harmless" | null = null;
  for (const holder of nesting.around(field)) {
    const elements = holder.role === "window" ? null : nesting.under(holder.ref);
    if (elements === null) break;
    // Of a page cut short nobody knows what else it holds.
    const isCut = page.truncated && holder.role === "web_area";
    const controls = controlsOf({ ...page, elements });
    const button = firstRisky(
      controls.filter(({ role }) => role === "button"),
      page,
    );
    if (button) return button;
    if (!isCut && isLine(field) && hasButton(controls, SAVES, FINISHES)) return "harmless";
    const link = firstRisky(controls, page);
    if (link) return link;
    if (!isCut && hasButton(controls, isLine(field) ? TOOLS : SAVES)) settled = "harmless";
  }
  return settled;
}

/** How many buttons and links after a field may still be its form's. Its first button always may. */
const FORM_CONTROLS = 5;

/**
 * The same by what comes after the field: up to the next field, and at least to the first button.
 * A link counts where a button would stand, so not once a button and a stretch of the page came
 * before it. A tool counts only where the listing does not say what holds the field.
 */
function pressAfterField(field: HostElement, page: PageParts): Press | "harmless" | null {
  const finishes = page.elements.some(({ ref }) => ref === field.parent)
    ? [SAVES, FINISHES]
    : [SAVES, FINISHES, TOOLS];
  const after = page.elements.slice(page.elements.indexOf(field) + 1);
  const next = after.findIndex((element) => isTypedInto(element) || isLine(element));
  const first = after.findIndex(({ role }) => role === "button");
  const near = next === -1 ? after : after.slice(0, Math.max(next, first + 1));
  let left = FORM_CONTROLS;
  let hadButton = false;
  let between = 0;
  for (const element of near) {
    if (element.role !== "button" && element.role !== "link") {
      if (hadButton) between += 1;
      continue;
    }
    if (element.role === "link" && (left <= 0 || between > FORM_CONTROLS)) continue;
    const press = firstRisky([element], page);
    if (press) return press;
    if (hasButton([element], ...finishes)) return "harmless";
    hadButton ||= element.role === "button";
    left -= 1;
    if (left <= 0 && hadButton) return null;
  }
  return null;
}

/** What Return would press besides what has the keyboard: the main button of a form or a dialog. */
function pressOfForm(focused: HostElement, page: PageParts): PressVerdict {
  if (isSendingPage(page.address)) return pressOn("send", focused);
  // "Find a contact and send" does more than find.
  const isPlainName = confirmKindOfName(focused.name) === null;
  if (isLine(focused)) {
    if (SEARCHES.test(plainName(focused.name)) && isPlainName) return "harmless";
    return (
      pressOfTitle(page) ??
      pressAround(focused, page) ??
      pressAfterField(focused, page) ??
      (page.truncated ? "unseen" : "harmless")
    );
  }
  // Return starts a new line there, unless its form sends on it.
  if (isTypedInto(focused) && isPlainName && page.address && !page.truncated) {
    const settled = pressOfTitle(page) ?? pressAround(focused, page);
    if (settled) return settled;
  }
  // In a spreadsheet it goes to the next cell.
  if (focused.role === "cell") return "harmless";
  const press = pressOfTitle(page) ?? firstRisky(controlsOf(page), page);
  return press ?? (page.truncated ? "unseen" : "harmless");
}

/** What the next key would press wherever a Tab may have stopped. */
function pressAfterTab(focused: HostElement | undefined, page: PageParts): Press | null {
  if (focused && isSendingPage(page.address)) return pressOn("send", focused);
  const title = pressOfTitle(page);
  if (title) return title;
  const found = page.elements.flatMap((element) => {
    const canBePressed = element.actions.includes("press");
    if (isTypedInto(element) || isLine(element)) return [];
    if (!canBePressed && !PRESSABLE.has(element.role)) return [];
    const isNameless = canBePressed && plainName(element.name) === "";
    return pressOf(element, page) ?? (isNameless ? pressOn("unclear", element) : []);
  });
  return found.find(({ kind }) => kind !== "unclear") ?? found[0] ?? null;
}

/** Whether a bare Delete there may delete a thing, and not text or what is in a cell. */
function isDeletable(focused: HostElement | undefined, page: PageParts): boolean {
  if (page.isFiles) return true;
  // A web page says what has the keyboard, and with nothing there the key does nothing.
  if (focused === undefined) return !page.address;
  const { role } = focused;
  if (page.address && (role === "web_area" || role === "window")) return false;
  if (PRESSABLE.has(role) || role === "combo_box" || role === "slider") return false;
  return ![focused, ...nestingOf(page.elements).around(focused)].some(
    ({ role }) => role === "cell",
  );
}

/**
 * What letters would press in an app on Windows. A menu or key tips take them as presses of what
 * has the letter. Elsewhere the list may not say which letter is whose, so any item of a menu may be
 * meant. With the keyboard in a field and no menu open, letters are text,
 * unless Alt sends them to the menu bar. A single letter is only surely text when the whole window
 * was listed. Where nobody can tell, the items of the bar count too.
 */
function pressInMenu(
  keys: PressedKeys,
  focused: HostElement | undefined,
  page: PageParts,
): Press | "unseen" | null {
  const { menuLetters: letters = 0, menuBar } = keys;
  const { pressed, possible, isUnclear } = lettersOf(keys, focused, page);
  const exact = pressed.flatMap((element) => pressOf(element, page) ?? []);
  if (exact.length > 0) return exact.find(({ kind }) => kind !== "unclear") ?? exact[0]!;
  if (page.menuMode === true || page.keyTips === true) {
    return isUnclear ? (firstRisky(possible, page) ?? "unseen") : null;
  }
  const { items, isOpen } = menusShown(page.elements);
  const isTyping = focused !== undefined && (isTypedInto(focused) || isLine(focused));
  // Menus are listed last, so a list cut short may lack one, or some items of the open one. Keys
  // for a web page go to the page.
  const mayLackMenu = page.truncated && !(focused !== undefined && page.address);
  if (!isOpen && isTyping && !menuBar) return mayLackMenu && letters === 1 ? "unseen" : null;
  const press = firstRisky([...items, ...possible], page);
  if (press) return press;
  if (isOpen) {
    // The first letter may open another menu, and the next one press something in it.
    if (letters > 1) return "unseen";
    const unclear = items.map((item) => pressOf(item, page)).find((found) => found !== null);
    if (unclear) return unclear;
  }
  return mayLackMenu ? "unseen" : null;
}

/** What letters press on Windows. */
const lettersOf = (
  { typed = [], menuBar }: PressedKeys,
  focused: HostElement | undefined,
  page: PageParts,
) =>
  pressedByLetters(
    { letters: typed, alt: menuBar === true },
    { ...page, app: "", isWindows: true, truncated: page.truncated === true },
    focused !== undefined && (isTypedInto(focused) || isLine(focused)),
  );

/** Where these keys lead. */
const wayOfKeys = (
  keys: PressedKeys,
  focused: HostElement | undefined,
  page: PageParts,
  window: WindowOwner,
): Way => {
  const screen = screenOf(page, window);
  const { pressed, possible } = lettersOf(keys, focused, page);
  return strictestWay([
    keys.return || keys.space ? wayOfEnter(screen, keys.return) : null,
    keys.opens && page.isFiles ? wayOfOpening(screen) : null,
    ...[...pressed, ...possible].map((element) => wayOfElement(element, screen)),
  ]);
};

/** What the chosen file is called, when it is not sure that opening it is harmless. */
const fileAskedAbout = (page: PageParts): string | undefined => {
  if (!page.window) return undefined;
  const screen = { ...screenOf(page, page.window), elements: page.elements };
  const file = chosenIn(screen).find((one) => wayOfElement(one, screen, true) === "unclear");
  return file && nameOfFile(file, screen);
};

/** What these keys would press, given what has the keyboard. */
export function pressOfKeys(
  keys: PressedKeys,
  focused: HostElement | undefined,
  page: PageParts,
): PressVerdict {
  const way = page.window ? wayOfKeys(keys, focused, page, page.window) : null;
  // The question names what the key presses, so a yes does not count for another one.
  const { pressed, possible } = lettersOf(keys, focused, page);
  const led = [...pressed, ...possible].find((element) => wayOfPress([element], page) !== null);
  const subject = led ?? focused;
  const name = (led ? "" : fileAskedAbout(page)) || subject?.name || "Keys on this page";
  const leading = pressOfWay(way, { role: subject?.role ?? "window", name });
  if (leading?.blocked) return leading;
  const verdict = controlOfKeys(keys, focused, page);
  return typeof verdict === "object" ? verdict : (leading ?? verdict);
}

function controlOfKeys(
  keys: PressedKeys,
  focused: HostElement | undefined,
  page: PageParts,
): PressVerdict {
  const sending = isSendingPage(page.address);
  const typing = focused !== undefined && (isTypedInto(focused) || isLine(focused));
  const presses = keys.return || keys.space;
  if (keys.afterTab !== "" && (sending || /\s/u.test(keys.afterTab))) {
    const press = pressAfterTab(focused, page);
    if (press) return press;
    if (page.truncated) return "unseen";
  }
  if (keys.menuLetters !== undefined) {
    const press = pressInMenu(keys, focused, page);
    if (press) return press;
  }
  if (keys.deletes && !typing && (keys.deletes === "always" || isDeletable(focused, page))) {
    const subject = focused ?? { role: "window" as const, name: page.title ?? "" };
    return pressOn("delete", subject);
  }
  if (focused === undefined) {
    // Text and a bare Delete with no known place to go press nothing on an ordinary page.
    if (!presses && !sending) return "harmless";
    if (page.truncated || (presses && firstRisky(controlsOf(page), page))) return "unseen";
    return "unknown";
  }
  const pressable = PRESSABLE.has(focused.role);
  if (presses && !typing) {
    const press = pressOf(focused, page);
    if (press) return press;
    // The listing may leave out the very thing inside it that has the keyboard.
    if (page.truncated && isBackground(focused)) return "unseen";
  }
  // On a web page Return on a button is that button's. A window has a main button of its own.
  if (keys.return && !(page.address && pressable)) {
    const verdict = pressOfForm(focused, page);
    if (verdict !== "harmless") return verdict;
  }
  if (sending && !typing && (keys.letters || (keys.space && !pressable))) {
    return pressOn("send", focused);
  }
  return "harmless";
}

export function confirmKindOfMenu(path: ReadonlyArray<string>): ConfirmKind | null {
  for (const label of path.toReversed()) {
    const kind = confirmKindOfName(label);
    if (kind !== null) return kind;
  }
  return null;
}

// Apps to launch

/**
 * What runs scripts and has an ordinary word for a name. Only the name of an app to start is enough
 * for these: one that is running is known by its id or its program.
 */
const RUNS_SCRIPTS = /^(?:script editor|automator|shortcuts|run)$/u;

export type LaunchVerdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly category: BlockedCategory | null;
      readonly reason: string;
    };

/** Programs that start whatever they are told to, or change the system under a plain name. */
const RUNS_OTHERS = new RegExp(
  "^(?:rundll32|regsvr32|explorer|control|msiexec|wscript|cscript|mshta|forfiles|pcalua|hh|mmc|" +
    "cmstp|installutil|msbuild|bitsadmin|certutil|schtasks|at|sc|net1?|netsh|reg|regini|regedt32|" +
    "regedit|credwiz|rekeywiz|mstsc|msconfig|bcdedit|diskpart|format|shutdown|runas|dism|update|ftp|curl|ssh|" +
    "powershell_ise|javaw?|pythonw?|pyw?|node|deno|bun|ruby|perl|php|autohotkey\\w*)[\\d.]*\\.exe$",
  "u",
);

/**
 * Whether an app may be started. It is not running yet, so its name, its ids and, on Windows, the
 * program behind it are all there is to go by. A Windows entry that names no program is refused
 * whatever its id looks like: running apps are judged by their program there.
 */
export function checkLaunch(
  app: HostInstalledApp,
  options: OwnApp & { readonly platform: FilePlatform },
): LaunchVerdict {
  const isShortcut = /\.(?:lnk|url|appref-ms)$/iu.test(app.launchId.trim());
  const file = NodePath.win32.basename(app.launchId.trim()).replace(/\.[a-z-]+$/iu, "");
  const program =
    app.program === undefined
      ? undefined
      : NodePath.win32.basename(app.program.trim()).trim().toLowerCase();
  const ids = [app.appId, app.launchId, program, isShortcut ? `${file}.exe` : undefined].filter(
    (id) => id !== null && id !== undefined,
  );
  const names = [app.name, ...(isShortcut ? [file] : [])];
  const category = strictestCategory([
    ...ids.map((id) => blockedAppCategory({ id, name: app.name }, options)),
    ...names.map(blockedCategoryOfAppName),
    names.some((name) => RUNS_SCRIPTS.test(plainName(name))) ? "terminal" : null,
  ]);
  if (category !== null) {
    const reason = `${app.name} is blocked: agents never control ${BLOCKED_CATEGORY_LABELS[category]} apps.`;
    return { ok: false, category, reason };
  }
  if (program === undefined && (options.platform === "win32" || isShortcut)) {
    const reason = `This computer does not say which program ${app.name} starts, so CodeWrench does not open it.`;
    return { ok: false, category: null, reason };
  }
  // A short name such as POWERS~1.EXE hides the real one, and a script is no program.
  if (program !== undefined && (!/^[^~]+\.exe$/u.test(program) || RUNS_OTHERS.test(program))) {
    const reason = `CodeWrench cannot tell what ${app.name} starts, so it does not open it.`;
    return { ok: false, category: null, reason };
  }
  const words = `${app.name} ${program ?? ""}`;
  // Audio MIDI Setup is an ordinary Mac app, but a Windows shortcut to a setup.exe is not.
  if (
    /\b(?:un)?install(?:er)?\b|\bunins\d*\b/iu.test(words) ||
    (program !== undefined && /setup\b/iu.test(words))
  ) {
    return { ok: false, category: null, reason: `${app.name} installs or removes programs.` };
  }
  return { ok: true };
}

// Files and addresses to open

export type FilePlatform = "darwin" | "win32";

export type TargetVerdict =
  | { readonly ok: true; readonly kind: "web"; readonly url: string }
  | {
      readonly ok: true;
      readonly kind: "path";
      readonly path: string;
      /** It can run something of its own once open, so the owner is asked first. */
      readonly asks?: true;
    }
  | { readonly ok: false; readonly reason: string };
export type PathVerdict =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string };

const refuse = (reason: string) => ({ ok: false, reason }) as const;
const set = (names: string): ReadonlySet<string> => new Set(names.split(" "));

/** What a file may be to be opened. Listing what is safe means a new kind of program is not. */
const OPENABLE = set(
  "txt md markdown rtf pdf csv tsv json xml yaml yml log srt vtt html htm " +
    "doc docx odt pages xls xlsx ods numbers ppt pptx odp epub " +
    "jpg jpeg png gif webp heic heif tif tiff bmp svg avif psd ai eps indd sketch fig " +
    "cr2 cr3 nef arw dng raf orf rw2 xmp " +
    "mp4 mov m4v avi mkv webm mxf mts mp3 wav m4a aac aif aiff flac ogg " +
    "prproj drp aep ics braw r3d lrcat fcpxml",
);
/** Pages and pictures that can carry a script, and Office files from before macros were kept out. */
const ASKS_FIRST = set("html htm svg xml doc xls ppt");
/** Where the system and apps keep their own files. */
const APP_FOLDERS: Readonly<Record<FilePlatform, RegExp>> = {
  darwin:
    /^\/(?:(?:library|system|private|etc|var|usr|bin|sbin|opt)|users\/[^/]+\/library)(?:\/|$)/iu,
  win32:
    /^[a-z]:\\(?:(?:windows|programdata|program files(?: \(x86\))?)|users\\[^\\]+\\appdata)(?:\\|$)/iu,
};
/** Named like an app's settings, in a form apps read them in. */
const APP_SETTINGS = /(?:^|[ .]|app)(?:config|configuration|settings|preferences|prefs)$/u;
const SETTINGS_FORMS = set("json xml yaml yml");
/** Folders the system treats as one thing. Some run; none are to be reached into. */
const BUNDLES = set(
  "app appex bundle framework kext plugin prefpane saver service workflow action pkg mpkg " +
    "photoslibrary fcpbundle imovielibrary tvlibrary musiclibrary aplibrary lrdata sparsebundle " +
    "scptd shortcut xcodeproj xcworkspace playground wdgt mdimporter qlgenerator component vst vst3",
);
const SECRET_EXTENSIONS = set(
  "pem key p12 pfx p8 ppk kdb kdbx keychain keychain-db gpg asc jks keystore cer crt der ovpn rdp " +
    "1pux 1pif agilekeychain opvault mobileconfig mobileprovision wallet",
);
const SETTINGS_EXTENSIONS = set("plist reg ini cfg conf config env inf pol");
/** Files that run, or send whoever opens them somewhere else. */
const RUNNABLE = set(
  "exe com scr pif cpl msi msp msix msixbundle appx appxbundle appref-ms bat cmd ps1 psm1 psd1 " +
    "ps1xml vbs vbe js jse wsf wsh wsc hta ahk jar dll ocx sys lnk url scf library-ms " +
    "command tool sh bash zsh fish csh app scpt scptd applescript workflow action shortcut " +
    "webloc inetloc fileloc terminal dylib so py pyw rb pl php desktop",
);
const MEDIA = set(
  "jpg jpeg png gif webp heic heif tif tiff bmp svg avif psd cr2 cr3 nef arw dng raf orf rw2 xmp " +
    "mp4 mov m4v avi mkv webm mxf mts braw r3d mp3 wav m4a aac aif aiff flac ogg",
);
const SECRET_WORDS =
  "passwords?|passcodes?|passphrases?|credentials?|secrets$|(?:client |api )?secret (?:keys?|tokens?)|" +
  "(?:private|api|access|recovery|backup|ssh) keys?|(?:recovery|backup|2fa) codes?|" +
  "(?:api|access) tokens?|seed phrase|client secret|service account|2fa|" +
  "(?:1password|bitwarden|lastpass|dashlane|keepass(?:xc)?|nordpass) (?:export|backup)|id (?:rsa|dsa|ecdsa|ed25519)";
const HAS_SECRET = new RegExp(`(?:^|[^a-z])(?:${SECRET_WORDS})(?:[^a-z]|$)`, "u");
const IS_SECRET = new RegExp(
  `^(?:my |our |all )?(?:${SECRET_WORDS}|secret|logins?|tokens?)(?: \\d+)?$`,
  "u",
);

/** Without the number a copy or an old log gets: `run.sh.1` is still a script. */
const withoutNumber = (name: string) => name.trim().replace(/(?:\.\d+)+$/u, "");
/** The ending of a name, unless it is the last part of a date such as 6.14.26. */
const extensionOf = (name: string) => {
  const extension = NodePath.posix.extname(withoutNumber(name)).slice(1).toLowerCase();
  const numbered = withoutNumber(name) !== name.trim();
  const matters = [RUNNABLE, SECRET_EXTENSIONS, SETTINGS_EXTENSIONS, BUNDLES];
  return numbered && !matters.some((kind) => kind.has(extension)) ? "" : extension;
};
const wordsOf = (name: string) =>
  name
    .toLowerCase()
    .replace(/[\s_-]+/gu, " ")
    .trim();

/**
 * A parent folder, a picture or a clip is secret only when that is its whole name. "Secrets" also
 * counts at the end of a name but not at the start: weddings are shot at resorts called Secrets.
 */
function isSecret(name: string, platform: FilePlatform, isLast: boolean): boolean {
  const extension = extensionOf(name);
  const stem = wordsOf(
    extension === "" ? name : withoutNumber(name).slice(0, -extension.length - 1),
  );
  if (IS_SECRET.test(stem) || IS_SECRET.test(wordsOf(name))) return true;
  if (!isLast || MEDIA.has(extension)) return false;
  // On a Mac this is a Keynote deck unless it is named like a key.
  const keynote = extension === "key" && platform === "darwin";
  if (keynote && !/\b(?:server|private|ssl|tls|cert|domain|rsa|ssh|priv)\b/u.test(stem)) {
    return HAS_SECRET.test(stem);
  }
  return SECRET_EXTENSIONS.has(extension) || HAS_SECRET.test(stem);
}
const hasSecret = (names: ReadonlyArray<string>, platform: FilePlatform) =>
  names.some((name, index) => isSecret(name, platform, index === names.length - 1));

const pathFor = (platform: FilePlatform) =>
  platform === "win32" ? NodePath.win32 : NodePath.posix;

/** An absolute path on this computer, spelled one way only. */
function localPath(raw: string, platform: FilePlatform): PathVerdict {
  // Control and direction characters can make a name read as something else.
  if (/[\p{Cc}\p{Cf}]/u.test(raw)) return refuse("That path has hidden characters in it.");
  const path = pathFor(platform);
  if (platform === "win32") {
    if (/^[\\/]{2}/u.test(raw)) return refuse("Network and device paths are not opened.");
    if (!/^[a-z]:[\\/]/iu.test(raw)) return refuse("That is not a full path on this computer.");
    const parts = raw.slice(3).split(/[\\/]/u);
    if (parts.some((part) => part.includes(":"))) {
      return refuse("That path points inside a file.");
    }
    if (parts.some((part) => /[. ]$/u.test(part) && part !== ".." && part !== ".")) {
      return refuse("That name ends in a dot or a space, which Windows drops.");
    }
    if (
      parts.some((part) =>
        /^(?:con|conin\$|conout\$|prn|aux|nul|(?:com|lpt)[\d\u00b9\u00b2\u00b3])\s*(?:\.|$)/iu.test(
          part,
        ),
      )
    ) {
      return refuse("That is a device name, not a file.");
    }
    if (parts.some((part) => /^[^\s.]{1,6}~\d{1,6}(?:\.[^.]{0,3})?$/u.test(part))) {
      return refuse("That is a shortened name. Use the full one.");
    }
    // A folder called Tools.{ED7BA470-...} opens a control panel.
    if (parts.some((part) => /\{[\da-f]{8}-[\da-f-]{27}\}/iu.test(part))) {
      return refuse("That is a part of Windows, not a folder.");
    }
  } else {
    if (!raw.startsWith("/")) return refuse("That is not a full path on this computer.");
    if (raw.startsWith("//") || /^\/(?:net|network|dev)(?:\/|$)/iu.test(raw)) {
      return refuse("Network and device paths are not opened.");
    }
  }
  if (raw.split(/[\\/]/u).includes("..")) return refuse("That path goes back up a folder.");
  const normal = path.normalize(raw);
  const root = path.parse(normal).root;
  return { ok: true, path: normal.length > root.length ? normal.replace(/[\\/]+$/u, "") : normal };
}

const namesIn = (path: string) => path.split(/[\\/]/u).filter(Boolean);

/**
 * What `open_target` may open. Run it on the path as given and again on where it really leads,
 * since a link can point anywhere. `folder` says what is there.
 *
 * Text cannot show everything. The caller also refuses a mapped or mounted network drive, a file
 * Windows marks as hidden, and a folder a Mac treats as one package.
 */
export function checkOpenTarget(
  target: string,
  options: PagePolicyOptions & { readonly platform: FilePlatform; readonly folder?: boolean },
): TargetVerdict {
  if (/^https?:/iu.test(target)) {
    const url = URL.parse(target);
    if (url === null || !isWeb(url) || hasBrokenEscapes(url)) {
      return refuse("That address cannot be read.");
    }
    if (url.username !== "" || url.password !== "") {
      return refuse("That address carries a sign-in, so it is not opened.");
    }
    const category = webCategory(url, options);
    return category === null
      ? { ok: true, kind: "web", url: url.href }
      : refuse(`That address is ${BLOCKED_CATEGORY_LABELS[category]}, which agents never control.`);
  }
  if (/^[a-z][a-z0-9+.-]+:/iu.test(target)) {
    return refuse("Only web addresses, files and folders can be opened.");
  }
  const local = localPath(target, options.platform);
  if (!local.ok) return local;
  const names = namesIn(local.path);
  const name = names.at(-1) ?? "";
  if (names.some((part) => part.startsWith("."))) return refuse("Hidden files are not opened.");
  if (hasSecret(names, options.platform)) {
    return refuse("That looks like a key or password file.");
  }
  const extension = extensionOf(name);
  const isSettings =
    SETTINGS_FORMS.has(extension) &&
    APP_SETTINGS.test(wordsOf(name.trim().slice(0, -extension.length - 1)));
  if (APP_FOLDERS[options.platform].test(local.path) || isSettings) {
    return refuse("That belongs to an app or to the system, so it is not opened.");
  }
  if (names.some((part) => BUNDLES.has(extensionOf(part)))) {
    return refuse("That is a program or a library, not a document.");
  }
  // Past the check above, a .key file on a Mac is a Keynote deck.
  const isDeck = options.platform === "darwin" && extension === "key";
  if (options.folder !== true && !isDeck && !OPENABLE.has(extension)) {
    return refuse("Only documents, pictures, sound and video files are opened, never programs.");
  }
  const asks = options.folder !== true && ASKS_FIRST.has(extension);
  return { ok: true, kind: "path", path: local.path, ...(asks ? { asks: true as const } : {}) };
}

export interface FileScope {
  readonly platform: FilePlatform;
  /** The owner's own folders, such as Desktop, Documents and Downloads. */
  readonly roots: ReadonlyArray<string>;
}

/** Both systems ignore case in names by default, and a Mac may store accents either way. */
export const sameSpelling = (path: string) => path.normalize("NFC").toLowerCase();

/** Whether a file here may be moved, renamed or put in the Trash. */
export function checkOwnFile(raw: string, scope: FileScope): PathVerdict {
  const local = localPath(raw, scope.platform);
  if (!local.ok) return local;
  const separator = pathFor(scope.platform).sep;
  const wanted = sameSpelling(local.path);
  const root = scope.roots.find((folder) =>
    wanted.startsWith(`${sameSpelling(folder).replace(/[\\/]+$/u, "")}${separator}`),
  );
  if (root === undefined) return refuse("Only files inside your own folders can be moved.");
  const names = namesIn(wanted.slice(sameSpelling(root).replace(/[\\/]+$/u, "").length));
  if (names.some((part) => part.startsWith("."))) return refuse("Hidden files are not moved.");
  if (hasSecret(names, scope.platform)) return refuse("That looks like a key or password file.");
  if (SETTINGS_EXTENSIONS.has(extensionOf(names.at(-1) ?? ""))) {
    return refuse("Settings files are not moved.");
  }
  if (names.slice(0, -1).some((part) => BUNDLES.has(extensionOf(part)))) {
    return refuse("That is inside a program or a library.");
  }
  return local;
}

/** What both systems leave in folders by themselves. */
const SYSTEM_LITTER = /^(?:\.ds_store|\.localized|\._.*|desktop\.ini|thumbs\.db|icon\r)$/iu;
/** What ordinary programs leave in a client's or a website's folder. */
const PROGRAM_LITTER =
  /^\.(?:bridgesort|bridgelabelsandratings|bridgecache|bridgecachet|dropbox|dropbox\.attr|git|github|vscode|gitignore|gitattributes|gitkeep|gitmodules|editorconfig|nvmrc|prettierrc|prettierignore|eslintignore|~lock\..*#)$/iu;
/** Links and a website's own files. Moving a folder starts none of them. */
const FOUND_IN_FOLDERS = set("url webloc js sh py rb pl php");

/** Whether a hidden file with this name is only what a system or program leaves behind. */
export const isFolderLitter = (name: string) =>
  SYSTEM_LITTER.test(name) || PROGRAM_LITTER.test(name);

/** Whether a folder found in another one is one thing, such as a library, and not looked into. */
export const isWholeThing = (name: string) =>
  BUNDLES.has(extensionOf(name)) || name.toLowerCase() === ".git";

/** Why a folder holding something with this name is left alone, or null. */
export function refusedInsideFolder(
  name: string,
  platform: FilePlatform,
  use: "move" | "trash",
  isFolder = false,
): string | null {
  // A file still in iCloud goes by the name it will have: .passwords.csv.icloud.
  const waiting = /^\.(.+)\.icloud$/iu.exec(name)?.[1];
  if (waiting !== undefined) return refusedInsideFolder(waiting, platform, use, isFolder);
  if (isFolderLitter(name)) return null;
  if (name.startsWith(".")) return "That folder has hidden files in it.";
  if (isSecret(name, platform, !isFolder)) return "That folder has a key or password file in it.";
  if (SETTINGS_EXTENSIONS.has(extensionOf(name))) return "That folder has settings files in it.";
  const extension = extensionOf(name);
  return use === "move" && RUNNABLE.has(extension) && !FOUND_IN_FOLDERS.has(extension)
    ? "That folder has programs or scripts in it."
    : null;
}

const SAME_KIND: Readonly<Record<string, string>> = { jpeg: "jpg", tiff: "tif", htm: "html" };

export type MoveVerdict =
  | { readonly ok: true; readonly from: string; readonly to: string }
  | { readonly ok: false; readonly reason: string };

export function checkFileMove(from: string, to: string, scope: FileScope): MoveVerdict {
  const source = checkOwnFile(from, scope);
  if (!source.ok) return source;
  const target = checkOwnFile(to, scope);
  if (!target.ok) return target;
  if (source.path === target.path) return refuse("That is where the file already is.");
  const separator = pathFor(scope.platform).sep;
  if (sameSpelling(target.path).startsWith(`${sameSpelling(source.path)}${separator}`)) {
    return refuse("A folder cannot be moved into itself.");
  }
  // Renaming notes.txt to notes.command would make a program out of it.
  const [before, after] = [source.path, target.path].map((path) => {
    const extension = extensionOf(namesIn(path).at(-1)!);
    return SAME_KIND[extension] ?? extension;
  });
  if (before !== after) return refuse("The ending of a file name stays as it is.");
  // Some folders run what is put in them.
  if (RUNNABLE.has(before!)) return refuse("Programs, scripts and shortcuts are not moved.");
  return { ok: true, from: source.path, to: target.path };
}
