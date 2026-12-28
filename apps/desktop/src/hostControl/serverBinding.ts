// @effect-diagnostics nodeBuiltinImport:off -- Electron main process, fingerprints of saved connections.
import * as NodeCrypto from "node:crypto";

import { gitHubRoutingConnectionKey } from "@t3tools/client-runtime/connection";
import { fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import { ConnectionCatalogDocument } from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopConnectionCatalogStore from "../app/DesktopConnectionCatalogStore.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";

/** The app's own server answers on this computer, so it does so at once or not at all. */
const OWN_SERVER_TIMEOUT_MS = 1_000;

/**
 * Which server an id stands for, by what this app saved itself when the owner connected it. Any
 * server can report any id; it cannot also have the saved address or the saved pairing. Both are
 * fingerprints, so neither can be read back out of a trust record.
 */
export interface ServerBinding {
  readonly environmentId: string;
  /** Whether the app reaches it directly or through T3 Connect. Trust is given for each. */
  readonly kind: "direct" | "relay";
  readonly address: string;
  /** Null for a connection without a pairing of its own. */
  readonly token: string | null;
  /** Its name, only for the owner to read: never compared, and never part of a trust record. */
  readonly label?: string;
}

const fingerprint = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("base64url");

const decodeCatalog = Schema.decodeUnknownEffect(Schema.fromJsonString(ConnectionCatalogDocument));

const savedBindings = (
  catalog: ConnectionCatalogDocument,
  environmentId: string,
): ReadonlyArray<ServerBinding> =>
  catalog.targets.flatMap((target) => {
    if (target.environmentId !== environmentId) return [];
    const connectionId = "connectionId" in target ? target.connectionId : null;
    const profile = catalog.profiles.find((candidate) => candidate.connectionId === connectionId);
    const address = gitHubRoutingConnectionKey({
      target,
      profile: Option.fromNullishOr(profile),
      enabled: true,
    });
    if (address === null) return [];
    const credential = catalog.credentials.find(
      (candidate) => candidate.connectionId === connectionId,
    )?.credential;
    return [
      {
        environmentId,
        kind: target._tag === "RelayConnectionTarget" ? "relay" : "direct",
        address: fingerprint(address),
        token:
          credential?._tag === "BearerConnectionCredential" && credential.token !== ""
            ? fingerprint(credential.token)
            : null,
        label: target.label,
      },
    ];
  });

/** What each of the app's own servers answered, for as long as that same process runs. */
const ownServerIds = new WeakMap<
  DesktopBackendPool.DesktopBackendInstance,
  { readonly process: string; readonly environmentId: string; readonly label: string }
>();

/** The servers this app started itself. Their port changes, so each is asked for its id once. */
const ownBindings = Effect.fn("desktop.hostControl.ownServerBindings")(function* (
  environmentId: string,
) {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const found = yield* Effect.forEach(
    yield* pool.list,
    (instance) =>
      Effect.gen(function* () {
        const config = yield* instance.currentConfig;
        if (Option.isNone(config)) return [];
        const { bootstrap, httpBaseUrl } = config.value;
        const process = fingerprint(`${httpBaseUrl.href} ${bootstrap.desktopBootstrapToken}`);
        let known = ownServerIds.get(instance);
        if (known?.process !== process) {
          const descriptor = yield* fetchRemoteEnvironmentDescriptor({
            httpBaseUrl: httpBaseUrl.href,
            timeoutMs: OWN_SERVER_TIMEOUT_MS,
          }).pipe(Effect.option);
          if (Option.isNone(descriptor)) return [];
          const { environmentId: id, label } = descriptor.value;
          known = { process, environmentId: id, label };
          ownServerIds.set(instance, known);
        }
        return known.environmentId === environmentId
          ? [
              {
                environmentId,
                kind: "direct" as const,
                address: fingerprint(`own server ${instance.id}`),
                token: null,
                label: known.label,
              },
            ]
          : [];
      }),
    { concurrency: "unbounded" },
  );
  return found.flat();
});

/**
 * The one server this app knows under `environmentId`. Null when it knows none, or more than one:
 * then nothing says which of them is asking.
 */
export const findServerBinding = Effect.fn("desktop.hostControl.findServerBinding")(function* (
  environmentId: string,
): Effect.fn.Return<
  ServerBinding | null,
  never,
  | DesktopConnectionCatalogStore.DesktopConnectionCatalogStore
  | DesktopBackendPool.DesktopBackendPool
  | Effect.Services<ReturnType<typeof fetchRemoteEnvironmentDescriptor>>
> {
  const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
  const saved = yield* store.get.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed([]),
        onSome: (text) =>
          decodeCatalog(text).pipe(Effect.map((catalog) => savedBindings(catalog, environmentId))),
      }),
    ),
    Effect.option,
  );
  if (Option.isNone(saved)) return null;
  const known = [...saved.value, ...(yield* ownBindings(environmentId))];
  return known.length === 1 ? known[0]! : null;
});
