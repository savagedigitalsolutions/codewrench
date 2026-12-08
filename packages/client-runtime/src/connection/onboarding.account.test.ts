import {
  AuthAdministrativeScopes,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import { remoteHttpClientLayer } from "../rpc/http.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
} from "./catalog.ts";
import * as AccessServiceTokenStore from "./accessServiceTokenStore.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import { BearerConnectionTarget } from "./model.ts";
import * as ConnectionOnboarding from "./onboarding.ts";
import {
  prepareAccountRegistration,
  prepareAccountRenewalRegistration,
  savedSessionExpiresAt,
  probeAccountSignInMode,
} from "./onboarding.ts";
import * as EnvironmentRegistry from "./registry.ts";

const PRESENTATION = Layer.succeed(
  ClientCapabilities.ClientPresentation,
  ClientCapabilities.ClientPresentation.of({
    metadata: { label: "T3 Code Test", deviceType: "desktop", os: "Test OS" },
    scopes: AuthAdministrativeScopes,
  }),
);

const TRACE = { traceId: "trace-1" };
const refused = () =>
  Response.json(
    {
      _tag: "EnvironmentAuthInvalidError",
      code: "auth_invalid",
      reason: "invalid_credential",
      ...TRACE,
    },
    { status: 401 },
  );
const notOwner = () =>
  Response.json(
    { _tag: "EnvironmentAccountNotOwnerError", code: "account_not_owner", ...TRACE },
    { status: 403 },
  );
const unavailable = () =>
  Response.json(
    {
      _tag: "EnvironmentAccountSignInUnavailableError",
      code: "account_sign_in_unavailable",
      ...TRACE,
    },
    { status: 404 },
  );
const issued = (token: string) =>
  Response.json({
    access_token: token,
    issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
    token_type: "Bearer",
    expires_in: 2_592_000,
    scope: AuthAdministrativeScopes.join(" "),
  });

function environment(
  tokenResponses: ReadonlyArray<() => Response>,
  options?: { readonly accountSignIn?: "allowed" | "required" },
) {
  const calls: Array<{ readonly url: string; readonly body: URLSearchParams }> = [];
  let next = 0;
  const fetchFn = ((input, init = {}) => {
    const url = String(input);
    const body =
      init.body instanceof Uint8Array
        ? new URLSearchParams(new TextDecoder().decode(init.body))
        : new URLSearchParams(String(init.body ?? ""));
    calls.push({ url, body });
    if (url.endsWith("/.well-known/t3/environment")) {
      return Promise.resolve(
        Response.json({
          environmentId: "environment-account",
          label: "Owner machine",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          capabilities: { repositoryIdentity: true },
        }),
      );
    }
    if (url.endsWith("/api/auth/session")) {
      return Promise.resolve(
        Response.json({
          authenticated: false,
          auth: {
            policy: "remote-reachable",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["browser-session-cookie", "bearer-access-token"],
            sessionCookieName: "t3_session",
          },
          ...(options?.accountSignIn ? { accountSignIn: options.accountSignIn } : {}),
        }),
      );
    }
    if (url.endsWith("/oauth/token")) {
      const respond = tokenResponses[next] ?? tokenResponses.at(-1);
      next += 1;
      return Promise.resolve(respond?.() ?? refused());
    }
    return Promise.reject(new Error(`Unexpected request: ${url}`));
  }) satisfies typeof fetch;
  return { calls, layer: Layer.mergeAll(PRESENTATION, remoteHttpClientLayer(fetchFn)) };
}

const tokens = (...values: ReadonlyArray<string | null>) => {
  const requests: Array<{ readonly forceRefresh: boolean }> = [];
  let index = 0;
  return {
    requests,
    getAccountToken: async (options?: { readonly forceRefresh?: boolean }) => {
      requests.push({ forceRefresh: options?.forceRefresh === true });
      const value = values[Math.min(index, values.length - 1)] ?? null;
      index += 1;
      return value;
    },
  };
};

const tokenCalls = <T extends { readonly url: string }>(calls: ReadonlyArray<T>) =>
  calls.filter((call) => call.url.endsWith("/oauth/token"));

describe("connection onboarding with an account", () => {
  it.effect(
    "stores the same bearer registration a pairing code would, from the account token",
    () =>
      Effect.gen(function* () {
        const env = environment([() => issued("bearer-from-account")]);
        const account = tokens("account-token");
        const registration = yield* prepareAccountRegistration({
          host: "remote.example.test",
          getAccountToken: account.getAccountToken,
        }).pipe(Effect.provide(env.layer));

        expect(registration).toMatchObject({
          _tag: "BearerConnectionRegistration",
          target: {
            environmentId: "environment-account",
            connectionId: "bearer:environment-account",
          },
          profile: {
            httpBaseUrl: "https://remote.example.test/",
            wsBaseUrl: "wss://remote.example.test/",
          },
          credential: { token: "bearer-from-account" },
        });
        // The connection remembers it came from the account, so signing out can find it.
        expect(registration.profile.openedWith).toBe("account");
        const [request] = tokenCalls(env.calls);
        expect(request?.body.get("subject_token")).toBe("account-token");
        expect(request?.body.get("subject_token_type")).toBe(
          "urn:t3:params:oauth:token-type:account-access-token",
        );
        // The owner's scopes are decided by the server, so none are requested.
        expect(request?.body.get("scope")).toBeNull();
        expect(request?.body.get("client_label")).toBe("T3 Code Test");
        expect(account.requests).toEqual([{ forceRefresh: false }]);
      }),
  );

  it.effect("refreshes the account token once when the environment refuses it", () =>
    Effect.gen(function* () {
      const env = environment([refused, () => issued("bearer-after-refresh")]);
      const account = tokens("stale", "fresh");
      const registration = yield* prepareAccountRegistration({
        host: "remote.example.test",
        getAccountToken: account.getAccountToken,
      }).pipe(Effect.provide(env.layer));
      expect(registration.credential.token).toBe("bearer-after-refresh");
      expect(account.requests).toEqual([{ forceRefresh: false }, { forceRefresh: true }]);
      expect(tokenCalls(env.calls).map((call) => call.body.get("subject_token"))).toEqual([
        "stale",
        "fresh",
      ]);
    }),
  );

  it.effect("asks for a new sign-in when the refreshed token is refused too", () =>
    Effect.gen(function* () {
      const env = environment([refused]);
      const account = tokens("stale", "still-bad");
      const error = yield* prepareAccountRegistration({
        host: "remote.example.test",
        getAccountToken: account.getAccountToken,
      }).pipe(Effect.provide(env.layer), Effect.flip);
      expect(error).toMatchObject({ reason: "authentication" });
      expect(error.message).toContain("Sign in again");
      expect(tokenCalls(env.calls)).toHaveLength(2);
    }),
  );

  it.effect("does not call the environment's token endpoint when signed out", () =>
    Effect.gen(function* () {
      const env = environment([() => issued("never")]);
      const error = yield* prepareAccountRegistration({
        host: "remote.example.test",
        getAccountToken: tokens(null).getAccountToken,
      }).pipe(Effect.provide(env.layer), Effect.flip);
      expect(error).toMatchObject({
        reason: "authentication",
        message: "Sign in to your account first.",
      });
      expect(tokenCalls(env.calls)).toHaveLength(0);
    }),
  );

  it.effect("says the environment belongs to someone else, without retrying", () =>
    Effect.gen(function* () {
      const env = environment([notOwner]);
      const account = tokens("account-token", "other");
      const error = yield* prepareAccountRegistration({
        host: "remote.example.test",
        getAccountToken: account.getAccountToken,
      }).pipe(Effect.provide(env.layer), Effect.flip);
      expect(error).toMatchObject({ reason: "permission" });
      expect(error.message).toContain("belongs to a different account");
      expect(tokenCalls(env.calls)).toHaveLength(1);
      expect(account.requests).toHaveLength(1);
    }),
  );

  it.effect("points to a pairing code when the environment does not offer account sign-in", () =>
    Effect.gen(function* () {
      const env = environment([unavailable]);
      const error = yield* prepareAccountRegistration({
        host: "remote.example.test",
        getAccountToken: tokens("account-token").getAccountToken,
      }).pipe(Effect.provide(env.layer), Effect.flip);
      expect(error).toMatchObject({ reason: "unsupported" });
      expect(error.message).toContain("pairing code");
    }),
  );

  it.effect("rejects an empty address before any request", () =>
    Effect.gen(function* () {
      const env = environment([]);
      const error = yield* prepareAccountRegistration({
        host: " ",
        getAccountToken: tokens("account-token").getAccountToken,
      }).pipe(Effect.provide(env.layer), Effect.flip);
      expect(error).toMatchObject({ reason: "configuration" });
      expect(env.calls).toEqual([]);
    }),
  );

  it.effect("learns the account sign-in mode from the unauthenticated session state", () =>
    Effect.gen(function* () {
      for (const mode of ["allowed", "required", undefined] as const) {
        const env = environment([], mode ? { accountSignIn: mode } : undefined);
        const found = yield* probeAccountSignInMode({ host: "remote.example.test" }).pipe(
          Effect.provide(env.layer),
        );
        expect(found).toBe(mode ?? "off");
        expect(env.calls.map((call) => call.url)).toEqual([
          "https://remote.example.test/api/auth/session",
        ]);
      }
    }),
  );
});

describe("signing out of the account", () => {
  const entryFor = (id: string, openedWith: "account" | undefined): ConnectionCatalogEntry => {
    const environmentId = EnvironmentId.make(id);
    const connectionId = `bearer:${id}`;
    return {
      target: new BearerConnectionTarget({ environmentId, label: id, connectionId }),
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId,
          environmentId,
          label: id,
          httpBaseUrl: `https://${id}.example.test/`,
          wsBaseUrl: `wss://${id}.example.test/`,
          ...(openedWith ? { openedWith } : {}),
        }),
      ),
      enabled: true,
    };
  };

  const run = (
    saved: ReadonlyArray<ConnectionCatalogEntry>,
    options?: { readonly unreachable?: ReadonlyArray<string> },
  ) =>
    Effect.gen(function* () {
      const requests: Array<{ readonly url: string; readonly authorization: string | null }> = [];
      const fetchFn = ((input, init = {}) => {
        const url = String(input);
        const headers = new Headers(init.headers);
        requests.push({ url, authorization: headers.get("authorization") });
        if (options?.unreachable?.some((host) => url.includes(host))) {
          return Promise.reject(new TypeError("offline"));
        }
        return Promise.resolve(Response.json({ signedOut: true }));
      }) satisfies typeof fetch;
      const removed: string[] = [];
      const entries = yield* SubscriptionRef.make(
        new Map(saved.map((entry) => [entry.target.environmentId, entry])),
      );
      const registry = {
        entries,
        remove: (environmentId: EnvironmentId) =>
          Effect.sync(() => void removed.push(environmentId)),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
      const credentials = ConnectionCredentialStore.make({
        get: (connectionId) =>
          Effect.succeed(
            Option.some(new BearerConnectionCredential({ token: `token-${connectionId}` })),
          ),
        put: () => Effect.void,
        remove: () => Effect.void,
      });
      const accessServiceTokens = AccessServiceTokenStore.make({
        get: () => Effect.succeed(Option.none()),
        put: () => Effect.void,
        remove: () => Effect.void,
      });
      const onboarding = yield* ConnectionOnboarding.make.pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(ConnectionCredentialStore.ConnectionCredentialStore, credentials),
        Effect.provideService(AccessServiceTokenStore.AccessServiceTokenStore, accessServiceTokens),
        Effect.provideService(
          ClientCapabilities.SshEnvironmentGateway,
          {} as ClientCapabilities.SshEnvironmentGateway["Service"],
        ),
        Effect.provide(Layer.mergeAll(PRESENTATION, remoteHttpClientLayer(fetchFn))),
      );
      const forgotten = yield* onboarding.signOutAccountConnections();
      return { forgotten, removed, requests };
    });

  it.effect("ends and forgets the connections the account opened, and only those", () =>
    Effect.gen(function* () {
      const { forgotten, removed, requests } = yield* run([
        entryFor("owned", "account"),
        entryFor("paired", undefined),
        entryFor("owned-too", "account"),
      ]);
      expect(forgotten).toBe(2);
      expect(removed.toSorted()).toEqual(["owned", "owned-too"]);
      // Each session is ended with its own saved token before it is forgotten.
      expect(requests.toSorted((a, b) => a.url.localeCompare(b.url))).toEqual([
        {
          url: "https://owned-too.example.test/api/auth/logout",
          authorization: "Bearer token-bearer:owned-too",
        },
        {
          url: "https://owned.example.test/api/auth/logout",
          authorization: "Bearer token-bearer:owned",
        },
      ]);
    }),
  );

  it.effect("forgets a connection even when its machine cannot be reached", () =>
    Effect.gen(function* () {
      const { forgotten, removed } = yield* run(
        [entryFor("asleep", "account"), entryFor("awake", "account")],
        { unreachable: ["asleep"] },
      );
      expect(forgotten).toBe(2);
      expect(removed.toSorted()).toEqual(["asleep", "awake"]);
    }),
  );

  it.effect("does nothing when no connection was opened with the account", () =>
    Effect.gen(function* () {
      const { forgotten, removed, requests } = yield* run([entryFor("paired", undefined)]);
      expect(forgotten).toBe(0);
      expect(removed).toEqual([]);
      expect(requests).toEqual([]);
    }),
  );
});

describe("renewing a connection the account opened", () => {
  const savedProfile = (openedWith: "account" | undefined) =>
    new BearerConnectionProfile({
      connectionId: "bearer:saved-connection",
      environmentId: EnvironmentId.make("environment-account"),
      label: "My Server",
      httpBaseUrl: "https://remote.example.test/",
      wsBaseUrl: "wss://remote.example.test/",
      ...(openedWith ? { openedWith } : {}),
    });
  // A saved session token as the server signs it: base64url JSON claims, then a signature.
  const sessionToken = (exp: number) =>
    `${btoa(JSON.stringify({ v: 1, kind: "session", exp }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "")}.signature`;
  const expiredAt = 1_000_000;
  const expired = { savedToken: sessionToken(expiredAt), nowMs: expiredAt + 1 };

  it("reads when a saved session runs out, and nothing from a token it cannot read", () => {
    expect(savedSessionExpiresAt(sessionToken(expiredAt))).toBe(expiredAt);
    expect(savedSessionExpiresAt("not-a-session")).toBeNull();
    expect(savedSessionExpiresAt("")).toBeNull();
  });

  it.effect(
    "does not renew a session that has not run out, so one ended on the machine stays ended",
    () =>
      Effect.gen(function* () {
        const env = environment([() => issued("never")]);
        const error = yield* prepareAccountRenewalRegistration({
          environmentId: EnvironmentId.make("environment-account"),
          profile: savedProfile("account"),
          savedToken: sessionToken(expiredAt),
          nowMs: expiredAt - 10 * 60_000,
          getAccountToken: tokens("account-token").getAccountToken,
          accessServiceToken: undefined,
        }).pipe(Effect.provide(env.layer), Effect.flip);
        expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "authentication" });

        // Moments before it runs out by this device's clock, which may be slow: try again later.
        const soon = yield* prepareAccountRenewalRegistration({
          environmentId: EnvironmentId.make("environment-account"),
          profile: savedProfile("account"),
          savedToken: sessionToken(expiredAt),
          nowMs: expiredAt - 1,
          getAccountToken: tokens("account-token").getAccountToken,
          accessServiceToken: undefined,
        }).pipe(Effect.provide(env.layer), Effect.flip);
        expect(soon).toMatchObject({ _tag: "ConnectionTransientError" });
        expect(env.calls).toEqual([]);

        const unreadable = yield* prepareAccountRenewalRegistration({
          environmentId: EnvironmentId.make("environment-account"),
          profile: savedProfile("account"),
          savedToken: "opaque-token",
          nowMs: expiredAt + 1,
          getAccountToken: tokens("account-token").getAccountToken,
          accessServiceToken: undefined,
        }).pipe(Effect.provide(env.layer), Effect.flip);
        expect(unreadable).toMatchObject({ reason: "authentication" });
        expect(env.calls).toEqual([]);
      }),
  );

  it.effect("exchanges the account token again and keeps the saved name and connection", () =>
    Effect.gen(function* () {
      const env = environment([() => issued("renewed-bearer")]);
      const account = tokens("account-token");
      const registration = yield* prepareAccountRenewalRegistration({
        environmentId: EnvironmentId.make("environment-account"),
        profile: savedProfile("account"),
        ...expired,
        getAccountToken: account.getAccountToken,
        accessServiceToken: undefined,
      }).pipe(Effect.provide(env.layer));
      expect(registration).toMatchObject({
        target: { connectionId: "bearer:saved-connection", label: "My Server" },
        profile: {
          connectionId: "bearer:saved-connection",
          label: "My Server",
          httpBaseUrl: "https://remote.example.test/",
          openedWith: "account",
        },
        credential: { token: "renewed-bearer" },
      });
      expect(tokenCalls(env.calls).map((call) => call.url)).toEqual([
        "https://remote.example.test/oauth/token",
      ]);
    }),
  );

  it.effect("leaves a connection a pairing code opened to Pair again", () =>
    Effect.gen(function* () {
      const env = environment([() => issued("never")]);
      const error = yield* prepareAccountRenewalRegistration({
        environmentId: EnvironmentId.make("environment-account"),
        profile: savedProfile(undefined),
        ...expired,
        getAccountToken: tokens("account-token").getAccountToken,
        accessServiceToken: undefined,
      }).pipe(Effect.provide(env.layer), Effect.flip);
      expect(error).toMatchObject({ reason: "authentication" });
      expect(env.calls).toEqual([]);
    }),
  );

  it.effect("asks for a sign-in, without renewing, when the account is signed out", () =>
    Effect.gen(function* () {
      const env = environment([() => issued("never")]);
      const error = yield* prepareAccountRenewalRegistration({
        environmentId: EnvironmentId.make("environment-account"),
        profile: savedProfile("account"),
        ...expired,
        getAccountToken: tokens(null).getAccountToken,
        accessServiceToken: undefined,
      }).pipe(Effect.provide(env.layer), Effect.flip);
      expect(error).toMatchObject({ reason: "authentication" });
      expect(tokenCalls(env.calls)).toHaveLength(0);
    }),
  );

  it.effect("refuses a saved address that now answers as another environment", () =>
    Effect.gen(function* () {
      const env = environment([() => issued("other")]);
      const error = yield* prepareAccountRenewalRegistration({
        environmentId: EnvironmentId.make("some-other-environment"),
        profile: savedProfile("account"),
        ...expired,
        getAccountToken: tokens("account-token").getAccountToken,
        accessServiceToken: undefined,
      }).pipe(Effect.provide(env.layer), Effect.flip);
      expect(error).toMatchObject({ reason: "configuration" });
      expect(tokenCalls(env.calls)).toHaveLength(0);
    }),
  );

  const renewThroughService = (options: {
    readonly signOutDuringExchange: boolean;
    readonly nowMs?: number;
  }) =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-account");
      const connectionId = "bearer:saved-connection";
      const saved: ConnectionCatalogEntry = {
        target: new BearerConnectionTarget({ environmentId, label: "My Server", connectionId }),
        profile: Option.some(savedProfile("account")),
        enabled: true,
      };
      const entries = yield* SubscriptionRef.make(new Map([[environmentId, saved]]));
      const registered: string[] = [];
      const registeredOpenedWith: Array<"account" | null> = [];
      const loggedOut: Array<string | null> = [];
      let markTokenRequested = () => {};
      const tokenRequested = new Promise<void>((resolve) => (markTokenRequested = resolve));
      let releaseExchange = () => {};
      const exchangeGate = new Promise<void>((resolve) => (releaseExchange = resolve));
      const registry = {
        entries,
        register: (registration: {
          readonly credential: { readonly token: string };
          readonly profile: { readonly openedWith?: "account" };
        }) =>
          Effect.sync(() => {
            registered.push(registration.credential.token);
            registeredOpenedWith.push(registration.profile.openedWith ?? null);
          }),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
      const credentials = ConnectionCredentialStore.make({
        get: () =>
          Effect.succeed(
            Option.some(new BearerConnectionCredential({ token: expired.savedToken })),
          ),
        put: () => Effect.void,
        remove: () => Effect.void,
      });
      const fetchFn = ((input, init = {}) => {
        const url = String(input);
        if (url.endsWith("/.well-known/t3/environment")) {
          return Promise.resolve(
            Response.json({
              environmentId: "environment-account",
              label: "Owner machine",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.0.0-test",
              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
              capabilities: { repositoryIdentity: true },
            }),
          );
        }
        if (url.endsWith("/oauth/token")) {
          markTokenRequested();
          return exchangeGate.then(() => issued("renewed-bearer"));
        }
        if (url.endsWith("/api/auth/logout")) {
          loggedOut.push(new Headers(init.headers).get("authorization"));
          return Promise.resolve(Response.json({ signedOut: true }));
        }
        return Promise.reject(new Error(`Unexpected request: ${url}`));
      }) satisfies typeof fetch;
      const onboarding = yield* ConnectionOnboarding.make.pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(ConnectionCredentialStore.ConnectionCredentialStore, credentials),
        Effect.provideService(
          AccessServiceTokenStore.AccessServiceTokenStore,
          AccessServiceTokenStore.make({
            get: () => Effect.succeed(Option.none()),
            put: () => Effect.void,
            remove: () => Effect.void,
          }),
        ),
        Effect.provideService(
          ClientCapabilities.SshEnvironmentGateway,
          {} as ClientCapabilities.SshEnvironmentGateway["Service"],
        ),
        Effect.provide(Layer.mergeAll(PRESENTATION, remoteHttpClientLayer(fetchFn))),
      );
      yield* TestClock.setTime(options.nowMs ?? expired.nowMs);
      const renewal = yield* Effect.forkChild(
        onboarding
          .renewAccount({
            environmentId,
            getAccountToken: tokens("account-token").getAccountToken,
          })
          .pipe(Effect.result),
      );
      if (options.nowMs !== undefined && options.nowMs < expiredAt) {
        const result = yield* Fiber.join(renewal);
        return { result, registered, registeredOpenedWith, loggedOut };
      }
      yield* Effect.promise(() => tokenRequested);
      if (options.signOutDuringExchange) {
        // Signing out of the account forgets the environment while the exchange is running.
        yield* SubscriptionRef.set(entries, new Map());
      }
      releaseExchange();
      const result = yield* Fiber.join(renewal);
      return { result, registered, registeredOpenedWith, loggedOut };
    });

  it.effect("saves the renewed session for the same environment", () =>
    Effect.gen(function* () {
      const { result, registered, loggedOut } = yield* renewThroughService({
        signOutDuringExchange: false,
      });
      expect(result._tag).toBe("Success");
      expect(registered).toEqual(["renewed-bearer"]);
      expect(loggedOut).toEqual([]);
    }),
  );

  it.effect(
    "ends the new session instead of bringing back an environment signed out meanwhile",
    () =>
      Effect.gen(function* () {
        const { result, registered, loggedOut } = yield* renewThroughService({
          signOutDuringExchange: true,
        });
        expect(result._tag).toBe("Failure");
        expect(registered).toEqual([]);
        expect(loggedOut).toEqual(["Bearer renewed-bearer"]);
      }),
  );

  it.effect("keeps a session ended on the machine ended, even after its original expiry", () =>
    Effect.gen(function* () {
      const { result, registered, registeredOpenedWith, loggedOut } = yield* renewThroughService({
        signOutDuringExchange: false,
        nowMs: expiredAt - 10 * 60_000,
      });
      expect(result._tag).toBe("Failure");
      // Saved again with the same token but without the account mark, so it is never renewed by
      // itself; no account token was exchanged.
      expect(registered).toEqual([expired.savedToken]);
      expect(registeredOpenedWith).toEqual([null]);
      expect(loggedOut).toEqual([]);
    }),
  );
});
