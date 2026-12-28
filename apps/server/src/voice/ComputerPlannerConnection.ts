// @effect-diagnostics globalTimers:off -- Belongs to the raw node:http2 session: its timers are cleared when it answers or closes.
import * as NodeHttp2 from "node:http2";

import * as Effect from "effect/Effect";

/**
 * One HTTP/2 connection that both of a step's requests share. HTTP/2 because cancelling a request
 * then leaves the connection up for the next step, and because a ping keeps it warm without being
 * a request. Nothing here logs, and no error text gets out: only what kind of failure it was.
 */

const CONNECT_WITHIN_MS = 5_000;
const PING_EVERY_MS = 25_000;
const PING_ANSWER_WITHIN_MS = 5_000;
/** As long as a request may take, so nothing on a replaced connection still has a use for it. */
const REPLACED_ENDS_WITHIN_MS = 15_000;

export type PostResult =
  | { readonly kind: "answered"; readonly status: number; readonly body: string }
  /** `disconnected` had a connection and lost it. `unreachable` never had one. */
  | { readonly kind: "too_large" | "disconnected" | "unreachable" };

export interface PlannerConnection {
  /** Connects now, so that the first step does not have to wait for it. */
  readonly warm: () => void;
  readonly post: (input: {
    readonly path: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
    readonly maxReplyBytes: number;
  }) => Effect.Effect<PostResult>;
  /** Opens a new connection for what comes next. Requests on the old one may still finish. */
  readonly replace: () => void;
  /** Ends every connection and everything on it. A later `post` opens a new one. */
  readonly close: () => void;
}

export const makePlannerConnection = (
  connect: () => NodeHttp2.ClientHttp2Session,
  pingEveryMs = PING_EVERY_MS,
): PlannerConnection => {
  let session: NodeHttp2.ClientHttp2Session | null = null;
  let pings: NodeJS.Timeout | null = null;
  const connected = new WeakSet<NodeHttp2.ClientHttp2Session>();
  const open = new Set<NodeHttp2.ClientHttp2Session>();

  const live = (): NodeHttp2.ClientHttp2Session => {
    if (session !== null && !session.closed && !session.destroyed) return session;
    const opened = connect();
    // The requests on it find out by themselves. Without a listener this would end the server.
    opened.on("error", () => undefined);
    const unconnected = setTimeout(() => opened.destroy(), CONNECT_WITHIN_MS).unref();
    opened.once("connect", () => connected.add(opened));
    for (const settled of ["connect", "close"]) {
      opened.once(settled, () => clearTimeout(unconnected));
    }
    opened.once("close", () => open.delete(opened));
    open.add(opened);
    session = opened;
    pings ??= setInterval(ping, pingEveryMs).unref();
    return opened;
  };

  /** Finds out that a connection is dead before a step does, and replaces it. */
  const ping = () => {
    const current = live();
    if (!connected.has(current)) return;
    const unanswered = setTimeout(() => current.destroy(), PING_ANSWER_WITHIN_MS).unref();
    current.ping(() => clearTimeout(unanswered));
  };

  return {
    warm: () => void live(),
    post: ({ path, headers, body, maxReplyBytes }) =>
      Effect.callback<PostResult>((resume) => {
        const current = live();
        let stream: NodeHttp2.ClientHttp2Stream;
        try {
          stream = current.request({ ":method": "POST", ":path": path, ...headers });
        } catch {
          resume(Effect.succeed({ kind: "disconnected" }));
          return;
        }
        const chunks: Array<Buffer> = [];
        let status = 0;
        let bytes = 0;
        let ended = false;
        stream.on("response", (received) => {
          status = received[":status"] ?? 0;
        });
        stream.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes <= maxReplyBytes) {
            chunks.push(chunk);
            return;
          }
          resume(Effect.succeed({ kind: "too_large" }));
          stream.close(NodeHttp2.constants.NGHTTP2_CANCEL);
        });
        stream.on("end", () => {
          ended = true;
        });
        stream.on("error", () => undefined);
        // Comes last however the request went, so it is the one place that decides.
        stream.once("close", () => {
          const whole = ended && !stream.aborted && stream.rstCode === 0 && status !== 0;
          resume(
            Effect.succeed(
              whole
                ? { kind: "answered", status, body: Buffer.concat(chunks).toString("utf8") }
                : { kind: connected.has(current) ? "disconnected" : "unreachable" },
            ),
          );
        });
        stream.end(body);
        return Effect.sync(() => stream.close(NodeHttp2.constants.NGHTTP2_CANCEL));
      }),
    replace: () => {
      const old = session;
      session = null;
      if (old !== null) {
        const unended = setTimeout(() => old.destroy(), REPLACED_ENDS_WITHIN_MS).unref();
        old.once("close", () => clearTimeout(unended));
        old.close();
      }
      live();
    },
    close: () => {
      if (pings !== null) clearInterval(pings);
      pings = null;
      for (const each of open) each.destroy();
      session = null;
    },
  };
};
