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
 *   that viewer's socket closes, or after 5 to 10 minutes without a click or a key.
 * - `?view=<id>` names the window this socket belongs to. A window whose connection dropped
 *   reconnects with the same id and `&back=1`, and gets control back only if the service says so.
 *   If not, the socket closes with COMPUTER_CONTROL_NOT_RETURNED_CLOSE_CODE: a browser cannot read
 *   the status of a refused upgrade.
 */
import {
  AuthOrchestrationOperateScope,
  type ComputerError,
  COMPUTER_CONTROL_NOT_RETURNED_CLOSE_CODE,
  COMPUTER_LIVE_VIEW_ROUTE,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import * as Socket from "effect/unstable/socket/Socket";
import * as NodeSocket from "@effect/platform-node/NodeSocket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { isOwnerSession } from "../auth/RpcAuthorization.ts";
import { ComputerService, computerViewerId } from "./ComputerService.ts";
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

/** Checked this often, so control nobody uses goes back to the agents after 5 to 10 minutes. */
const UNUSED_CONTROL_CHECK = Duration.minutes(5);

/**
 * Holds control while the scope is open, and answers whether the viewer has it for each click or
 * key. A phone that lost its network leaves its socket open for a long time, so unused control is
 * released. Someone who was only reading takes it back with their next click or key. Someone whose
 * control went to another viewer has to ask for it again. A viewer who is only coming `back` for
 * control they had gets null when it is no longer theirs.
 */
export const holdControl = Effect.fn("ComputerLiveViewRoute.holdControl")(function* (
  computers: Pick<
    ComputerService["Service"],
    "takeControl" | "returnControl" | "releaseControl" | "hasControl" | "resumeControl"
  >,
  agentId: string,
  viewerId: string,
  back = false,
) {
  let used = false;
  let lapsed = false;
  const granted = yield* Effect.acquireRelease(
    back
      ? computers.returnControl(agentId, viewerId)
      : Effect.as(computers.takeControl(agentId, viewerId), true),
    () => computers.releaseControl(agentId, viewerId),
  );
  if (!granted) return null;
  const releaseUnused = Effect.suspend(() => {
    const idle = !used && !lapsed && computers.hasControl(agentId, viewerId);
    used = false;
    if (!idle) return Effect.void;
    lapsed = true;
    return computers.releaseControl(agentId, viewerId);
  });
  yield* Effect.sleep(UNUSED_CONTROL_CHECK).pipe(
    Effect.andThen(releaseUnused),
    Effect.forever,
    Effect.forkScoped,
  );
  return () => {
    used = true;
    if (!lapsed) return computers.hasControl(agentId, viewerId);
    lapsed = false;
    return computers.resumeControl(agentId, viewerId);
  };
});

const VIEW_ID = /^[\w-]{8,64}$/u;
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
  const requestedView = url.value.searchParams.get("view") ?? "";
  const view = VIEW_ID.test(requestedView) ? requestedView : "";
  const back = url.value.searchParams.get("back") === "1";
  const viewerId = computerViewerId(session.value.sessionId, view, ++viewerSequence);

  return yield* Effect.scoped(
    Effect.gen(function* () {
      // Open the desktop first, so a stopped computer is a plain HTTP error the client can show.
      const upstream = yield* computers.openStream(agentId, RFB_UPGRADE);
      const client = yield* request.upgrade;
      const hasControl = !wantsControl
        ? () => false
        : back && view === ""
          ? // Nobody can tell which window this is, so nothing is known to be its own.
            null
          : yield* holdControl(computers, agentId, viewerId, back);
      const writeToClient = yield* client.writer;
      if (hasControl === null) {
        // The socket opens with its first reader, and nothing can be sent before that.
        yield* client.reader.pipe(
          Effect.andThen(
            writeToClient.write(
              new Socket.CloseEvent(COMPUTER_CONTROL_NOT_RETURNED_CLOSE_CODE, "control ended"),
            ),
          ),
          // A viewer that has gone already needs no answer.
          Effect.ignore,
        );
        return HttpServerResponse.empty();
      }
      const desktop = yield* NodeSocket.fromDuplex(Effect.succeed(upstream));
      const filter = createRfbInputFilter({ hasControl });
      yield* Effect.logInfo("computer live view opened", {
        agentId,
        control: wantsControl,
        subject: session.value.subject,
      });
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
