import type {
  AccountSignInMode,
  DesktopSshEnvironmentTarget,
  EnvironmentId,
} from "@t3tools/contracts";
import { resolveRemoteHostTarget, resolveRemotePairingTarget } from "@t3tools/shared/remote";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/unstable/http/HttpClient";

import {
  bootstrapRemoteBearerSession,
  exchangeRemoteAccountAccessToken,
  fetchRemoteAccountSignInMode,
  logoutRemoteAccountSession,
} from "../authorization/remote.ts";
import { deriveWsBaseUrl, normalizeHttpBaseUrl } from "../environment/endpoint.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import {
  AccessServiceTokenCredential,
  AccessServiceTokenRegistry,
  accessOriginKey,
  accessServiceTokenPublicView,
  type AccessServiceToken,
  type AccessServiceTokenPublicView,
} from "./accessServiceToken.ts";
import * as AccessServiceTokenStore from "./accessServiceTokenStore.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  type ConnectionCatalogEntry,
  type ConnectionCredential,
  SshConnectionProfile,
  SshConnectionRegistration,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import { mapRemoteEnvironmentError } from "./errors.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  SshConnectionTarget,
  type ConnectionAttemptError,
} from "./model.ts";
import * as Persistence from "../platform/persistence.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";

export interface PairingConnectionInput {
  readonly pairingUrl?: string;
  readonly host?: string;
  readonly pairingCode?: string;
  readonly accessServiceToken?: AccessServiceToken | undefined;
}

export interface AccountConnectionInput {
  readonly host: string;
  /**
   * The signed-in account's access token, or null when signed out. `forceRefresh` asks for a new
   * one, used once when the environment refuses the first.
   */
  readonly getAccountToken: (options?: {
    readonly forceRefresh?: boolean;
  }) => Promise<string | null>;
  readonly accessServiceToken?: AccessServiceToken | undefined;
}

export interface AccessServiceTokenUpdateInput {
  readonly environmentId: EnvironmentId;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly clear?: boolean;
}

export interface AccountRenewalInput {
  readonly environmentId: EnvironmentId;
  /** The signed-in account's access token, as for `AccountConnectionInput`. */
  readonly getAccountToken: AccountConnectionInput["getAccountToken"];
}

export interface PairAgainInput {
  readonly environmentId: EnvironmentId;
  /** A new pairing code for the same machine, or a full pairing link. */
  readonly pairingCode: string;
}

export interface SshConnectionInput {
  readonly target: DesktopSshEnvironmentTarget;
  readonly label?: string;
}

export interface BearerConnectionUpdateInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
}

export class ConnectionOnboarding extends Context.Service<
  ConnectionOnboarding,
  {
    readonly registerPairing: (
      input: PairingConnectionInput,
    ) => Effect.Effect<
      EnvironmentId,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    /**
     * Whether the environment at `host` offers account sign-in. Advisory: any failure to find out
     * reads as `off`, so the pairing form is never held up by it.
     */
    readonly probeAccountSignIn: (input: {
      readonly host: string;
      readonly accessServiceToken?: AccessServiceToken | undefined;
    }) => Effect.Effect<AccountSignInMode>;
    readonly registerAccount: (
      input: AccountConnectionInput,
    ) => Effect.Effect<
      EnvironmentId,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    /**
     * Signing out of the account: ends the session of every saved connection the account opened,
     * best effort, then forgets it. Connections opened with a pairing code are not touched.
     * Returns how many were forgotten.
     */
    readonly signOutAccountConnections: () => Effect.Effect<number>;
    readonly registerSsh: (
      input: SshConnectionInput,
    ) => Effect.Effect<
      EnvironmentId,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    readonly updateBearer: (
      input: BearerConnectionUpdateInput,
    ) => Effect.Effect<void, ConnectionAttemptError | Persistence.ConnectionPersistenceError>;
    readonly getAccessServiceToken: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<AccessServiceTokenPublicView | null, ConnectionAttemptError>;
    readonly updateAccessServiceToken: (
      input: AccessServiceTokenUpdateInput,
    ) => Effect.Effect<void, ConnectionAttemptError | Persistence.ConnectionPersistenceError>;
    /**
     * Replaces a saved environment's credential with one from a new pairing code, for when the
     * machine no longer accepts the old one. Its address, name and Cloudflare Access token stay.
     */
    readonly pairAgain: (
      input: PairAgainInput,
    ) => Effect.Effect<void, ConnectionAttemptError | Persistence.ConnectionPersistenceError>;
    /**
     * Replaces the expired or refused credential of a saved environment the account opened with a
     * new one exchanged from the signed-in account, so it never needs a pairing code again.
     */
    readonly renewAccount: (
      input: AccountRenewalInput,
    ) => Effect.Effect<void, ConnectionAttemptError | Persistence.ConnectionPersistenceError>;
  }
>()("@t3tools/client-runtime/connection/onboarding/ConnectionOnboarding") {}

const resolvePairingTarget = Effect.fn("clientRuntime.connection.onboarding.resolvePairingTarget")(
  function* (input: PairingConnectionInput) {
    return yield* Effect.try({
      try: () => resolveRemotePairingTarget(input),
      catch: (cause) =>
        new ConnectionBlockedError({
          reason: "configuration",
          detail: cause instanceof Error ? cause.message : "The pairing details are invalid.",
        }),
    });
  },
);

const bindAccessServiceTokenForUrl = Effect.fn(
  "clientRuntime.connection.onboarding.bindAccessServiceTokenForUrl",
)(function* (httpBaseUrl: string, token: AccessServiceToken | undefined) {
  const registry = yield* Effect.serviceOption(AccessServiceTokenRegistry);
  const origin = accessOriginKey(httpBaseUrl);
  if (Option.isNone(registry) || origin === null) {
    return;
  }
  registry.value.bindSession(origin, token ?? null);
});

export const preparePairingRegistration = Effect.fn(
  "clientRuntime.connection.onboarding.preparePairingRegistration",
)(function* (input: PairingConnectionInput) {
  const target = yield* resolvePairingTarget(input);
  yield* bindAccessServiceTokenForUrl(target.httpBaseUrl, input.accessServiceToken);
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const descriptor = yield* fetchRemoteEnvironmentDescriptor({
    httpBaseUrl: target.httpBaseUrl,
  }).pipe(Effect.mapError(mapRemoteEnvironmentError));
  const compatibilityError = orchestrationProtocolCompatibilityError(descriptor);
  if (compatibilityError !== null) return yield* compatibilityError;
  // No scopes are requested, so the session carries exactly what the pairing
  // link delegates: a standard link pairs a standard client and an
  // administrator link (`t3 pair --admin`) pairs one that can manage access.
  const access = yield* bootstrapRemoteBearerSession({
    httpBaseUrl: target.httpBaseUrl,
    credential: target.credential,
    clientMetadata: presentation.metadata,
  }).pipe(Effect.mapError(mapRemoteEnvironmentError));
  return bearerRegistration({
    descriptor,
    target,
    token: access.access_token,
    ...(input.accessServiceToken === undefined
      ? {}
      : { accessServiceToken: input.accessServiceToken }),
  });
});

const bearerRegistration = (input: {
  readonly descriptor: { readonly environmentId: EnvironmentId; readonly label: string };
  readonly target: { readonly httpBaseUrl: string; readonly wsBaseUrl: string };
  readonly token: string;
  readonly openedWith?: "account";
  readonly accessServiceToken?: AccessServiceToken;
}) => {
  const { descriptor, target } = input;
  const connectionId = `bearer:${descriptor.environmentId}`;
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      connectionId,
    }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      httpBaseUrl: target.httpBaseUrl,
      wsBaseUrl: target.wsBaseUrl,
      ...(input.openedWith ? { openedWith: input.openedWith } : {}),
    }),
    credential: new BearerConnectionCredential({
      token: input.token,
    }),
    ...(input.accessServiceToken
      ? {
          accessServiceToken: new AccessServiceTokenCredential({
            clientId: input.accessServiceToken.clientId,
            clientSecret: input.accessServiceToken.clientSecret,
          }),
        }
      : {}),
  });
};

const resolveHostTarget = (input: { readonly host: string }) =>
  Effect.try({
    try: () => resolveRemoteHostTarget(input),
    catch: (cause) =>
      new ConnectionBlockedError({
        reason: "configuration",
        detail: cause instanceof Error ? cause.message : "The environment address is invalid.",
      }),
  });

const signedOutError = () =>
  new ConnectionBlockedError({
    reason: "authentication",
    detail: "Sign in to your account first.",
  });

const accountExpiredError = () =>
  new ConnectionBlockedError({
    reason: "authentication",
    detail: "Your account session has expired. Sign in again.",
  });

/**
 * Connects with the signed-in account instead of a pairing code. The session it ends up with is
 * the one a pairing code would have produced; only the credential differs. An access token the
 * environment refuses is replaced once with a refreshed one before giving up.
 */
export const prepareAccountRegistration = Effect.fn(
  "clientRuntime.connection.onboarding.prepareAccountRegistration",
)(function* (
  input: AccountConnectionInput & {
    /** Renewal only: the account token is sent only if the address still answers as this machine. */
    readonly expectedEnvironmentId?: EnvironmentId;
  },
) {
  const target = yield* resolveHostTarget(input);
  yield* bindAccessServiceTokenForUrl(target.httpBaseUrl, input.accessServiceToken);
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const descriptor = yield* fetchRemoteEnvironmentDescriptor({
    httpBaseUrl: target.httpBaseUrl,
  }).pipe(Effect.mapError(mapRemoteEnvironmentError));
  if (
    input.expectedEnvironmentId !== undefined &&
    descriptor.environmentId !== input.expectedEnvironmentId
  ) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: `The saved address now answers as a different environment (${descriptor.label}).`,
    });
  }
  const compatibilityError = orchestrationProtocolCompatibilityError(descriptor);
  if (compatibilityError !== null) return yield* compatibilityError;

  const readToken = (options?: { readonly forceRefresh?: boolean }) =>
    Effect.tryPromise({
      try: () => input.getAccountToken(options),
      catch: () => signedOutError(),
    }).pipe(
      Effect.flatMap((token) =>
        token === null ? Effect.fail(signedOutError()) : Effect.succeed(token),
      ),
    );
  const exchange = (accountAccessToken: string) =>
    exchangeRemoteAccountAccessToken({
      httpBaseUrl: target.httpBaseUrl,
      accountAccessToken,
      clientMetadata: presentation.metadata,
    });

  const first = yield* readToken();
  const access = yield* exchange(first).pipe(
    Effect.catchTag("EnvironmentAuthInvalidError", () =>
      readToken({ forceRefresh: true }).pipe(
        Effect.flatMap((refreshed) => exchange(refreshed)),
        Effect.catchTag("EnvironmentAuthInvalidError", () => Effect.fail(accountExpiredError())),
      ),
    ),
    Effect.mapError((error) =>
      error._tag === "ConnectionBlockedError" ? error : mapRemoteEnvironmentError(error),
    ),
  );
  return bearerRegistration({
    descriptor,
    target,
    token: access.access_token,
    openedWith: "account",
    ...(input.accessServiceToken === undefined
      ? {}
      : { accessServiceToken: input.accessServiceToken }),
  });
});

/** @public The service method wraps this so a failed probe reads as `off`. */
export const probeAccountSignInMode = Effect.fn(
  "clientRuntime.connection.onboarding.probeAccountSignInMode",
)(function* (input: {
  readonly host: string;
  readonly accessServiceToken?: AccessServiceToken | undefined;
}) {
  const target = yield* resolveHostTarget(input);
  yield* bindAccessServiceTokenForUrl(target.httpBaseUrl, input.accessServiceToken);
  return yield* fetchRemoteAccountSignInMode({ httpBaseUrl: target.httpBaseUrl });
});

const registerAccountConnection = Effect.fn(
  "clientRuntime.connection.onboarding.registerAccountConnection",
)(function* (input: AccountConnectionInput) {
  const registration = yield* prepareAccountRegistration(input);
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  yield* registry.register(registration);
  return registration.target.environmentId;
});

const registerPairingConnection = Effect.fn(
  "clientRuntime.connection.onboarding.registerPairingConnection",
)(function* (input: PairingConnectionInput) {
  const registration = yield* preparePairingRegistration(input);
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  yield* registry.register(registration);
  return registration.target.environmentId;
});

const isBearerCredential = Schema.is(BearerConnectionCredential);
const isBearerProfile = Schema.is(BearerConnectionProfile);

const updateBearerConnection = Effect.fn(
  "clientRuntime.connection.onboarding.updateBearerConnection",
)(function* (input: BearerConnectionUpdateInput) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const entry = (yield* SubscriptionRef.get(registry.entries)).get(input.environmentId);
  const credential =
    entry?.target._tag === "BearerConnectionTarget"
      ? yield* credentials.get(entry.target.connectionId)
      : Option.none();
  const registration = yield* prepareBearerConnectionUpdate({
    input,
    entry: Option.fromUndefinedOr(entry),
    credential,
  });
  yield* registry.register(registration);
});

const signOutAccountConnections = Effect.fn(
  "clientRuntime.connection.onboarding.signOutAccountConnections",
)(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const opened = [...(yield* SubscriptionRef.get(registry.entries)).values()].flatMap((entry) =>
    entry.target._tag === "BearerConnectionTarget" &&
    Option.isSome(entry.profile) &&
    isBearerProfile(entry.profile.value) &&
    entry.profile.value.openedWith === "account"
      ? [{ environmentId: entry.target.environmentId, profile: entry.profile.value }]
      : [],
  );
  let forgotten = 0;
  for (const { environmentId, profile } of opened) {
    // The server session is ended while the token is still saved; if the machine cannot be
    // reached the token is forgotten anyway, and the session expires or is revoked under
    // Connections on the machine.
    const credential = yield* credentials
      .get(profile.connectionId)
      .pipe(Effect.orElseSucceed(() => Option.none<ConnectionCredential>()));
    if (Option.isSome(credential) && isBearerCredential(credential.value)) {
      yield* logoutRemoteAccountSession({
        httpBaseUrl: profile.httpBaseUrl,
        bearerToken: credential.value.token,
      }).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Could not end the account session on the environment.", {
            environmentId,
            error: error._tag,
          }),
        ),
        Effect.ignore,
      );
    }
    const removed = yield* registry.remove(environmentId).pipe(
      Effect.as(true),
      Effect.catchTag("EnvironmentNotRegisteredError", () => Effect.succeed(false)),
      Effect.tapError((error) =>
        Effect.logWarning("Could not forget an account connection.", { environmentId, error }),
      ),
      Effect.orElseSucceed(() => false),
    );
    if (removed) forgotten += 1;
  }
  return forgotten;
});

export const prepareBearerConnectionUpdate = Effect.fn(
  "clientRuntime.connection.onboarding.prepareBearerConnectionUpdate",
)(function* (options: {
  readonly input: BearerConnectionUpdateInput;
  readonly entry: Option.Option<ConnectionCatalogEntry>;
  readonly credential: Option.Option<ConnectionCredential>;
}) {
  const entry = Option.getOrNull(options.entry);
  if (
    entry === undefined ||
    entry === null ||
    entry.target._tag !== "BearerConnectionTarget" ||
    Option.isNone(entry.profile) ||
    !isBearerProfile(entry.profile.value)
  ) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: "Only saved bearer environments can be edited.",
    });
  }

  const credential = options.credential;
  if (Option.isNone(credential) || !isBearerCredential(credential.value)) {
    return yield* new ConnectionBlockedError({
      reason: "authentication",
      detail: "The saved bearer credential is unavailable.",
    });
  }

  const label = options.input.label.trim();
  if (label === "") {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: "Environment label cannot be empty.",
    });
  }
  const httpBaseUrl = yield* Effect.try({
    try: () => normalizeHttpBaseUrl(options.input.httpBaseUrl),
    catch: (cause) =>
      new ConnectionBlockedError({
        reason: "configuration",
        detail: cause instanceof Error ? cause.message : "The environment URL is invalid.",
      }),
  });
  const connectionId = entry.target.connectionId;
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: options.input.environmentId,
      label,
      connectionId,
    }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId: options.input.environmentId,
      label,
      httpBaseUrl,
      wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
      ...(entry.profile.value.openedWith ? { openedWith: entry.profile.value.openedWith } : {}),
    }),
    credential: credential.value,
  });
});

export const prepareSshRegistration = Effect.fn(
  "clientRuntime.connection.onboarding.prepareSshRegistration",
)(function* (input: SshConnectionInput) {
  const gateway = yield* ClientCapabilities.SshEnvironmentGateway;
  const provisioned = yield* gateway.provision(input.target);
  const connectionId = `ssh:${provisioned.environmentId}`;
  const label = input.label?.trim() || provisioned.label || provisioned.bootstrap.target.alias;

  return new SshConnectionRegistration({
    target: new SshConnectionTarget({
      environmentId: provisioned.environmentId,
      label,
      connectionId,
    }),
    profile: new SshConnectionProfile({
      connectionId,
      environmentId: provisioned.environmentId,
      label,
      target: provisioned.bootstrap.target,
    }),
  });
});

const bearerEntryForEnvironment = Effect.fn(
  "clientRuntime.connection.onboarding.bearerEntryForEnvironment",
)(function* (environmentId: EnvironmentId) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const entry = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
  if (
    entry === undefined ||
    entry.target._tag !== "BearerConnectionTarget" ||
    Option.isNone(entry.profile) ||
    !isBearerProfile(entry.profile.value)
  ) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: "Only saved remote environments can hold a Cloudflare Access token.",
    });
  }
  return { entry, profile: entry.profile.value, connectionId: entry.target.connectionId };
});

const getAccessServiceTokenPublic = Effect.fn(
  "clientRuntime.connection.onboarding.getAccessServiceToken",
)(function* (environmentId: EnvironmentId) {
  const tokens = yield* AccessServiceTokenStore.AccessServiceTokenStore;
  const { connectionId } = yield* bearerEntryForEnvironment(environmentId);
  const stored = yield* tokens.get(connectionId);
  return Option.match(stored, {
    onNone: () => null,
    onSome: (credential) => accessServiceTokenPublicView(credential),
  });
});

const updateAccessServiceToken = Effect.fn(
  "clientRuntime.connection.onboarding.updateAccessServiceToken",
)(function* (input: AccessServiceTokenUpdateInput) {
  const tokens = yield* AccessServiceTokenStore.AccessServiceTokenStore;
  const registry = yield* Effect.serviceOption(AccessServiceTokenRegistry);
  const { profile, connectionId } = yield* bearerEntryForEnvironment(input.environmentId);
  const origin = accessOriginKey(profile.httpBaseUrl);
  if (input.clear === true) {
    yield* tokens.remove(connectionId);
    if (Option.isSome(registry) && origin !== null) {
      registry.value.bindSession(origin, null);
    }
    return;
  }
  const clientId = input.clientId?.trim() ?? "";
  const clientSecret = input.clientSecret?.trim() ?? "";
  const existing = yield* tokens.get(connectionId);
  const nextClientId = clientId || (Option.isSome(existing) ? existing.value.clientId : "");
  const nextSecret = clientSecret || (Option.isSome(existing) ? existing.value.clientSecret : "");
  if (nextClientId === "" || nextSecret === "") {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: "Cloudflare Access needs both the client ID and the client secret.",
    });
  }
  const credential = new AccessServiceTokenCredential({
    clientId: nextClientId,
    clientSecret: nextSecret,
  });
  yield* tokens.put(connectionId, credential);
  if (Option.isSome(registry) && origin !== null) {
    registry.value.bindSession(origin, credential);
  }
});

/** A pasted pairing link, or null when the text is a bare code. */
const pairingLinkOf = (text: string): string | null => {
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? text : null;
  } catch {
    return null;
  }
};

/**
 * The registration that re-pairs a saved bearer environment: a new code exchanged at the saved
 * address (through its Cloudflare Access token, which is kept), for that same machine only.
 */
export const preparePairAgainRegistration = Effect.fn(
  "clientRuntime.connection.onboarding.preparePairAgainRegistration",
)(function* (options: {
  readonly environmentId: EnvironmentId;
  readonly profile: BearerConnectionProfile;
  readonly pairingCode: string;
  readonly accessServiceToken: AccessServiceToken | undefined;
}) {
  const code = options.pairingCode.trim();
  if (code === "") {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: "Enter a pairing code.",
    });
  }
  const link = pairingLinkOf(code);
  const registration = yield* preparePairingRegistration({
    ...(link === null
      ? { host: options.profile.httpBaseUrl, pairingCode: code }
      : { pairingUrl: link }),
    ...(options.accessServiceToken === undefined
      ? {}
      : { accessServiceToken: options.accessServiceToken }),
  });
  if (registration.target.environmentId !== options.environmentId) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: `That pairing code is for a different environment (${registration.target.label}). Add it as a new environment instead.`,
    });
  }
  const { profile } = options;
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: options.environmentId,
      label: profile.label,
      connectionId: profile.connectionId,
    }),
    // A pairing code opened it now, so signing out of the account no longer forgets it.
    profile: new BearerConnectionProfile({
      connectionId: profile.connectionId,
      environmentId: options.environmentId,
      label: profile.label,
      httpBaseUrl: profile.httpBaseUrl,
      wsBaseUrl: profile.wsBaseUrl,
    }),
    credential: registration.credential,
    ...(registration.accessServiceToken === undefined
      ? {}
      : { accessServiceToken: registration.accessServiceToken }),
  });
});

const pairAgainConnection = Effect.fn("clientRuntime.connection.onboarding.pairAgainConnection")(
  function* (input: PairAgainInput) {
    const tokens = yield* AccessServiceTokenStore.AccessServiceTokenStore;
    const { profile, connectionId } = yield* bearerEntryForEnvironment(input.environmentId);
    const stored = yield* tokens.get(connectionId);
    const registration = yield* preparePairAgainRegistration({
      environmentId: input.environmentId,
      profile,
      pairingCode: input.pairingCode,
      accessServiceToken: Option.isSome(stored)
        ? { clientId: stored.value.clientId, clientSecret: stored.value.clientSecret }
        : undefined,
    });
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    yield* registry.register(registration);
  },
);

/**
 * When a saved session token stops working, read from its own claims. The client never trusts this
 * for access (the server checks the signature); it only decides whether the refusal can be the
 * session running out. Null when the token is not one this can read.
 */
export function savedSessionExpiresAt(token: string): number | null {
  const [payload] = token.split(".");
  if (!payload) return null;
  try {
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const claims: unknown = JSON.parse(json);
    if (typeof claims !== "object" || claims === null || !("exp" in claims)) return null;
    return typeof claims.exp === "number" && Number.isFinite(claims.exp) ? claims.exp : null;
  } catch {
    return null;
  }
}

/** How far the server's clock may run ahead of this device's before a refusal reads as ended. */
const RENEWAL_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * What a refused saved session means. `ended`: refused well before it would have run out (or it
 * cannot be read), so the machine ended it and it must never be renewed by itself. `soon`: refused
 * just before it runs out by this device's clock, which may be slow; try again shortly. `expired`:
 * it ran out, so the account may renew it.
 */
function savedSessionRenewal(
  savedToken: string | null,
  nowMs: number,
): "ended" | "soon" | "expired" {
  const expiresAt = savedToken === null ? null : savedSessionExpiresAt(savedToken);
  if (expiresAt === null || nowMs < expiresAt - RENEWAL_CLOCK_SKEW_MS) return "ended";
  return nowMs < expiresAt ? "soon" : "expired";
}

const notRenewableError = () =>
  new ConnectionBlockedError({
    reason: "authentication",
    detail:
      "The machine no longer accepts this device's saved sign-in and it has not run out, so it was ended there. Pair it again with a new code.",
  });

/**
 * The registration that renews a saved environment the account opened: a fresh account exchange at
 * the saved address (through its Cloudflare Access token, which is kept), for that same machine
 * only, and only once the saved session has run out. A session ended on the machine before then
 * stays ended, and a connection a pairing code opened is not renewed this way; both need Pair again.
 */
export const prepareAccountRenewalRegistration = Effect.fn(
  "clientRuntime.connection.onboarding.prepareAccountRenewalRegistration",
)(function* (options: {
  readonly environmentId: EnvironmentId;
  readonly profile: BearerConnectionProfile;
  readonly savedToken: string | null;
  readonly nowMs: number;
  readonly getAccountToken: AccountConnectionInput["getAccountToken"];
  readonly accessServiceToken: AccessServiceToken | undefined;
}) {
  const { profile } = options;
  if (profile.openedWith !== "account") {
    return yield* new ConnectionBlockedError({
      reason: "authentication",
      detail: "A pairing code opened this environment. Pair it again with a new code.",
    });
  }
  const renewal = savedSessionRenewal(options.savedToken, options.nowMs);
  if (renewal === "ended") return yield* notRenewableError();
  if (renewal === "soon") {
    return yield* new ConnectionTransientError({
      reason: "timeout",
      detail:
        "The saved session is about to run out by this device's clock. Renewal will try again.",
    });
  }
  const registration = yield* prepareAccountRegistration({
    host: profile.httpBaseUrl,
    expectedEnvironmentId: options.environmentId,
    getAccountToken: options.getAccountToken,
    ...(options.accessServiceToken === undefined
      ? {}
      : { accessServiceToken: options.accessServiceToken }),
  });
  if (registration.target.environmentId !== options.environmentId) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: `The saved address now answers as a different environment (${registration.target.label}).`,
    });
  }
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: options.environmentId,
      label: profile.label,
      connectionId: profile.connectionId,
    }),
    profile: new BearerConnectionProfile({
      connectionId: profile.connectionId,
      environmentId: options.environmentId,
      label: profile.label,
      httpBaseUrl: profile.httpBaseUrl,
      wsBaseUrl: profile.wsBaseUrl,
      openedWith: "account",
    }),
    credential: registration.credential,
    ...(registration.accessServiceToken === undefined
      ? {}
      : { accessServiceToken: registration.accessServiceToken }),
  });
});

const savedBearerToken = Effect.fn("clientRuntime.connection.onboarding.savedBearerToken")(
  function* (connectionId: string) {
    const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
    const credential = yield* credentials
      .get(connectionId)
      .pipe(Effect.orElseSucceed(() => Option.none<ConnectionCredential>()));
    return Option.isSome(credential) && isBearerCredential(credential.value)
      ? credential.value.token
      : null;
  },
);

const renewAccountConnection = Effect.fn(
  "clientRuntime.connection.onboarding.renewAccountConnection",
)(function* (input: AccountRenewalInput) {
  const tokens = yield* AccessServiceTokenStore.AccessServiceTokenStore;
  const { profile, connectionId } = yield* bearerEntryForEnvironment(input.environmentId);
  const savedToken = yield* savedBearerToken(connectionId);
  const nowMs = yield* Clock.currentTimeMillis;
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  if (
    profile.openedWith === "account" &&
    savedToken !== null &&
    savedSessionRenewal(savedToken, nowMs) === "ended"
  ) {
    // The machine ended this session. Clearing the account mark keeps it ended for good: without
    // it, the session would renew by itself once its original expiry passed. Pair again reopens it.
    yield* registry.register(
      new BearerConnectionRegistration({
        target: new BearerConnectionTarget({
          environmentId: input.environmentId,
          label: profile.label,
          connectionId,
        }),
        profile: new BearerConnectionProfile({
          connectionId,
          environmentId: input.environmentId,
          label: profile.label,
          httpBaseUrl: profile.httpBaseUrl,
          wsBaseUrl: profile.wsBaseUrl,
        }),
        credential: new BearerConnectionCredential({ token: savedToken }),
      }),
    );
    return yield* notRenewableError();
  }
  const stored = yield* tokens.get(connectionId);
  const registration = yield* prepareAccountRenewalRegistration({
    environmentId: input.environmentId,
    profile,
    savedToken,
    nowMs,
    getAccountToken: input.getAccountToken,
    accessServiceToken: Option.isSome(stored)
      ? { clientId: stored.value.clientId, clientSecret: stored.value.clientSecret }
      : undefined,
  });
  // While the exchange ran, the account may have signed out (forgetting this environment) or the
  // user may have paired again. Saving the new session then would bring back a forgotten
  // environment or overwrite the new pairing, so it is ended on the machine instead.
  const current = yield* bearerEntryForEnvironment(input.environmentId).pipe(Effect.option);
  const unchanged =
    Option.isSome(current) &&
    current.value.connectionId === connectionId &&
    current.value.profile.openedWith === "account" &&
    (yield* savedBearerToken(connectionId)) === savedToken;
  if (!unchanged) {
    yield* logoutRemoteAccountSession({
      httpBaseUrl: profile.httpBaseUrl,
      bearerToken: registration.credential.token,
    }).pipe(Effect.ignore);
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: "This environment changed while its session was being renewed.",
    });
  }
  yield* registry.register(registration);
});

const registerSshConnection = Effect.fn(
  "clientRuntime.connection.onboarding.registerSshConnection",
)(function* (input: SshConnectionInput) {
  const registration = yield* prepareSshRegistration(input);
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  yield* registry.register(registration);
  return registration.target.environmentId;
});

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const httpClient = yield* HttpClient.HttpClient;
  const ssh = yield* ClientCapabilities.SshEnvironmentGateway;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const accessServiceTokens = yield* AccessServiceTokenStore.AccessServiceTokenStore;

  return ConnectionOnboarding.of({
    registerPairing: (input) =>
      registerPairingConnection(input).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(ClientCapabilities.ClientPresentation, presentation),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      ),
    probeAccountSignIn: (input) =>
      probeAccountSignInMode(input).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.orElseSucceed((): AccountSignInMode => "off"),
      ),
    registerAccount: (input) =>
      registerAccountConnection(input).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(ClientCapabilities.ClientPresentation, presentation),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      ),
    signOutAccountConnections: () =>
      signOutAccountConnections().pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(ConnectionCredentialStore.ConnectionCredentialStore, credentials),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      ),
    registerSsh: (input) =>
      registerSshConnection(input).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(ClientCapabilities.SshEnvironmentGateway, ssh),
      ),
    updateBearer: (input) =>
      updateBearerConnection(input).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(ConnectionCredentialStore.ConnectionCredentialStore, credentials),
      ),
    getAccessServiceToken: (environmentId) =>
      getAccessServiceTokenPublic(environmentId).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(AccessServiceTokenStore.AccessServiceTokenStore, accessServiceTokens),
      ),
    updateAccessServiceToken: (input) =>
      updateAccessServiceToken(input).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(AccessServiceTokenStore.AccessServiceTokenStore, accessServiceTokens),
      ),
    pairAgain: (input) =>
      pairAgainConnection(input).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(AccessServiceTokenStore.AccessServiceTokenStore, accessServiceTokens),
        Effect.provideService(ClientCapabilities.ClientPresentation, presentation),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      ),
    renewAccount: (input) =>
      renewAccountConnection(input).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
        Effect.provideService(ConnectionCredentialStore.ConnectionCredentialStore, credentials),
        Effect.provideService(AccessServiceTokenStore.AccessServiceTokenStore, accessServiceTokens),
        Effect.provideService(ClientCapabilities.ClientPresentation, presentation),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      ),
  });
});

export const layer = Layer.effect(ConnectionOnboarding, make);
