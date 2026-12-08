import {
  BROWSER_IMPORT_FAILURE_COPY,
  BrowserImportFailureReason,
  type BrowserImportSource,
  type ComputerImportSignInsInput,
  type SignInCookie,
  type SignInPageState,
  type SignInSite,
} from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";

/** A profile the owner can read sign-ins from, or a browser that needs a step first. */
export interface SignInProfileChoice {
  readonly key: string;
  readonly sourceId: BrowserImportSource["id"];
  readonly label: string;
  readonly profileDirectory: string | null;
  readonly cookieCount: number | undefined;
  /** What the owner must do first (quit the browser, allow access), when anything. */
  readonly blocked: string | null;
}

/**
 * Chrome first, since that is where the owner signs in; then every other browser found here.
 * Browsers that are not installed, or cannot be read on this platform, are left out.
 */
export function signInProfileChoices(
  sources: ReadonlyArray<BrowserImportSource>,
): ReadonlyArray<SignInProfileChoice> {
  const ordered = [...sources].sort(
    (left, right) => Number(right.id === "chrome") - Number(left.id === "chrome"),
  );
  return ordered.flatMap((source): ReadonlyArray<SignInProfileChoice> => {
    if (source.unavailable === "notInstalled" || source.unavailable === "unsupportedPlatform") {
      return [];
    }
    if (source.unavailable !== undefined) {
      return [
        {
          key: source.id,
          sourceId: source.id,
          label: source.name,
          profileDirectory: null,
          cookieCount: undefined,
          blocked: BROWSER_IMPORT_FAILURE_COPY[source.unavailable],
        },
      ];
    }
    return source.profiles.map((profile) => ({
      key: `${source.id}:${profile.directory}`,
      sourceId: source.id,
      label: source.profiles.length > 1 ? `${source.name}: ${profile.name}` : source.name,
      profileDirectory: profile.directory,
      cookieCount: profile.cookieCount,
      blocked: null,
    }));
  });
}

/** The desktop app flattens its errors to a message carrying the reason token. */
export function signInReadFailure(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  const reason = BrowserImportFailureReason.literals.find((candidate) =>
    message.includes(`failed: ${candidate}.`),
  );
  return BROWSER_IMPORT_FAILURE_COPY[reason ?? "readFailed"];
}

export function filterSignInSites(
  sites: ReadonlyArray<SignInSite>,
  query: string,
): ReadonlyArray<SignInSite> {
  const needle = query.trim().toLowerCase();
  return needle.length === 0 ? sites : sites.filter((site) => site.site.includes(needle));
}

/** The RPC payload. Values are wrapped at once, so they print as redacted if anything logs them. */
export function signInImportPayload(input: {
  readonly cookies: ReadonlyArray<SignInCookie>;
  readonly sites: ReadonlyArray<string>;
  readonly includeGoogleAccount: boolean;
}): ComputerImportSignInsInput {
  return {
    sites: [...input.sites],
    includeGoogleAccount: input.includeGoogleAccount,
    cookies: input.cookies.map((cookie) => ({ ...cookie, value: Redacted.make(cookie.value) })),
  };
}

export function signInPageLabel(site: string, page: SignInPageState): string {
  switch (page) {
    case "no_sign_in_form":
      return "Signed in: the page shows no sign-in form.";
    case "sign_in_page":
      return `${site} still shows a sign-in page. Sign in to it in your browser again, then bring it over again.`;
    case "unknown":
      return "The page did not finish loading. Look at the shared browser to check.";
  }
}
