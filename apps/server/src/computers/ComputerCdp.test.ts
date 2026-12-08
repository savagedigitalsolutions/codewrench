// @effect-diagnostics nodeBuiltinImport:off globalTimers:off preferSchemaOverJson:off - a hand-made stream stands in for computerd's socket, and the browser's reply is written by hand.
import * as NodeEvents from "node:events";
import type * as NodeNet from "node:net";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeCdpClient } from "./ComputerCdp.ts";

/** A browser stream that answers each request after `delayMs`, or never when it is undefined. */
const fakeSocket = (delayMs: number | undefined) => {
  const socket = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
    resume: () => void;
    write: (chunk: string) => boolean;
  };
  socket.resume = () => {};
  socket.write = (chunk) => {
    const { id } = JSON.parse(chunk.replace(/\0$/u, "")) as { id: number };
    if (delayMs !== undefined) {
      setTimeout(
        () => socket.emit("data", Buffer.from(`${JSON.stringify({ id, result: "ok" })}\0`)),
        delayMs,
      );
    }
    return true;
  };
  return socket as unknown as NodeNet.Socket;
};

describe("makeCdpClient", () => {
  it.live("takes a reply that arrives within the call's own deadline", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cdp = yield* makeCdpClient(fakeSocket(80));
        expect(yield* cdp.send("Runtime.evaluate", {}, "s1", 500)).toBe("ok");
      }),
    ),
  );

  it.live("gives up at the call's own deadline when the browser never answers", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cdp = yield* makeCdpClient(fakeSocket(undefined));
        const outcome = yield* cdp
          .send("Runtime.evaluate", {}, "s1", 50)
          .pipe(Effect.match({ onFailure: (error) => error.message, onSuccess: () => "answered" }));
        expect(outcome).toBe("The browser did not answer Runtime.evaluate in time.");
      }),
    ),
  );
});
