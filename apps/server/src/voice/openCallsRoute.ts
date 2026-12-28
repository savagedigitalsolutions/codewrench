/**
 * `GET /api/voice/open-calls`: how many voice calls are going on, as a bare number, so a script on
 * this machine can wait for a call to end before it restarts the server. It needs no sign-in, and
 * so answers only a direct request from a program on this machine; everyone else gets a 404, web
 * pages open on this machine included. It says nothing about whose call it is or what was said.
 */
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";

import { readRemoteAddressFromSource } from "../auth/utils.ts";
import * as VoiceCallQuality from "./voiceCallQuality.ts";

export const OPEN_CALLS_ROUTE = "/api/voice/open-calls";

/** A tunnel or proxy on this machine also connects from here, and says whom it speaks for. */
const PROXY_HEADERS = ["forwarded", "x-forwarded-for", "x-real-ip", "cf-connecting-ip", "via"];
/**
 * Every browser sends one of these to this machine by its own name, and this server lets any page
 * read an answer. A page that gives this machine another name is caught by `Host` instead.
 */
const BROWSER_HEADERS = ["origin", "sec-fetch-site"];
const THIS_MACHINE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

export const isFromThisMachine = ({
  headers,
  source,
}: Pick<HttpServerRequest.HttpServerRequest, "headers" | "source">) => {
  if ([...PROXY_HEADERS, ...BROWSER_HEADERS].some((name) => headers[name] !== undefined)) {
    return false;
  }
  if (!THIS_MACHINE.test(headers.host ?? "")) return false;
  if (!("socket" in source)) return false;
  const address = readRemoteAddressFromSource(source);
  // A unix socket has no address, and only this machine can reach one.
  return address === undefined || address === "::1" || address.startsWith("127.");
};

export const openCallsRouteLayer = HttpRouter.use(
  Effect.fn(function* (router) {
    const quality = yield* VoiceCallQuality.VoiceCallQuality;
    yield* router.add("GET", OPEN_CALLS_ROUTE, (request) =>
      isFromThisMachine(request)
        ? quality.openCalls.pipe(
            Effect.map((openCalls) =>
              HttpServerResponse.text(String(openCalls), {
                headers: { "cache-control": "no-store" },
              }),
            ),
          )
        : Effect.succeed(HttpServerResponse.empty({ status: 404 })),
    );
  }),
);
