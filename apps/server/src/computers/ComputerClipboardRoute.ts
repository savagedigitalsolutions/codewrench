/**
 * `/api/computers/:agentId/clipboard`: owner-only clipboard sync (UTF-8 text and PNG images)
 * for an agent computer while the owner holds live-view control.
 *
 * - Authenticated via `EnvironmentAuth.authenticateHttpRequest` (local cookie, SSH bearer, or
 *   Managed Relay DPoP) and restricted to owner sessions with `AuthOrchestrationOperateScope`,
 *   matching `ComputerLiveViewRoute`'s `?control=1` authorization boundary.
 * - Requires `computers.humanInControl(agentId)` so watch-only viewers cannot read or overwrite
 *   the computer's clipboard.
 */
import {
  AuthOrchestrationOperateScope,
  COMPUTER_CLIPBOARD_MAX_IMAGE_BYTES,
  COMPUTER_CLIPBOARD_MAX_TEXT_BYTES,
  COMPUTER_CLIPBOARD_ROUTE,
  ComputerClipboardWriteInput,
  type ComputerError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { isOwnerSession } from "../auth/RpcAuthorization.ts";
import { ComputerService } from "./ComputerService.ts";

const NO_STORE_HEADERS = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
} as const;

const MAX_REQUEST_BODY_CHARS = Math.ceil((COMPUTER_CLIPBOARD_MAX_IMAGE_BYTES * 4) / 3) + 4_096;

const decodeWriteInput = Schema.decodeUnknownOption(
  Schema.fromJsonString(ComputerClipboardWriteInput),
);

const jsonError = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE_HEADERS });

const statusForError = (error: ComputerError): number => {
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

const authorizeOwnerWithControl = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) {
    return { ok: false as const, response: jsonError(401, "Sign in again to sync clipboard.") };
  }
  if (
    !session.value.scopes.includes(AuthOrchestrationOperateScope) ||
    !isOwnerSession(session.value)
  ) {
    return {
      ok: false as const,
      response: jsonError(403, "Only the owner can sync the computer's clipboard."),
    };
  }
  const params = yield* HttpRouter.params;
  const agentId = decodePathSegment(params.agentId ?? "");
  if (agentId === undefined || agentId.length === 0) {
    return { ok: false as const, response: jsonError(400, "That is not an agent id.") };
  }
  const computers = yield* ComputerService;
  if (!computers.humanInControl(agentId)) {
    return {
      ok: false as const,
      response: jsonError(403, "Take control of this computer before syncing its clipboard."),
    };
  }
  return { ok: true as const, request, agentId, computers };
});

const getHandler = Effect.gen(function* () {
  const auth = yield* authorizeOwnerWithControl;
  if (!auth.ok) return auth.response;

  const url = HttpServerRequest.toURL(auth.request);
  const knownHash = Option.isSome(url)
    ? (url.value.searchParams.get("knownHash") ?? undefined)
    : undefined;
  const content = yield* auth.computers
    .readClipboard(auth.agentId, knownHash ? { knownHash } : undefined)
    .pipe(
      Effect.map((value) =>
        value === null
          ? HttpServerResponse.empty({ status: 304, headers: NO_STORE_HEADERS })
          : HttpServerResponse.jsonUnsafe(value, { status: 200, headers: NO_STORE_HEADERS }),
      ),
      Effect.catchTag("ComputerError", (error) =>
        Effect.succeed(jsonError(statusForError(error), error.message)),
      ),
    );
  return content;
});

const postHandler = Effect.gen(function* () {
  const auth = yield* authorizeOwnerWithControl;
  if (!auth.ok) return auth.response;

  const rawBody = yield* auth.request.text.pipe(Effect.option);
  if (Option.isNone(rawBody)) {
    return jsonError(400, "Could not read clipboard payload.");
  }
  if (rawBody.value.length > MAX_REQUEST_BODY_CHARS) {
    return jsonError(413, "Clipboard payload exceeds the maximum size.");
  }
  const decoded = decodeWriteInput(rawBody.value);
  if (Option.isNone(decoded)) {
    return jsonError(400, "Clipboard payload must be text or a PNG image.");
  }
  if (
    decoded.value.kind === "text" &&
    Buffer.byteLength(decoded.value.text, "utf8") > COMPUTER_CLIPBOARD_MAX_TEXT_BYTES
  ) {
    return jsonError(413, "Clipboard text exceeds the 2 MB limit.");
  }
  if (
    decoded.value.kind === "image" &&
    Buffer.from(decoded.value.imagePngBase64, "base64").byteLength >
      COMPUTER_CLIPBOARD_MAX_IMAGE_BYTES
  ) {
    return jsonError(413, "Clipboard image exceeds the 16 MB limit.");
  }

  return yield* auth.computers.writeClipboard(auth.agentId, decoded.value).pipe(
    Effect.map((result) =>
      HttpServerResponse.jsonUnsafe(result, { status: 200, headers: NO_STORE_HEADERS }),
    ),
    Effect.catchTag("ComputerError", (error) =>
      Effect.succeed(jsonError(statusForError(error), error.message)),
    ),
  );
});

export const computerClipboardRouteLayer = HttpRouter.add(
  "GET",
  COMPUTER_CLIPBOARD_ROUTE,
  getHandler,
).pipe(Layer.merge(HttpRouter.add("POST", COMPUTER_CLIPBOARD_ROUTE, postHandler)));
