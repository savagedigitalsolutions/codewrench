// @effect-diagnostics nodeBuiltinImport:off - a script's request comes over a real socket.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Headers, HttpRouter } from "effect/unstable/http";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { layerTest as configLayer } from "../config.ts";
import * as DirectorHealthPush from "../director/DirectorHealthPush.ts";
import * as DirectorStore from "../director/DirectorStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { isFromThisMachine, OPEN_CALLS_ROUTE, openCallsRouteLayer } from "./openCallsRoute.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";
import * as VoiceCallQuality from "./voiceCallQuality.ts";

const routeWith = (openCalls: number) =>
  openCallsRouteLayer.pipe(
    Layer.provide(
      Layer.mock(VoiceCallQuality.VoiceCallQuality)({
        hearing: () => (request) => request,
        answering: () => (work) => work,
        openCalls: Effect.succeed(openCalls),
      }),
    ),
  );

/** Serves the routes on a unix socket, and returns a way to ask as a script would. */
const serve = (routes: Layer.Layer<never, never, HttpRouter.HttpRouter>) =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cw-open-calls-"))),
      (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
    );
    const socketPath = NodePath.join(dir, "server.sock");
    yield* HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.provide(NodeHttpServer.layer(() => NodeHttp.createServer(), { path: socketPath })),
      Layer.build,
    );
    return (headers: Record<string, string> = {}) =>
      Effect.promise(
        () =>
          new Promise<{ readonly status: number | undefined; readonly body: string }>(
            (resolve, reject) => {
              NodeHttp.get({ socketPath, path: OPEN_CALLS_ROUTE, headers }, (response) => {
                let body = "";
                response.on("data", (chunk) => (body += String(chunk)));
                response.on("end", () => resolve({ status: response.statusCode, body }));
              }).on("error", reject);
            },
          ),
      );
  });
const ask = (headers?: Record<string, string>) =>
  serve(routeWith(2)).pipe(
    Effect.flatMap((get) => get(headers)),
    Effect.scoped,
  );

describe("open calls for a script on this machine", () => {
  it.live("answers with the bare number", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* ask(), { status: 200, body: "2" });
    }),
  );

  it.live("tells nobody who came through a tunnel or proxy", () =>
    Effect.gen(function* () {
      for (const header of ["cf-connecting-ip", "x-forwarded-for", "forwarded"]) {
        assert.deepStrictEqual(yield* ask({ [header]: "203.0.113.7" }), { status: 404, body: "" });
      }
    }),
  );

  it.live("tells no web page open on this machine, whatever name it gives the machine", () =>
    Effect.gen(function* () {
      for (const headers of [
        { origin: "https://page.example" },
        { "sec-fetch-site": "cross-site" },
        { "sec-fetch-site": "same-origin" },
        { host: "page.example:3773" },
        { host: "localhost.page.example" },
        { host: "127.0.0.1.page.example:3773" },
      ]) {
        const label = Object.entries(headers).join();
        assert.deepStrictEqual(yield* ask(headers), { status: 404, body: "" }, label);
      }
      for (const host of ["127.0.0.1", "127.0.0.1:3773", "localhost:4000", "[::1]:3773"])
        assert.deepStrictEqual(yield* ask({ host }), { status: 200, body: "2" }, host);
    }),
  );

  it.live("counts the calls the Director itself has open", () =>
    Effect.gen(function* () {
      let tools: VoiceDirectorTools.VoiceDirectorTools["Service"] | undefined;
      // Each side asks for the layer by itself, as in the server.
      const director = Layer.effectDiscard(
        Effect.gen(function* () {
          tools = yield* VoiceDirectorTools.VoiceDirectorTools;
        }),
      ).pipe(Layer.provide(VoiceDirectorTools.layer.pipe(Layer.provide(VoiceCallQuality.layer))));
      const get = yield* serve(
        Layer.merge(openCallsRouteLayer.pipe(Layer.provide(VoiceCallQuality.layer)), director).pipe(
          Layer.provide(Layer.mock(DirectorHealthPush.DirectorHealthPush)({})),
          Layer.provide(DirectorStore.layer),
          Layer.provide(AgentWorkspace.layer),
          Layer.provide(
            ServerSettingsService.layerTest({ director2: { voiceDirectorCall: true } }),
          ),
          Layer.provide(SqlitePersistenceMemory),
          Layer.provide(configLayer(process.cwd(), { prefix: "open-calls-" })),
          Layer.provide(NodeServices.layer),
          Layer.orDie,
        ),
      );
      const seen = [(yield* get()).body];
      for (const [callId, action] of [
        ["call-0001", "start"],
        // Opened again by its first words after a restart.
        ["call-0002", "utterance"],
        ["call-0001", "end"],
        ["call-0002", "end"],
      ] as const) {
        yield* tools!.turn({
          callId,
          action,
          ...(action === "utterance" ? { text: "status" } : {}),
        });
        seen.push((yield* get()).body);
      }
      assert.deepStrictEqual(seen, ["0", "1", "2", "1", "0"]);
    }).pipe(Effect.scoped),
  );

  it("knows this machine by the address the request came from", () => {
    const from = (remoteAddress: string | undefined) =>
      isFromThisMachine({
        headers: Headers.fromInput({ host: "127.0.0.1:3773" }),
        source: { socket: { remoteAddress } },
      });
    for (const here of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) assert.isTrue(from(here), here);
    for (const away of ["192.168.1.20", "::ffff:10.0.0.4", "203.0.113.7", "fe80::1"]) {
      assert.isFalse(from(away), away);
    }
  });

  it("tells nobody when it cannot see where the request came from", async () => {
    const { handler, dispose } = HttpRouter.toWebHandler(routeWith(2), { disableLogger: true });
    const response = await handler(
      new Request(`http://127.0.0.1${OPEN_CALLS_ROUTE}`, { headers: { host: "127.0.0.1" } }),
    );
    assert.strictEqual(response.status, 404);
    await dispose();
  });
});
