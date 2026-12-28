import {
  accountCodeExchangeBody,
  accountEndpoints,
  accountRefreshBody,
  accountRefreshRejected,
  accountTokensNeedRefresh,
  parseAccountTokenResponse,
  readAccountIdentity,
  type AccountAuthConfig,
  type AccountIdentity,
  type AccountTokens,
} from "@t3tools/shared/accountAuth";

export interface AccountTokenStorage {
  readonly read: () => Promise<AccountTokens | null>;
  readonly write: (tokens: AccountTokens) => Promise<void>;
  readonly clear: () => Promise<void>;
}

export interface AccountSessionSnapshot {
  readonly isLoaded: boolean;
  readonly tokens: AccountTokens | null;
  readonly identity: AccountIdentity | null;
}

export interface AccountTokenOptions {
  readonly forceRefresh?: boolean;
}

export class AccountSignInError extends Error {
  override readonly name = "AccountSignInError";
}

export class AccountTokenRefreshError extends Error {
  readonly _tag = "AccountTokenRefreshError";
  override readonly name = "AccountTokenRefreshError";
}

type RefreshOutcome =
  | { readonly status: "refreshed"; readonly tokens: AccountTokens }
  | { readonly status: "signed_out" }
  | {
      readonly status: "transient_failure";
      readonly fallbackTokens: AccountTokens | null;
      readonly message: string;
    };

const FORM_HEADERS = { "Content-Type": "application/x-www-form-urlencoded" } as const;

/**
 * The signed-in account's tokens: loading them, refreshing them (one refresh at a time, however
 * many callers ask), and dropping them. Platform pieces (storage, fetch, clock) are injected so
 * the rules stay testable without a device.
 */
export function createAccountSessionController(options: {
  readonly config: AccountAuthConfig;
  readonly storage: AccountTokenStorage;
  readonly fetch: typeof fetch;
  readonly now?: () => number;
}) {
  const { config, storage } = options;
  const now = options.now ?? Date.now;
  const endpoints = accountEndpoints(config.issuer);
  const listeners = new Set<() => void>();
  let snapshot: AccountSessionSnapshot = { isLoaded: false, tokens: null, identity: null };
  let refreshInFlight: Promise<RefreshOutcome> | null = null;
  let storageReadFailed = false;
  let reloadInFlight: Promise<void> | null = null;
  // Bumped whenever the session is replaced or dropped, so a refresh that started for an older
  // session cannot write its tokens back.
  let generation = 0;

  const publish = (tokens: AccountTokens | null) => {
    snapshot = {
      isLoaded: true,
      tokens,
      identity: tokens ? readAccountIdentity(tokens) : null,
    };
    for (const listener of listeners) listener();
  };

  const persist = async (tokens: AccountTokens) => {
    try {
      await storage.write(tokens);
    } catch (firstError) {
      // Retry once in case of a transient keychain/storage hiccup so rotated
      // refresh tokens are not silently lost across launches.
      try {
        await storage.write(tokens);
      } catch (retryError) {
        console.warn(
          "[AccountSession] Failed to persist account tokens:",
          retryError ?? firstError,
        );
      }
    }
  };

  const loadFromStorage = async () => {
    let stored: AccountTokens | null = null;
    let failed = false;
    try {
      stored = await storage.read();
    } catch (error) {
      failed = true;
      console.warn("[AccountSession] Failed to read stored account tokens:", error);
    }
    if (generation === 0) {
      storageReadFailed = failed;
      publish(stored);
    }
  };

  const loadPromise = loadFromStorage();

  const retryLoadIfNeeded = async () => {
    await loadPromise;
    if (!storageReadFailed || snapshot.tokens !== null || generation !== 0) {
      return;
    }
    if (reloadInFlight !== null) {
      return reloadInFlight;
    }
    reloadInFlight = loadFromStorage().finally(() => {
      reloadInFlight = null;
    });
    return reloadInFlight;
  };

  const dropSession = async () => {
    generation += 1;
    storageReadFailed = false;
    refreshInFlight = null;
    publish(null);
    try {
      await storage.clear();
    } catch (error) {
      console.warn("[AccountSession] Failed to clear stored account tokens:", error);
    }
  };

  const stillValid = (tokens: AccountTokens) => (tokens.expiresAtEpochMs > now() ? tokens : null);

  const runRefresh = async (): Promise<RefreshOutcome> => {
    const current = snapshot.tokens;
    const startedGeneration = generation;
    if (!current?.refreshToken) {
      if (startedGeneration === generation) await dropSession();
      return { status: "signed_out" };
    }
    let response: Response;
    try {
      response = await options.fetch(endpoints.token, {
        method: "POST",
        headers: FORM_HEADERS,
        body: accountRefreshBody(config, current.refreshToken).toString(),
      });
    } catch {
      // Offline or unreachable: keep the session and use the token while it is still valid.
      if (startedGeneration !== generation) return { status: "signed_out" };
      return {
        status: "transient_failure",
        fallbackTokens: stillValid(current),
        message: "Could not reach the sign-in server to refresh the account session.",
      };
    }
    const body: unknown = await response.json().catch(() => null);
    if (accountRefreshRejected(body)) {
      // The server rejected the refresh token (expired, revoked, session ended).
      if (startedGeneration === generation) await dropSession();
      return { status: "signed_out" };
    }
    const parsed = response.ok ? parseAccountTokenResponse(body, now()) : null;
    if (!parsed) {
      if (startedGeneration !== generation) return { status: "signed_out" };
      return {
        status: "transient_failure",
        fallbackTokens: stillValid(current),
        message: `The sign-in server could not refresh the account session (HTTP ${response.status}).`,
      };
    }
    const next: AccountTokens = {
      ...parsed,
      refreshToken: parsed.refreshToken ?? current.refreshToken,
      idToken: parsed.idToken ?? current.idToken,
    };
    if (startedGeneration !== generation) return { status: "signed_out" };
    publish(next);
    await persist(next);
    return { status: "refreshed", tokens: next };
  };

  const refresh = (): Promise<RefreshOutcome> => {
    const promise =
      refreshInFlight ??
      runRefresh().finally(() => {
        if (refreshInFlight === promise) {
          refreshInFlight = null;
        }
      });
    refreshInFlight = promise;
    return promise;
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    /** Resolves once the stored session has been read. */
    whenLoaded: () => loadPromise,
    retryLoadIfNeeded,

    /** A usable access token, refreshed first when it is close to expiring or forced. Null when signed out. */
    async getToken(tokenOptions?: AccountTokenOptions): Promise<string | null> {
      await loadPromise;
      const tokens = snapshot.tokens;
      if (!tokens) return null;
      const forceRefresh = tokenOptions?.forceRefresh === true;
      if (!forceRefresh && !accountTokensNeedRefresh(tokens, now())) {
        return tokens.accessToken;
      }
      const outcome = await refresh();
      if (outcome.status === "refreshed") {
        return outcome.tokens.accessToken;
      }
      if (outcome.status === "signed_out") {
        return null;
      }
      if (!forceRefresh && outcome.fallbackTokens !== null) {
        return outcome.fallbackTokens.accessToken;
      }
      throw new AccountTokenRefreshError(outcome.message);
    },

    /** Trades the authorization code from the browser hand-off for a session. */
    async completeSignIn(input: {
      readonly code: string;
      readonly verifier: string;
      readonly redirectUri: string;
    }): Promise<void> {
      let response: Response;
      try {
        response = await options.fetch(endpoints.token, {
          method: "POST",
          headers: FORM_HEADERS,
          body: accountCodeExchangeBody({ config, ...input }).toString(),
        });
      } catch {
        throw new AccountSignInError("Could not reach the sign-in server.");
      }
      const tokens = response.ok
        ? parseAccountTokenResponse(await response.json().catch(() => null), now())
        : null;
      if (!tokens) throw new AccountSignInError("Sign in could not be completed.");
      generation += 1;
      refreshInFlight = null;
      publish(tokens);
      await persist(tokens);
    },

    /** Drops the session on this device and ends it on the server, best effort. */
    async signOut(): Promise<void> {
      const refreshToken = snapshot.tokens?.refreshToken ?? null;
      await dropSession();
      if (!refreshToken) return;
      try {
        // Ends the server-side session, so the browser's single sign-on cookie stops working too.
        await options.fetch(endpoints.endSession, {
          method: "POST",
          headers: FORM_HEADERS,
          body: new URLSearchParams({
            client_id: config.clientId,
            refresh_token: refreshToken,
          }).toString(),
        });
      } catch {
        // Already signed out locally.
      }
    },
  };
}
