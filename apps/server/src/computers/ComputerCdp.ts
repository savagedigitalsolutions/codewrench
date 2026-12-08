// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalTimersInEffect:off - a DevTools client on the raw node:net stream computerd hands over; request deadlines are plain timers.
/**
 * A minimal Chrome DevTools Protocol client for an agent's Chromium, over computerd's
 * `computerd-cdp` stream (NUL-framed JSON, the same framing as --remote-debugging-pipe).
 * Used by the server itself, for `vault_fill` and to drive the browser as a preview host;
 * the model never talks to it directly.
 *
 * @module ComputerCdp
 */
import { ComputerError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as NodeNet from "node:net";

const REQUEST_TIMEOUT_MS = 30_000;

const CdpReply = Schema.Struct({
  id: Schema.optional(Schema.Number),
  method: Schema.optional(Schema.String),
  sessionId: Schema.optional(Schema.String),
  params: Schema.optional(Schema.Unknown),
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Struct({ message: Schema.String })),
});
type CdpReply = typeof CdpReply.Type;
const decodeReply = Schema.decodeUnknownOption(Schema.fromJsonString(CdpReply));
const encodeRequest = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export interface CdpEvent {
  readonly method: string;
  readonly sessionId: string | undefined;
  readonly params: unknown;
}

export interface CdpClient {
  /**
   * One DevTools call; `sessionId` addresses an attached page. A call that waits in the page on
   * purpose passes a `timeoutMs` longer than the usual 30 seconds.
   */
  readonly send: (
    method: string,
    params?: Readonly<Record<string, unknown>>,
    sessionId?: string,
    timeoutMs?: number,
  ) => Effect.Effect<unknown, ComputerError>;
  readonly onEvent: (listener: (event: CdpEvent) => void) => () => void;
}

const unreachable = (message: string) => new ComputerError({ reason: "unreachable", message });

/** Wraps an open `computerd-cdp` stream. Pending calls fail when the stream closes. */
export const makeCdpClient = (
  socket: NodeNet.Socket,
): Effect.Effect<CdpClient, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      let nextId = 1;
      const pending = new Map<number, (reply: CdpReply | Error) => void>();
      const listeners = new Set<(event: CdpEvent) => void>();
      let buffered = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk]);
        let end = buffered.indexOf(0);
        while (end !== -1) {
          const decoded = decodeReply(buffered.subarray(0, end).toString("utf8"));
          buffered = buffered.subarray(end + 1);
          end = buffered.indexOf(0);
          if (decoded._tag === "None") continue;
          const reply = decoded.value;
          if (reply.id !== undefined) {
            pending.get(reply.id)?.(reply);
            pending.delete(reply.id);
          } else if (reply.method !== undefined) {
            for (const listener of listeners) {
              listener({ method: reply.method, sessionId: reply.sessionId, params: reply.params });
            }
          }
        }
      };
      const onClose = () => {
        for (const [, settle] of pending) settle(new Error("The browser connection closed."));
        pending.clear();
      };
      socket.on("data", onData);
      socket.on("close", onClose);
      socket.resume();

      const client: CdpClient = {
        send: (method, params = {}, sessionId, timeoutMs = REQUEST_TIMEOUT_MS) =>
          Effect.callback<unknown, ComputerError>((resume) => {
            const id = nextId++;
            const timer = setTimeout(() => {
              pending.delete(id);
              resume(Effect.fail(unreachable(`The browser did not answer ${method} in time.`)));
            }, timeoutMs);
            pending.set(id, (reply) => {
              clearTimeout(timer);
              if (reply instanceof Error) resume(Effect.fail(unreachable(reply.message)));
              else if (reply.error !== undefined) {
                resume(Effect.fail(unreachable(`${method} failed: ${reply.error.message}`)));
              } else resume(Effect.succeed(reply.result));
            });
            socket.write(
              `${encodeRequest(sessionId === undefined ? { id, method, params } : { id, method, params, sessionId })}\0`,
            );
            return Effect.sync(() => {
              clearTimeout(timer);
              pending.delete(id);
            });
          }),
        onEvent: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
      return {
        client,
        detach: () => {
          socket.off("data", onData);
          socket.off("close", onClose);
          onClose();
        },
      };
    }),
    ({ detach }) => Effect.sync(detach),
  ).pipe(Effect.map(({ client }) => client));
