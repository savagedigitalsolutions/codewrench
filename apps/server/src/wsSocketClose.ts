import * as Effect from "effect/Effect";
import type { HttpServerRequest } from "effect/unstable/http";
import * as Socket from "effect/unstable/socket/Socket";

/** The close frame a client's websocket ended with, as the server read it. */
export interface SocketCloseRecord {
  code?: number;
  reason?: string;
}

/**
 * Returns the request with an `upgrade` whose socket keeps its close code and reason in
 * `close`. Effect's RPC protocol reads the close frame and discards it, so without this the
 * server's disconnect line cannot say how a socket ended. `close` stays empty when the
 * server ended the connection itself or the transport failed without a close frame.
 */
export const recordSocketClose = (request: HttpServerRequest.HttpServerRequest) => {
  const close: SocketCloseRecord = {};
  const upgrade = Effect.map(request.upgrade, (socket) =>
    Socket.make({
      reader: Effect.map(socket.reader, (reader) => ({
        pull: Effect.tapError(reader.pull, (error) =>
          Effect.sync(() => {
            if (error.reason._tag !== "SocketCloseError") return;
            close.code = error.reason.code;
            if (error.reason.closeReason) close.reason = error.reason.closeReason;
          }),
        ),
        upgrade: (options?: Socket.TlsUpgradeOptions) => reader.upgrade(options),
      })),
      writer: socket.writer,
    }),
  );
  // Everything but `upgrade` reads through to the original request, getters included.
  const recorded = new Proxy(request, {
    get: (target, property) =>
      property === "upgrade" ? upgrade : Reflect.get(target, property, target),
  });
  return { request: recorded, close };
};
