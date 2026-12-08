// @effect-diagnostics nodeBuiltinImport:off - the socket under test comes from a real Node HTTP upgrade.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest } from "effect/unstable/http";
import { RpcGroup, RpcSerialization, RpcServer } from "effect/unstable/rpc";

import { recordSocketClose, type SocketCloseRecord } from "./wsSocketClose.ts";

// Serves an RPC socket the way the server's /ws route does, through the recording request.
const recordingRoute = (closed: Deferred.Deferred<SocketCloseRecord>) =>
  HttpRouter.add(
    "GET",
    "/ws",
    Effect.gen(function* () {
      const recorded = recordSocketClose(yield* HttpServerRequest.HttpServerRequest);
      // The server interrupts this fiber once the connection closes, so report from a finalizer.
      yield* Effect.addFinalizer(() => Deferred.succeed(closed, recorded.close));
      const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
      yield* RpcServer.make(RpcGroup.make()).pipe(
        Effect.provideService(RpcServer.Protocol, protocol),
        Effect.forkScoped,
      );
      return yield* httpEffect.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, recorded.request),
      );
    }).pipe(Effect.scoped, Effect.provide(RpcSerialization.layerJson)),
  );

/** Upgrades over a unix socket, then sends one masked close frame with `code` and `reason`. */
const upgradeAndClose = (socketPath: string, code: number, reason: string) =>
  new Promise<NodeNet.Socket>((resolve, reject) => {
    const socket = NodeNet.connect(socketPath, () =>
      socket.write(
        "GET /ws HTTP/1.1\r\nHost: t3.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
          "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
      ),
    );
    let head = "";
    socket.on("error", reject);
    socket.on("data", function onData(chunk: Buffer) {
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      socket.off("data", onData);
      if (!head.startsWith("HTTP/1.1 101")) return reject(new Error(head));
      const payload = Buffer.concat([Buffer.from([code >> 8, code & 0xff]), Buffer.from(reason)]);
      const mask = Buffer.from([1, 2, 3, 4]);
      const masked = payload.map((byte, index) => byte ^ (mask[index % 4] as number));
      socket.write(Buffer.concat([Buffer.from([0x88, 0x80 | payload.length]), mask, masked]));
      resolve(socket);
    });
  });

const closeFromClient = (code: number, reason: string) =>
  Effect.gen(function* () {
    const closed = yield* Deferred.make<SocketCloseRecord>();
    const directory = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cw-ws-close-"))),
      (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
    );
    const serverPath = NodePath.join(directory, "server.sock");
    yield* HttpRouter.serve(recordingRoute(closed), {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provide(NodeHttpServer.layer(() => NodeHttp.createServer(), { path: serverPath })),
      Layer.build,
    );
    const socket = yield* Effect.promise(() => upgradeAndClose(serverPath, code, reason));
    const close = yield* Deferred.await(closed);
    socket.destroy();
    return close;
  }).pipe(Effect.scoped);

it.live("keeps the code and reason a client closed its socket with", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* closeFromClient(4001, "phone went to background"), {
      code: 4001,
      reason: "phone went to background",
    });
  }),
);

it.live("keeps a normal close without a reason", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* closeFromClient(1000, ""), { code: 1000 });
  }),
);
