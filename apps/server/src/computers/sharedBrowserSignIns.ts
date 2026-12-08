/**
 * Brings the owner's sign-ins from a browser on their own computer into the shared browser.
 *
 * Google refuses to sign in inside a browser driven over DevTools ("This browser or app may not
 * be secure"), so a site that only offers Google sign-in cannot be signed into in the shared
 * browser itself. The owner signs in once in their own browser; the desktop app reads that
 * site's cookies and sends them here over the owner's session, and they go into the shared
 * browser through DevTools (`Storage.setCookies`). No file is copied.
 *
 * - Owner-only. A guest session is refused before anything is read.
 * - Only the sites the owner picked. Every cookie is checked again here: one for a site that was
 *   not picked, or for Gmail or Inbox, refuses the whole request.
 * - The Google account only when the owner ticked it on its own.
 * - Cookie values never reach a log, an error, an agent or a thread. They are Redacted from the
 *   moment they are decoded and unwrapped only into the DevTools call; logs carry sites and counts.
 *
 * @module sharedBrowserSignIns
 */
import {
  ComputerError,
  type ComputerImportSignInsInput,
  type ComputerImportSignInsResult,
  type SharedBrowserCookie,
  type SignInPageState,
} from "@t3tools/contracts";
import {
  GOOGLE_ACCOUNT_SITE,
  hostBelongsToSite,
  isBlockedSignInHost,
  isBlockedSignInSite,
  normalizeHost,
  signInSiteForHost,
} from "@t3tools/shared/signInSites";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { CdpClient } from "./ComputerCdp.ts";
import { isSignInPage, PAGE_STATE, type PageState } from "./signInPage.ts";

const refuse = (message: string) => new ComputerError({ reason: "invalid_request", message });

export const OWNER_ONLY_MESSAGE =
  "Only the owner can bring sign-ins into the shared browser. Sign in to CodeWrench as the owner.";
export const MAIL_REFUSED_MESSAGE =
  "Gmail sign-ins (Gmail and Inbox) are never brought into the shared browser.";

const PAGE_LOAD_TIMEOUT = Duration.seconds(12);
const READY_POLL = Duration.millis(250);

const Targets = Schema.Struct({
  targetInfos: Schema.Array(
    Schema.Struct({
      targetId: Schema.String,
      type: Schema.String,
      url: Schema.String,
      title: Schema.String,
    }),
  ),
});
const decodeTargets = Schema.decodeUnknownOption(Targets);
const decodeSession = Schema.decodeUnknownOption(Schema.Struct({ sessionId: Schema.String }));
const decodeCreated = Schema.decodeUnknownOption(Schema.Struct({ targetId: Schema.String }));
const decodeEvaluate = Schema.decodeUnknownOption(
  Schema.Struct({ result: Schema.Struct({ value: Schema.optional(Schema.Unknown) }) }),
);

interface Page {
  readonly targetId: string;
  readonly url: string;
  readonly title: string;
}

/** The host a cookie is stored for, or null when its address does not hold together. */
const cookieHost = (cookie: SharedBrowserCookie): string | null => {
  let url: URL;
  try {
    url = new URL(cookie.url);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = normalizeHost(url.hostname);
  if (cookie.domain !== undefined && normalizeHost(cookie.domain) !== host) return null;
  return host;
};

const SAME_SITE: Readonly<Record<SharedBrowserCookie["sameSite"], string | undefined>> = {
  unspecified: undefined,
  no_restriction: "None",
  lax: "Lax",
  strict: "Strict",
};

/** The DevTools `CookieParam` for one cookie. The only place a value is unwrapped. */
const cookieParam = (cookie: SharedBrowserCookie) => {
  const sameSite = SAME_SITE[cookie.sameSite];
  return {
    name: cookie.name,
    value: Redacted.value(cookie.value),
    url: cookie.url,
    ...(cookie.domain === undefined ? {} : { domain: cookie.domain }),
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    ...(sameSite === undefined ? {} : { sameSite }),
    ...(cookie.expirationDate === undefined ? {} : { expires: cookie.expirationDate }),
  };
};

/**
 * Checks the request and sorts its cookies by the site they are for. Refuses the whole request
 * when anything falls outside what the owner picked, rather than quietly dropping it.
 */
const planSignInImport = (
  request: ComputerImportSignInsInput,
  nowSeconds: number,
): Effect.Effect<
  ReadonlyArray<{
    readonly site: string;
    readonly cookies: ReadonlyArray<SharedBrowserCookie>;
    readonly expired: number;
  }>,
  ComputerError
> =>
  Effect.gen(function* () {
    const sites = [...new Set(request.sites.map(normalizeHost))];
    if (sites.length === 0 && !request.includeGoogleAccount) {
      return yield* refuse("Pick at least one site to bring over.");
    }
    for (const site of sites) {
      if (site === GOOGLE_ACCOUNT_SITE) {
        return yield* refuse(
          "The Google account comes over only through its own tick, with its warning.",
        );
      }
      if (isBlockedSignInHost(site)) return yield* refuse(MAIL_REFUSED_MESSAGE);
      if (isBlockedSignInSite(site))
        return yield* refuse(`${site} is not a site that can be picked.`);
    }
    const picked = request.includeGoogleAccount ? [...sites, GOOGLE_ACCOUNT_SITE] : sites;
    const bySite = new Map(
      picked.map((site) => [site, { cookies: [] as SharedBrowserCookie[], expired: 0 }]),
    );
    for (const cookie of request.cookies) {
      const host = cookieHost(cookie);
      if (host === null) return yield* refuse("A cookie's address could not be read.");
      if (isBlockedSignInHost(host)) return yield* refuse(MAIL_REFUSED_MESSAGE);
      const site = signInSiteForHost(host, sites, request.includeGoogleAccount);
      const entry = site === null ? undefined : bySite.get(site);
      if (entry === undefined) {
        return yield* refuse(`A cookie for ${host} is not for one of the sites you picked.`);
      }
      if (cookie.expirationDate !== undefined && cookie.expirationDate <= nowSeconds) {
        entry.expired += 1;
      } else {
        entry.cookies.push(cookie);
      }
    }
    return picked.map((site) => ({ site, ...bySite.get(site)! }));
  });

/**
 * Writes one site's cookies. In one call first; if the browser refuses the batch (one malformed
 * cookie fails it whole), one at a time so a bad cookie only costs itself. The browser's own error
 * text is not passed on.
 */
const writeCookies = (cdp: CdpClient, cookies: ReadonlyArray<SharedBrowserCookie>) =>
  Effect.gen(function* () {
    if (cookies.length === 0) return { imported: 0, skipped: 0 };
    const batch = yield* cdp.send("Storage.setCookies", { cookies: cookies.map(cookieParam) }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (batch) return { imported: cookies.length, skipped: 0 };
    let imported = 0;
    for (const cookie of cookies) {
      const written = yield* cdp
        .send("Storage.setCookies", { cookies: [cookieParam(cookie)] })
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      if (written) imported += 1;
    }
    return { imported, skipped: cookies.length - imported };
  });

const listPages = (cdp: CdpClient) =>
  cdp.send("Target.getTargets").pipe(
    Effect.map((raw) => {
      const decoded = decodeTargets(raw);
      return Option.isNone(decoded)
        ? []
        : decoded.value.targetInfos.filter(
            (target) => target.type === "page" && /^https?:/u.test(target.url),
          );
    }),
  );

const pageHost = (url: string): string | null => {
  try {
    return normalizeHost(new URL(url).hostname);
  } catch {
    return null;
  }
};

const evaluate = (cdp: CdpClient, sessionId: string, expression: string) =>
  cdp
    .send("Runtime.evaluate", { expression, returnByValue: true }, sessionId)
    .pipe(Effect.map((raw) => Option.getOrUndefined(decodeEvaluate(raw))?.result.value));

/** Waits for the page to load, then reads whether it still asks to sign in. */
const settle = (cdp: CdpClient, sessionId: string, targetId: string) =>
  Effect.gen(function* () {
    yield* Effect.sleep(Duration.millis(500));
    const state = yield* evaluate(cdp, sessionId, PAGE_STATE).pipe(
      Effect.map((value) => value as PageState | undefined),
      Effect.orElseSucceed(() => undefined),
      Effect.repeat({
        until: (value) => value?.ready === "complete",
        schedule: Schedule.spaced(READY_POLL),
      }),
      Effect.timeoutOrElse({ duration: PAGE_LOAD_TIMEOUT, orElse: () => Effect.void }),
    );
    const page = (yield* listPages(cdp)).find((candidate) => candidate.targetId === targetId);
    if (state?.ready !== "complete" || page === undefined) {
      return { page: "unknown" as SignInPageState, title: page?.title };
    }
    return {
      page: (isSignInPage(state, page.url) ? "sign_in_page" : "no_sign_in_form") as SignInPageState,
      title: page.title,
    };
  }).pipe(Effect.orElseSucceed(() => ({ page: "unknown" as SignInPageState, title: undefined })));

/**
 * Reloads the site's open tabs so they pick up the sign-in, or opens the site when no tab shows
 * it, and reports what the first of them shows. The Google account opens no tab of its own.
 */
const reloadSite = (cdp: CdpClient, site: string) =>
  Effect.gen(function* () {
    const pages = (yield* listPages(cdp)).filter((page) => {
      const host = pageHost(page.url);
      return host !== null && hostBelongsToSite(host, site);
    });
    let shown: Page | undefined;
    for (const page of pages) {
      const attached = decodeSession(
        yield* cdp.send("Target.attachToTarget", { targetId: page.targetId, flatten: true }),
      );
      if (Option.isNone(attached)) continue;
      yield* cdp.send("Page.reload", {}, attached.value.sessionId).pipe(Effect.ignore);
      shown ??= page;
    }
    if (shown === undefined) {
      if (site === GOOGLE_ACCOUNT_SITE) return { page: "unknown" as SignInPageState };
      const created = decodeCreated(
        yield* cdp.send("Target.createTarget", { url: `https://${site}/` }),
      );
      if (Option.isNone(created)) return { page: "unknown" as SignInPageState };
      shown = { targetId: created.value.targetId, url: `https://${site}/`, title: "" };
    }
    const attached = decodeSession(
      yield* cdp.send("Target.attachToTarget", { targetId: shown.targetId, flatten: true }),
    );
    if (Option.isNone(attached)) return { page: "unknown" as SignInPageState };
    const settled = yield* settle(cdp, attached.value.sessionId, shown.targetId);
    return settled.title
      ? { page: settled.page, pageTitle: settled.title }
      : { page: settled.page };
  }).pipe(Effect.orElseSucceed(() => ({ page: "unknown" as SignInPageState })));

export const importSignIns = Effect.fn("computers.importSignIns")(function* (input: {
  /** `isOwnerSession` for the calling session, decided by the RPC layer. */
  readonly isOwner: boolean;
  readonly request: ComputerImportSignInsInput;
  readonly nowSeconds: number;
  /** Starts the shared browser if needed and opens its DevTools pipe. */
  readonly openCdp: Effect.Effect<CdpClient, ComputerError, Scope.Scope>;
}) {
  if (!input.isOwner) return yield* refuse(OWNER_ONLY_MESSAGE);
  const plan = yield* planSignInImport(input.request, input.nowSeconds);
  const result: ComputerImportSignInsResult = yield* Effect.scoped(
    Effect.gen(function* () {
      const cdp = yield* input.openCdp;
      const sites = [];
      for (const entry of plan) {
        const written = yield* writeCookies(cdp, entry.cookies);
        const shown =
          written.imported > 0 ? yield* reloadSite(cdp, entry.site) : { page: "unknown" as const };
        sites.push({
          site: entry.site,
          imported: written.imported,
          skipped: written.skipped + entry.expired,
          ...shown,
        });
      }
      return { sites };
    }),
  );
  yield* Effect.logInfo("owner brought sign-ins into the shared browser", {
    sites: result.sites.map(({ site, imported, skipped, page }) => ({
      site,
      imported,
      skipped,
      page,
    })),
  });
  return result;
});
