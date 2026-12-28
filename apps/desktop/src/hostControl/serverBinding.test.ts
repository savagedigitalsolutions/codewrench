import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";

import * as DesktopConnectionCatalogStore from "../app/DesktopConnectionCatalogStore.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import { findServerBinding } from "./serverBinding.ts";

const server = (environmentId: string, address: string, token: string) => ({
  target: {
    _tag: "BearerConnectionTarget",
    environmentId,
    label: "Home",
    connectionId: `bearer:${environmentId}`,
  },
  profile: {
    _tag: "BearerConnectionProfile",
    environmentId,
    label: "Home",
    connectionId: `bearer:${environmentId}`,
    httpBaseUrl: `https://${address}/`,
    wsBaseUrl: `wss://${address}/`,
  },
  credential: {
    connectionId: `bearer:${environmentId}`,
    credential: { _tag: "BearerConnectionCredential", token },
  },
});

const toText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const catalog = (...servers: ReadonlyArray<ReturnType<typeof server>>) =>
  toText({
    schemaVersion: 1,
    targets: servers.map((entry) => entry.target),
    profiles: servers.map((entry) => entry.profile),
    credentials: servers.map((entry) => entry.credential),
    remoteDpopTokens: [],
  });

/** The same server, saved from T3 Connect. */
const relayed = (environmentId: string) =>
  toText({
    schemaVersion: 1,
    targets: [{ _tag: "RelayConnectionTarget", environmentId, label: "Home" }],
    profiles: [],
    credentials: [],
    remoteDpopTokens: [],
  });

/** The app's own server; each start has its own bootstrap token. */
const ownServer = (starts: { bootstrapToken: string } = { bootstrapToken: "start-1" }) =>
  ({
    id: DesktopBackendPool.PRIMARY_INSTANCE_ID,
    currentConfig: Effect.sync(() =>
      Option.some({
        httpBaseUrl: new URL("http://127.0.0.1:3773"),
        bootstrap: { desktopBootstrapToken: starts.bootstrapToken },
      }),
    ),
  }) as unknown as DesktopBackendPool.DesktopBackendInstance;

/**
 * Looks up `environmentId` with `saved` connections and an own server that says it is `local`, or
 * does not answer when that is null.
 */
const find = (
  environmentId: string,
  saved: string | null,
  local: string | null = null,
  own = ownServer(),
) =>
  findServerBinding(environmentId).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(DesktopConnectionCatalogStore.DesktopConnectionCatalogStore, {
          get: Effect.succeed(Option.fromNullishOr(saved)),
        }),
        DesktopBackendPool.layerTest([own]),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                local === null
                  ? new Response("down", { status: 503 })
                  : Response.json({
                      environmentId: local,
                      label: "This Mac",
                      platform: { os: "darwin", arch: "arm64" },
                      serverVersion: "1.0.0",
                      capabilities: { repositoryIdentity: true },
                    }),
              ),
            ),
          ),
        ),
      ),
    ),
  );

describe("server binding", () => {
  it.effect("tells two servers with the same id apart by address and pairing", () =>
    Effect.gen(function* () {
      const home = yield* find("home", catalog(server("home", "home.example", "token-1")));
      const other = yield* find("home", catalog(server("home", "other.example", "token-2")));
      assert.isNotNull(home);
      assert.isNotNull(other);
      assert.notStrictEqual(home!.address, other!.address);
      assert.notStrictEqual(home!.token, other!.token);
      // Only fingerprints leave the saved connections.
      assert.notMatch(toText(home), /home\.example|token-1/u);
    }),
  );

  it.effect("keeps the pairing when only the address changes, and the other way round", () =>
    Effect.gen(function* () {
      const home = yield* find("home", catalog(server("home", "home.example", "token-1")));
      const tunnel = yield* find("home", catalog(server("home", "tunnel.example", "token-1")));
      const renewed = yield* find("home", catalog(server("home", "home.example", "token-2")));
      assert.strictEqual(tunnel!.token, home!.token);
      assert.strictEqual(renewed!.address, home!.address);
    }),
  );

  it.effect("recognizes the app's own server only by asking that server", () =>
    Effect.gen(function* () {
      const own = yield* find("this-mac", catalog(), "this-mac");
      assert.strictEqual(own?.environmentId, "this-mac");
      assert.isNull(yield* find("this-mac", null, null));
      assert.isNull(yield* find("elsewhere", catalog(), "this-mac"));
    }),
  );

  it.effect("remembers its own server while that runs, and asks again after a restart", () =>
    Effect.gen(function* () {
      const starts = { bootstrapToken: "start-1" };
      const own = ownServer(starts);
      const first = yield* find("this-mac", catalog(), "this-mac", own);
      assert.isNotNull(first);
      // Too busy to answer: it is still the same running server.
      assert.deepStrictEqual(yield* find("this-mac", catalog(), null, own), first);
      starts.bootstrapToken = "start-2";
      assert.isNull(yield* find("this-mac", catalog(), null, own));
    }),
  );

  it.effect("tells a direct connection from T3 Connect", () =>
    Effect.gen(function* () {
      const direct = yield* find("home", catalog(server("home", "home.example", "token-1")));
      const relay = yield* find("home", relayed("home"));
      assert.strictEqual(direct?.kind, "direct");
      assert.strictEqual(relay?.kind, "relay");
      assert.isNull(relay!.token);
      assert.notStrictEqual(relay!.address, direct!.address);
      assert.strictEqual((yield* find("this-mac", catalog(), "this-mac"))?.kind, "direct");
    }),
  );

  it.effect("vouches for nothing when a saved connection claims the own server's id", () =>
    Effect.gen(function* () {
      const saved = catalog(server("this-mac", "other.example", "token-2"));
      assert.isNull(yield* find("this-mac", saved, "this-mac"));
    }),
  );

  it.effect("vouches for nothing when the saved connections cannot be read", () =>
    Effect.gen(function* () {
      assert.isNull(yield* find("home", "not a catalog"));
    }),
  );
});
