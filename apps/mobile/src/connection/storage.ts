import {
  putRemoteDpopTokenInCatalog,
  registerConnectionInCatalog,
  removeConnectionFromCatalog,
  setConnectionEnabledInCatalog,
  removeCatalogValue,
  replaceCatalogValue,
  Persistence,
} from "@t3tools/client-runtime/platform";
import { TokenStore } from "@t3tools/client-runtime/authorization";
import {
  AccessServiceTokenRegistry,
  AccessServiceTokenStore,
  ConnectionTransientError,
  CredentialStore,
  ProfileStore,
  GitHubRoutingPermissions,
  makeGitHubRoutingPermissions,
  syncAccessServiceTokenRegistry,
} from "@t3tools/client-runtime/connection";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as CatalogStore from "./catalog-store";

function targetPersistenceError(
  operation:
    | "list-targets"
    | "list-disabled-targets"
    | "register-connection"
    | "remove-connection"
    | "set-connection-enabled",
  error: ConnectionTransientError,
) {
  return new Persistence.ConnectionPersistenceError({
    operation,
    message: error.message,
  });
}

export const connectionStorageLayer = Layer.effectContext(
  Effect.gen(function* () {
    const catalog = yield* CatalogStore.make();
    const accessServiceTokenRegistry = yield* Effect.serviceOption(AccessServiceTokenRegistry);
    const syncingCatalog = {
      read: catalog.read.pipe(
        Effect.tap((document) =>
          Effect.sync(() =>
            syncAccessServiceTokenRegistry(Option.getOrNull(accessServiceTokenRegistry), document),
          ),
        ),
      ),
      update: (transform: Parameters<typeof catalog.update>[0]) =>
        catalog.update((document) => {
          const next = transform(document);
          syncAccessServiceTokenRegistry(Option.getOrNull(accessServiceTokenRegistry), next);
          return next;
        }),
    };
    const githubRoutingPermissions = yield* makeGitHubRoutingPermissions({
      read: syncingCatalog.read.pipe(
        Effect.map((document) => document.githubRoutingPermissions ?? []),
      ),
      write: (githubRoutingPermissions) =>
        syncingCatalog.update((document) => ({ ...document, githubRoutingPermissions })),
    });

    const targetStore = Persistence.ConnectionTargetStore.of({
      list: syncingCatalog.read.pipe(
        Effect.map((document) => document.targets),
        Effect.mapError((error) => targetPersistenceError("list-targets", error)),
      ),
      listDisabled: syncingCatalog.read.pipe(
        Effect.map((document) => document.disabledEnvironmentIds),
        Effect.mapError((error) => targetPersistenceError("list-disabled-targets", error)),
      ),
    });
    const registrationStore = Persistence.ConnectionRegistrationStore.of({
      register: (registration) =>
        syncingCatalog
          .update((document) => registerConnectionInCatalog(document, registration))
          .pipe(Effect.mapError((error) => targetPersistenceError("register-connection", error))),
      remove: (target) =>
        syncingCatalog
          .update((document) => removeConnectionFromCatalog(document, target))
          .pipe(Effect.mapError((error) => targetPersistenceError("remove-connection", error))),
      setEnabled: (environmentId, enabled) =>
        syncingCatalog
          .update((document) => setConnectionEnabledInCatalog(document, environmentId, enabled))
          .pipe(
            Effect.mapError((error) => targetPersistenceError("set-connection-enabled", error)),
          ),
    });
    const profileStore = ProfileStore.make({
      get: (connectionId) =>
        syncingCatalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.profiles.find((candidate) => candidate.connectionId === connectionId),
            ),
          ),
        ),
      put: (profile) =>
        syncingCatalog.update((document) => ({
          ...document,
          profiles: replaceCatalogValue(document.profiles, (value) => value.connectionId, profile),
        })),
      remove: (connectionId) =>
        syncingCatalog.update((document) => ({
          ...document,
          profiles: removeCatalogValue(
            document.profiles,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });
    const credentialStore = CredentialStore.make({
      get: (connectionId) =>
        syncingCatalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.credentials.find((entry) => entry.connectionId === connectionId)?.credential,
            ),
          ),
        ),
      put: (connectionId, credential) =>
        syncingCatalog.update((document) => ({
          ...document,
          credentials: replaceCatalogValue(document.credentials, (value) => value.connectionId, {
            connectionId,
            credential,
          }),
        })),
      remove: (connectionId) =>
        syncingCatalog.update((document) => ({
          ...document,
          credentials: removeCatalogValue(
            document.credentials,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });
    const accessServiceTokenStore = AccessServiceTokenStore.makeFromCatalog(syncingCatalog);
    const remoteTokenStore = TokenStore.make({
      get: (environmentId) =>
        syncingCatalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.remoteDpopTokens.find((token) => token.environmentId === environmentId),
            ),
          ),
        ),
      put: (token) =>
        syncingCatalog.update((document) => putRemoteDpopTokenInCatalog(document, token)),
      remove: (environmentId) =>
        syncingCatalog.update((document) => ({
          ...document,
          remoteDpopTokens: removeCatalogValue(
            document.remoteDpopTokens,
            (value) => value.environmentId,
            environmentId,
          ),
        })),
    });
    return Context.make(Persistence.ConnectionTargetStore, targetStore).pipe(
      Context.add(GitHubRoutingPermissions, githubRoutingPermissions),
      Context.add(Persistence.ConnectionRegistrationStore, registrationStore),
      Context.add(ProfileStore.ConnectionProfileStore, profileStore),
      Context.add(CredentialStore.ConnectionCredentialStore, credentialStore),
      Context.add(AccessServiceTokenStore.AccessServiceTokenStore, accessServiceTokenStore),
      Context.add(TokenStore.RemoteDpopAccessTokenStore, remoteTokenStore),
    );
  }),
);
