/**
 * Agents' own computers: the list, start and stop, and the live view's WebSocket URL.
 *
 * The live view authenticates with a short-lived WebSocket ticket for every kind of session,
 * cookie sessions included. The server refuses a bare cookie on that socket: a WebSocket has no
 * CORS, so a page on another port of the same host could otherwise open it with the owner's
 * cookie. Mint a fresh ticket for each (re)connect; one lives five minutes.
 */
import {
  ComputerClipboardContent,
  ComputerClipboardWriteInput,
  ComputerClipboardWriteResult,
  computerClipboardPath,
  computerLiveViewPath,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { HttpClient } from "effect/unstable/http";
import type { Atom } from "effect/unstable/reactivity";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  RemoteEnvironmentAuthFetchError,
  type RemoteEnvironmentRequestError,
} from "../rpc/http.ts";
import {
  executeAuthenticatedEnvironmentFetch,
  executeAuthenticatedEnvironmentHttpRequest,
} from "./environmentHttpAuth.ts";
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

const CLIPBOARD_TIMEOUT_MS = 10_000;
const decodeClipboardContent = Schema.decodeUnknownOption(
  Schema.fromJsonString(ComputerClipboardContent),
);
const decodeClipboardWriteResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(ComputerClipboardWriteResult),
);
const encodeClipboardWriteInput = Schema.encodeSync(
  Schema.fromJsonString(ComputerClipboardWriteInput),
);

export const readComputerClipboard = Effect.fn("clientRuntime.state.readComputerClipboard")(
  function* (input: {
    readonly prepared: PreparedConnection;
    readonly agentId: string;
    readonly knownHash?: string;
  }): Effect.fn.Return<
    ComputerClipboardContent | null,
    RemoteEnvironmentRequestError,
    HttpClient.HttpClient
  > {
    const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
    const remoteAuthorization = yield* Effect.serviceOption(
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
    );
    const response = yield* executeAuthenticatedEnvironmentFetch({
      prepared: input.prepared,
      signer,
      remoteAuthorization,
      method: "GET",
      url: (httpBaseUrl) => {
        const base = environmentEndpointUrl(httpBaseUrl, computerClipboardPath(input.agentId));
        if (!input.knownHash) return base;
        return `${base}?knownHash=${encodeURIComponent(input.knownHash)}`;
      },
      timeoutMs: CLIPBOARD_TIMEOUT_MS,
    });
    if (response.status === 304) {
      return null;
    }
    if (response.status !== 200) {
      return yield* new RemoteEnvironmentAuthFetchError({
        message: `Clipboard read failed with HTTP ${response.status}.`,
        cause: response.status,
      });
    }
    const decoded = decodeClipboardContent(response.text);
    if (Option.isNone(decoded)) {
      return yield* new RemoteEnvironmentAuthFetchError({
        message: "Clipboard read returned an invalid payload.",
        cause: response.text.slice(0, 120),
      });
    }
    return decoded.value;
  },
);

export const writeComputerClipboard = Effect.fn("clientRuntime.state.writeComputerClipboard")(
  function* (input: {
    readonly prepared: PreparedConnection;
    readonly agentId: string;
    readonly content: ComputerClipboardWriteInput;
  }): Effect.fn.Return<
    ComputerClipboardWriteResult,
    RemoteEnvironmentRequestError,
    HttpClient.HttpClient
  > {
    const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
    const remoteAuthorization = yield* Effect.serviceOption(
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
    );
    const response = yield* executeAuthenticatedEnvironmentFetch({
      prepared: input.prepared,
      signer,
      remoteAuthorization,
      method: "POST",
      url: (httpBaseUrl) =>
        environmentEndpointUrl(httpBaseUrl, computerClipboardPath(input.agentId)),
      timeoutMs: CLIPBOARD_TIMEOUT_MS,
      jsonBody: encodeClipboardWriteInput(input.content),
    });
    if (response.status !== 200) {
      return yield* new RemoteEnvironmentAuthFetchError({
        message: `Clipboard write failed with HTTP ${response.status}.`,
        cause: response.status,
      });
    }
    const decoded = decodeClipboardWriteResult(response.text);
    if (Option.isNone(decoded)) {
      return yield* new RemoteEnvironmentAuthFetchError({
        message: "Clipboard write returned an invalid payload.",
        cause: response.text.slice(0, 120),
      });
    }
    return decoded.value;
  },
);

/** Words for a failed call: the server's own message for a ComputerError, plain text otherwise. */
export function computerFailureMessage(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const { _tag, message } = error as { _tag?: unknown; message?: unknown };
    if (_tag === "EnvironmentAuthorizationError") {
      return "This device is not allowed to manage agent computers.";
    }
    if (_tag === "ComputerError" && typeof message === "string" && message.trim().length > 0) {
      return message.trim();
    }
  }
  return "Could not reach the server. Try again.";
}
