import { accountSyncSubject } from "@t3tools/contracts";
import {
  type AccountSyncExportRequest,
  DEFAULT_SERVER_SETTINGS,
  AccountSyncIdentity,
  AccountSyncSnapshot,
  type AccountSyncResult,
  AuthRelayWriteScope,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ManagedSkillCatalog from "../skills/ManagedSkillCatalog.ts";
import { CLOUD_LINKED_USER_ID, RELAY_ISSUER_SECRET, RELAY_URL_SECRET } from "./config.ts";

type SyncError = EnvironmentHttpForbiddenError | EnvironmentHttpInternalServerError;
/** @effect-expect-leaking EnvironmentAuthenticatedPrincipal */
export class AccountSync extends Context.Service<
  AccountSync,
  {
    readonly exportSnapshot: (
      identity: AccountSyncExportRequest,
    ) => Effect.Effect<AccountSyncSnapshot, SyncError, EnvironmentAuthenticatedPrincipal>;
    readonly importSnapshot: (
      snapshot: AccountSyncSnapshot,
    ) => Effect.Effect<AccountSyncResult, SyncError, EnvironmentAuthenticatedPrincipal>;
  }
>()("t3/cloud/AccountSync") {}

const decodeSnapshot = Schema.decodeUnknownEffect(AccountSyncSnapshot);

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const settings = yield* ServerSettings.ServerSettingsService;
  const catalog = yield* ManagedSkillCatalog.ManagedSkillCatalog;
  const lock = yield* Semaphore.make(1);
  const denied = () =>
    new EnvironmentHttpForbiddenError({
      message: "Account sync requires the linked account owner.",
    });
  // Do not attach failures or payloads: schema and upstream errors can contain credentials.
  const internal = () =>
    new EnvironmentHttpInternalServerError({ message: "Account settings could not be restored." });
  const authorize = Effect.fn("AccountSync.authorize")(function* (identity: AccountSyncIdentity) {
    const principal = yield* EnvironmentAuthenticatedPrincipal;
    const user = yield* secrets.get(CLOUD_LINKED_USER_ID).pipe(Effect.mapError(internal));
    const issuer = yield* secrets.get(RELAY_ISSUER_SECRET).pipe(Effect.mapError(internal));
    const fallback = Option.isNone(issuer)
      ? yield* secrets.get(RELAY_URL_SECRET).pipe(Effect.mapError(internal))
      : issuer;
    const text = (value: Option.Option<Uint8Array>) =>
      Option.isSome(value) ? new TextDecoder().decode(value.value) : null;
    if (
      text(user) !== identity.cloudUserId ||
      text(fallback) !== identity.relayIssuer ||
      !(
        principal.scopes.has(AuthRelayWriteScope) ||
        principal.subject === accountSyncSubject(identity)
      )
    ) {
      return yield* denied();
    }
  });
  const exportSnapshot = (input: AccountSyncExportRequest) =>
    Effect.gen(function* () {
      const identity = { cloudUserId: input.cloudUserId, relayIssuer: input.relayIssuer };
      yield* authorize(identity);
      const key = yield* secrets.get("workbench-jev-openrouter").pipe(Effect.mapError(internal));
      const current = yield* settings.getSettings.pipe(Effect.mapError(internal));
      const skills = yield* catalog.exportPortable(input.cursor).pipe(Effect.mapError(internal));
      return {
        identity,
        openRouterKey: Option.isSome(key)
          ? Redacted.make(new TextDecoder().decode(key.value))
          : null,
        routing: {
          routingMode: current.routingMode,
          routingPreference: current.routingPreference,
          routingPacing: current.routingPacing,
        },
        ...skills,
      };
    });
  const importSnapshot = (input: AccountSyncSnapshot) =>
    lock.withPermit(
      Effect.gen(function* () {
        yield* authorize(input.identity);
        const snapshot = yield* decodeSnapshot(input).pipe(Effect.mapError(internal));
        const current = yield* secrets
          .get("workbench-jev-openrouter")
          .pipe(Effect.mapError(internal));
        const currentSettings = yield* settings.getSettings.pipe(Effect.mapError(internal));
        if (
          currentSettings.routingMode === DEFAULT_SERVER_SETTINGS.routingMode &&
          currentSettings.routingPreference === DEFAULT_SERVER_SETTINGS.routingPreference &&
          currentSettings.routingPacing === DEFAULT_SERVER_SETTINGS.routingPacing
        ) {
          yield* settings.updateSettings(snapshot.routing).pipe(Effect.mapError(internal));
        }
        const skillsAdded = yield* catalog
          .importPortable(snapshot.skills)
          .pipe(Effect.mapError(internal));
        let credentialRestored = false;
        if (Option.isNone(current) && snapshot.openRouterKey !== null) {
          const key = Redacted.value(snapshot.openRouterKey).trim();
          if (!key || /\s/.test(key)) return yield* internal();
          credentialRestored = yield* secrets
            .create("workbench-jev-openrouter", new TextEncoder().encode(key))
            .pipe(
              Effect.as(true),
              Effect.catchIf(ServerSecretStore.isSecretAlreadyExistsError, () =>
                Effect.succeed(false),
              ),
              Effect.mapError(internal),
            );
        }
        return { credentialRestored, skillsAdded, skippedSkills: snapshot.skippedSkills };
      }),
    );
  return AccountSync.of({ exportSnapshot, importSnapshot });
});
export const layer = Layer.effect(AccountSync, make);
