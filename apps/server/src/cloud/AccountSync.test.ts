import * as NodeUtil from "node:util";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import {
  accountSyncSubject,
  AuthSessionId,
  EnvironmentAuthenticatedPrincipal,
  type AccountSyncSnapshot,
} from "@t3tools/contracts";
import * as AccountSync from "./AccountSync.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as Settings from "../serverSettings.ts";
import * as Catalog from "../skills/ManagedSkillCatalog.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { CLOUD_LINKED_USER_ID, RELAY_ISSUER_SECRET } from "./config.ts";
const identity = { cloudUserId: "owner", relayIssuer: "https://relay.example" };
const principal = (subject = accountSyncSubject(identity)) =>
  EnvironmentAuthenticatedPrincipal.of({
    sessionId: AuthSessionId.make("test-session"),
    subject,
    method: "dpop-access-token",
    scopes: new Set(["relay:read"]),
  });
const snapshot: AccountSyncSnapshot = {
  identity,
  openRouterKey: Redacted.make("test-secret"),
  routing: { routingMode: "manual", routingPreference: "quality", routingPacing: false },
  skills: [],
  skippedSkills: 0,
  nextCursor: null,
};
function setup() {
  const values = new Map<string, Uint8Array>([
    [CLOUD_LINKED_USER_ID, new TextEncoder().encode(identity.cloudUserId)],
    [RELAY_ISSUER_SECRET, new TextEncoder().encode(identity.relayIssuer)],
  ]);
  const secrets = Layer.succeed(Secrets.ServerSecretStore, {
    get: (key) => Effect.sync(() => Option.fromNullishOr(values.get(key))),
    set: (key, value) =>
      Effect.sync(() => {
        values.set(key, value);
      }),
    create: (key, value) =>
      Effect.sync(() => {
        if (values.has(key)) throw new Error("unexpected overwrite");
        values.set(key, value);
      }),
    remove: (key) =>
      Effect.sync(() => {
        values.delete(key);
      }),
    getOrCreateRandom: () => Effect.die("unexpected random secret"),
  });
  return {
    values,
    layer: AccountSync.layer.pipe(
      Layer.provideMerge(Settings.layerTest()),
      Layer.provide(Catalog.layer.pipe(Layer.provide(SqlitePersistenceMemory))),
      Layer.provide(secrets),
      Layer.provide(NodeServices.layer),
      Layer.provide(Layer.succeed(HostProcessPlatform, "linux")),
    ),
  };
}
it.effect(
  "restores credentials and routing without exporting unrelated secrets, and preserves local credentials",
  () => {
    const fixture = setup();
    fixture.values.set("other-provider-key", new TextEncoder().encode("never-export"));
    return Effect.gen(function* () {
      const service = yield* AccountSync.AccountSync;
      expect((yield* service.importSnapshot(snapshot)).credentialRestored).toBe(true);
      const exported = yield* service.exportSnapshot(identity);
      expect(Redacted.value(exported.openRouterKey!)).toBe("test-secret");
      expect(NodeUtil.inspect(exported)).not.toContain("test-secret");
      expect(NodeUtil.inspect(exported)).not.toContain("never-export");
      expect(exported.routing).toEqual(snapshot.routing);
      expect(
        (yield* service.importSnapshot({
          ...snapshot,
          openRouterKey: Redacted.make("replacement"),
        })).credentialRestored,
      ).toBe(false);
      expect(new TextDecoder().decode(fixture.values.get("workbench-jev-openrouter"))).toBe(
        "test-secret",
      );
    }).pipe(
      Effect.provide(fixture.layer),
      Effect.provideService(EnvironmentAuthenticatedPrincipal, principal()),
    );
  },
);
it.effect("restores default routing preferences even without an OpenRouter key", () =>
  Effect.gen(function* () {
    const service = yield* AccountSync.AccountSync;
    yield* service.importSnapshot({ ...snapshot, openRouterKey: null });
    expect((yield* service.exportSnapshot(identity)).routing).toEqual(snapshot.routing);
  }).pipe(
    Effect.provide(setup().layer),
    Effect.provideService(EnvironmentAuthenticatedPrincipal, principal()),
  ),
);
it.effect(
  "rejects ordinary paired clients, old unbound sessions, and other accounts or issuers before writing",
  () => {
    const fixture = setup();
    return Effect.gen(function* () {
      const service = yield* AccountSync.AccountSync;
      for (const subject of [
        "paired-client",
        "cloud-connect",
        accountSyncSubject({ ...identity, cloudUserId: "other" }),
      ]) {
        expect(
          (yield* Effect.flip(
            service
              .exportSnapshot(identity)
              .pipe(Effect.provideService(EnvironmentAuthenticatedPrincipal, principal(subject))),
          ))._tag,
        ).toBe("EnvironmentHttpForbiddenError");
        expect(
          (yield* Effect.flip(
            service
              .importSnapshot(snapshot)
              .pipe(Effect.provideService(EnvironmentAuthenticatedPrincipal, principal(subject))),
          ))._tag,
        ).toBe("EnvironmentHttpForbiddenError");
      }
      for (const changed of [
        { ...identity, cloudUserId: "other" },
        { ...identity, relayIssuer: "https://elsewhere.example" },
      ]) {
        expect(
          (yield* Effect.flip(service.importSnapshot({ ...snapshot, identity: changed })))._tag,
        ).toBe("EnvironmentHttpForbiddenError");
      }
      expect(fixture.values.has("workbench-jev-openrouter")).toBe(false);
    }).pipe(
      Effect.provide(fixture.layer),
      Effect.provideService(EnvironmentAuthenticatedPrincipal, principal()),
    );
  },
);
