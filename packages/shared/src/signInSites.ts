/**
 * Which sites the owner's sign-ins may be brought into the shared browser for.
 *
 * The owner picks sites (registrable domains such as `fathom.ai`) from the cookies in a browser
 * on their own computer. The desktop app groups cookies by site and sends only the picked ones;
 * the server checks every cookie again against the same rules before it reaches the browser.
 *
 * - Gmail is never brought over: the Gmail and Inbox hosts. The shared browser's URL blocklist
 *   keeps those pages out too; this keeps their sessions out. Missive is an ordinary site since
 *   2026-11-13 (the owner unblocked it so agents can clean up and work the shared inboxes).
 * - The Google account (`google.com`) is never an ordinary site. Its cookies come over only when
 *   the owner ticks it on its own, because agents then act in that Google account.
 *
 * @module signInSites
 */

/** The site whose cookies carry the owner's Google account. */
export const GOOGLE_ACCOUNT_SITE = "google.com";

/** Hosts whose cookies never leave the owner's browser, with every subdomain. */
const BLOCKED_HOSTS: ReadonlyArray<string> = ["mail.google.com", "inbox.google.com"];

/**
 * Second-level labels under a two-letter country code that are themselves public suffixes
 * (`co.uk`, `com.au`). Not the whole Public Suffix List: this only groups cookies for a picker,
 * and the server matches cookies to the exact site the owner picked.
 */
const COUNTRY_SECOND_LEVELS: ReadonlySet<string> = new Set([
  "ac",
  "co",
  "com",
  "edu",
  "gov",
  "net",
  "ne",
  "or",
  "org",
]);

/** A cookie or page host, lower-cased, without the leading dot of a domain cookie or a trailing dot. */
export const normalizeHost = (host: string): string =>
  host.trim().toLowerCase().replace(/^\./u, "").replace(/\.$/u, "");

const HOST_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/u;

/** A DNS name with at least two labels. IP addresses and `localhost` are not sites. */
const isSiteHost = (host: string): boolean => HOST_PATTERN.test(normalizeHost(host));

/** The registrable domain a host belongs to (`app.fathom.ai` → `fathom.ai`), or null. */
export const signInSiteOf = (host: string): string | null => {
  const normalized = normalizeHost(host);
  if (!isSiteHost(normalized)) return null;
  const labels = normalized.split(".");
  const tld = labels.at(-1) ?? "";
  const second = labels.at(-2) ?? "";
  const take = tld.length === 2 && COUNTRY_SECOND_LEVELS.has(second) ? 3 : 2;
  if (labels.length < take) return null;
  return labels.slice(-take).join(".");
};

/** True when `host` is the site or one of its subdomains. */
export const hostBelongsToSite = (host: string, site: string): boolean => {
  const normalized = normalizeHost(host);
  const normalizedSite = normalizeHost(site);
  return normalized === normalizedSite || normalized.endsWith(`.${normalizedSite}`);
};

/** A host whose cookies are never brought over: Gmail or Inbox. */
export const isBlockedSignInHost = (host: string): boolean =>
  BLOCKED_HOSTS.some((blocked) => hostBelongsToSite(host, blocked));

/** A site the owner can never pick: a Gmail host, or something that is not a registrable domain. */
export const isBlockedSignInSite = (site: string): boolean => {
  const normalized = normalizeHost(site);
  return signInSiteOf(normalized) !== normalized || BLOCKED_HOSTS.includes(normalized);
};

/**
 * The picked site a cookie host is brought over for, or null when it is not brought over.
 * `sites` are the owner's picks; the Google account counts only when `includeGoogleAccount`.
 */
export const signInSiteForHost = (
  host: string,
  sites: ReadonlyArray<string>,
  includeGoogleAccount: boolean,
): string | null => {
  if (isBlockedSignInHost(host)) return null;
  const site = signInSiteOf(host);
  if (site === null) return null;
  if (site === GOOGLE_ACCOUNT_SITE) return includeGoogleAccount ? GOOGLE_ACCOUNT_SITE : null;
  return sites.includes(site) && !isBlockedSignInSite(site) ? site : null;
};
