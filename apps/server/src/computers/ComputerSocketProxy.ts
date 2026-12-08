// @effect-diagnostics nodeBuiltinImport:off - computerd is reached over a unix socket, which only node:net and node:http address.
/**
 * Talks to computerd, the control service inside an agent's computer, over its unix socket.
 * computerd serves plain HTTP on that socket plus two upgrades that turn the connection into a
 * raw stream: `computerd-rfb` (the VNC desktop) and `computerd-cdp` (Chromium's DevTools pipe).
 * There is no TCP anywhere on this path.
 *
 * @module ComputerSocketProxy
 */
import { ComputerError } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

export const RFB_UPGRADE = "computerd-rfb";
export const CDP_UPGRADE = "computerd-cdp";
export type ComputerStreamKind = typeof RFB_UPGRADE | typeof CDP_UPGRADE;

const MAX_RESPONSE_BYTES = 120 * 1024 * 1024;
const MAX_UPGRADE_HEADER_BYTES = 8 * 1024;

const unreachable = (message: string) => new ComputerError({ reason: "unreachable", message });

export interface ComputerResponse {
  readonly status: number;
  readonly body: Buffer;
}

/** One HTTP request to computerd. Fails only when the socket cannot be reached or times out. */
export const request = (input: {
  readonly socketPath: string;
  readonly method: "GET" | "POST" | "PUT";
  readonly path: string;
  readonly body?: Buffer | string;
  readonly timeout: Duration.Input;
}): Effect.Effect<ComputerResponse, ComputerError> =>
  Effect.callback<ComputerResponse, ComputerError>((resume) => {
    const req = NodeHttp.request(
      {
        socketPath: input.socketPath,
        method: input.method,
        path: input.path,
        // A fresh connection per call: a pooled one would outlive a computer that stopped.
        agent: false,
        headers:
          input.body === undefined
            ? {}
            : {
                "content-type":
                  input.method === "PUT" ? "application/octet-stream" : "application/json",
                "content-length": Buffer.byteLength(input.body),
              },
        timeout: Duration.toMillis(input.timeout),
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            req.destroy();
            resume(Effect.fail(unreachable("The computer sent more than the server accepts.")));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () =>
          resume(Effect.succeed({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) })),
        );
        response.on("error", (error) => resume(Effect.fail(unreachable(error.message))));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resume(Effect.fail(unreachable("The computer did not answer in time.")));
    });
    req.on("error", (error) =>
      resume(Effect.fail(unreachable(`The computer is not answering (${error.message}).`))),
    );
    req.end(input.body);
    return Effect.sync(() => req.destroy());
  });

/** Reads up to the end of an HTTP response head, returning the head and any bytes after it. */
const readUpgradeResponse = (socket: NodeNet.Socket, protocol: string) =>
  Effect.callback<NodeNet.Socket, ComputerError>((resume) => {
    let buffered = Buffer.alloc(0);
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const fail = (message: string) => {
      cleanup();
      socket.destroy();
      resume(Effect.fail(unreachable(message)));
    };
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf("\r\n\r\n");
      if (end === -1) {
        if (buffered.length > MAX_UPGRADE_HEADER_BYTES) fail("computerd sent an oversized reply.");
        return;
      }
      const head = buffered.subarray(0, end).toString("latin1");
      const rest = buffered.subarray(end + 4);
      const status = /^HTTP\/1\.1 (\d{3})/u.exec(head)?.[1];
      if (status !== "101" || !head.toLowerCase().includes(`upgrade: ${protocol}`)) {
        fail(
          status === "503"
            ? "The computer's desktop is not running."
            : `computerd refused the ${protocol} stream (${status ?? "no status"}).`,
        );
        return;
      }
      cleanup();
      socket.pause();
      if (rest.length > 0) socket.unshift(rest);
      resume(Effect.succeed(socket));
    };
    const onError = (error: Error) => fail(`The computer is not answering (${error.message}).`);
    const onClose = () => fail("The computer closed the connection.");
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
    return Effect.sync(() => {
      cleanup();
      socket.destroy();
    });
  });

/**
 * Opens a raw stream to the desktop or the browser. The socket is destroyed when the scope
 * closes. It is returned paused, with nothing read past the upgrade, so the caller attaches its
 * reader before any data flows.
 */
export const openStream = (input: {
  readonly socketPath: string;
  readonly kind: ComputerStreamKind;
  readonly timeout: Duration.Input;
}): Effect.Effect<NodeNet.Socket, ComputerError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.suspend(() => {
      const socket = NodeNet.connect(input.socketPath);
      socket.write(
        `GET / HTTP/1.1\r\nHost: computer\r\nConnection: Upgrade\r\nUpgrade: ${input.kind}\r\n\r\n`,
      );
      return readUpgradeResponse(socket, input.kind);
    }).pipe(
      Effect.timeoutOrElse({
        duration: input.timeout,
        orElse: () => Effect.fail(unreachable("The computer did not open the stream in time.")),
      }),
    ),
    (socket) => Effect.sync(() => socket.destroy()),
  );
