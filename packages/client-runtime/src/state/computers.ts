/**
 * Agents' own computers: the list, start and stop, and the live view's WebSocket URL.
 *
 * The live view authenticates with a short-lived WebSocket ticket for every kind of session,
 * cookie sessions included. The server refuses a bare cookie on that socket: a WebSocket has no
 * CORS, so a page on another port of the same host could otherwise open it with the owner's
 * cookie. Mint a fresh ticket for each (re)connect; one lives five minutes.
 */
import { computerLiveViewPath, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/unstable/http";
import type { Atom } from "effect/unstable/reactivity";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import type { RemoteEnvironmentRequestError } from "../rpc/http.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";

export function createComputersEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    command: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:computers:command",
      tag: WS_METHODS.computersCommand,
    }),
    /** Owner-only on the server. The payload carries cookie values; it is never stored here. */
    importSignIns: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:computers:import-sign-ins",
      tag: WS_METHODS.computersImportSignIns,
    }),
  };
}

const TICKET_TIMEOUT_MS = 8_000;

export const resolveComputerLiveViewUrl = Effect.fn(
  "clientRuntime.state.resolveComputerLiveViewUrl",
)(function* (input: {
  readonly prepared: PreparedConnection;
  readonly agentId: string;
  /** Ask for control. The server grants it only to the owner's sessions. */
  readonly control: boolean;
}): Effect.fn.Return<string, RemoteEnvironmentRequestError, HttpClient.HttpClient> {
  const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
  const remoteAuthorization = yield* Effect.serviceOption(
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
  );
  const ticket = yield* executeAuthenticatedEnvironmentHttpRequest({
    prepared: input.prepared,
    signer,
    remoteAuthorization,
    group: "auth",
    method: "POST",
    url: (httpBaseUrl) => environmentEndpointUrl(httpBaseUrl, "/api/auth/websocket-ticket"),
    timeoutMs: TICKET_TIMEOUT_MS,
    request: ({ client, headers }) => client.webSocketTicket({ headers }),
  });
  const url = new URL(
    environmentEndpointUrl(input.prepared.httpBaseUrl, computerLiveViewPath(input.agentId)),
  );
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("wsTicket", ticket.ticket);
  if (input.control) url.searchParams.set("control", "1");
  return url.toString();
});
