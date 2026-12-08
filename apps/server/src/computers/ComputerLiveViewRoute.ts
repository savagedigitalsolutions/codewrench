/**
 * `/api/computers/:agentId/rfb`: the live view of an agent's computer, as a WebSocket of raw RFB
 * frames for noVNC.
 *
 * - Authentication is a `wsTicket` only, never a bare session cookie. A WebSocket has no CORS,
 *   so a page on another port of the same host could otherwise open this socket with the owner's
 *   cookie. A ticket can only be minted by an authenticated, CORS-checked request.
 * - Watching needs the operate scope. Taking control (`?control=1`) needs an owner session
 *   (`isOwnerSession`: the administrative scope, or the owner's own linked account through the
 *   relay), because whoever controls the screen acts in the agent's signed-in sessions. Requiring
 *   the administrative scope alone left the owner's relay devices (Windows, phone) watch-only.
 * - Input from a viewer without control never reaches the desktop (rfbInputFilter). While a
 *   viewer holds control, agent actions are refused with `human_in_control`. Control ends when
 *   that viewer's socket closes.
 */
import {
  AuthOrchestrationOperateScope,
  type ComputerError,
  COMPUTER_LIVE_VIEW_ROUTE,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import type * as Socket from "effect/unstable/socket/Socket";
import * as NodeSocket from "@effect/platform-node/NodeSocket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { isOwnerSession } from "../auth/RpcAuthorization.ts";
import { ComputerService } from "./ComputerService.ts";
import { RFB_UPGRADE } from "./ComputerSocketProxy.ts";
import { createRfbInputFilter } from "./rfbInputFilter.ts";

const text = (status: number, message: string) => HttpServerResponse.text(message, { status });

const statusForError = (error: ComputerError) => {
  switch (error.reason) {
    case "disabled":
    case "not_running":
      return 409;
    case "invalid_request":
      return 400;
    default:
      return 503;
  }
};

const decodePathSegment = (segment: string): string | undefined => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
};

let viewerSequence = 0;

const handler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = HttpServerRequest.toURL(request);
  if (Option.isNone(url) || request.headers.upgrade?.toLowerCase() !== "websocket") {
    return text(400, "Expected a WebSocket upgrade.");
  }
  if ((url.value.searchParams.get("wsTicket") ?? "").trim().length === 0) {
    return text(401, "The live view needs a WebSocket ticket.");
  }
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* serverAuth.authenticateWebSocketUpgrade(request).pipe(Effect.option);
  if (Option.isNone(session)) return text(401, "Sign in again to watch this computer.");
  const wantsControl = url.value.searchParams.get("control") === "1";
  if (!session.value.scopes.includes(AuthOrchestrationOperateScope)) {
    return text(403, "This device cannot watch agent computers.");
  }
  if (wantsControl && !isOwnerSession(session.value)) {
    return text(403, "Only the owner can take control of an agent's computer.");
  }

  const params = yield* HttpRouter.params;
  const agentId = decodePathSegment(params.agentId ?? "");
  if (agentId === undefined) return text(400, "That is not an agent id.");
  const computers = yield* ComputerService;
  const viewerId = `${session.value.sessionId}:${++viewerSequence}`;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      // Open the desktop first, so a stopped computer is a plain HTTP error the client can show.
      const upstream = yield* computers.openStream(agentId, RFB_UPGRADE);
      const client = yield* request.upgrade;
      if (wantsControl) {
        yield* Effect.acquireRelease(computers.takeControl(agentId, viewerId), () =>
          computers.releaseControl(agentId, viewerId),
        );
      }
      const desktop = yield* NodeSocket.fromDuplex(Effect.succeed(upstream));
      const filter = createRfbInputFilter({
        hasControl: () => wantsControl && computers.hasControl(agentId, viewerId),
      });
      yield* Effect.logInfo("computer live view opened", {
        agentId,
        control: wantsControl,
        subject: session.value.subject,
      });
      const writeToClient = yield* client.writer;
      const writeToDesktop = yield* desktop.writer;
      yield* Effect.raceFirst(
        pump(desktop, (chunk) => writeToClient.write(chunk)),
        pump(client, (chunk) => {
          if (typeof chunk === "string") return Effect.void;
          const result = filter(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
          if (result._tag === "close") {
            return Effect.logWarning("computer live view closed", { reason: result.reason }).pipe(
              Effect.andThen(Effect.interrupt),
            );
          }
          return result.bytes.length > 0 ? writeToDesktop.write(result.bytes) : Effect.void;
        }),
      ).pipe(Effect.ignoreCause);
      return HttpServerResponse.empty();
    }),
  ).pipe(
    Effect.catchTag("ComputerError", (error) =>
      Effect.succeed(text(statusForError(error), error.message)),
    ),
  );
});

const pump = (
  source: Socket.Socket,
  write: (chunk: Uint8Array | string) => Effect.Effect<void, Socket.SocketError>,
) =>
  Effect.gen(function* () {
    const { pull } = yield* source.reader;
    while (true) {
      for (const chunk of yield* pull) yield* write(chunk);
    }
  });

export const computerLiveViewRouteLayer = HttpRouter.add("GET", COMPUTER_LIVE_VIEW_ROUTE, handler);
