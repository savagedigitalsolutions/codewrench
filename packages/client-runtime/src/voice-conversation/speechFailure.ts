import { VoiceConversationError } from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { HttpClientError } from "effect/unstable/http";

import {
  RemoteEnvironmentAuthTimeoutError,
  RemoteEnvironmentAuthUndeclaredStatusError,
} from "../rpc/http.ts";

const isVoiceConversationError = Schema.is(VoiceConversationError);
/** The voice is down, or what stands in front of the machine (521 to 530) cannot get to it. */
const UNREACHABLE = new Set([502, 503, 504, 521, 522, 523, 530]);

/**
 * True when a request for speech got nowhere. Anything the machine did answer, such as a refused
 * request, too many of them or a sign-in that ran out, is false: another voice would hide it.
 */
export function speechUnreachable(error: unknown): boolean {
  let cause = error;
  for (let depth = 0; depth < 8 && cause instanceof Error; depth++) {
    if (isVoiceConversationError(cause)) return cause.reason === "provider";
    if (cause instanceof RemoteEnvironmentAuthUndeclaredStatusError)
      return UNREACHABLE.has(cause.status);
    if (
      cause instanceof RemoteEnvironmentAuthTimeoutError ||
      Predicate.isTagged(cause, "EnvironmentHttpConnectionNotReadyError")
    )
      return true;
    if (HttpClientError.isHttpClientError(cause))
      return cause.response === undefined || UNREACHABLE.has(cause.response.status);
    cause = cause.cause;
  }
  return false;
}

const REFUSALS = new Set([
  "EnvironmentAuthInvalidError",
  "EnvironmentScopeRequiredError",
  "EnvironmentAccountNotOwnerError",
  "EnvironmentOperationForbiddenError",
  "EnvironmentRequestInvalidError",
  "EnvironmentResourceNotFoundError",
  "EnvironmentHttpBadRequestError",
  "EnvironmentHttpUnauthorizedError",
  "EnvironmentHttpForbiddenError",
]);
/** Too slow, too early and too many: the same request may be taken a little later. */
const TRY_LATER = new Set([408, 425, 429]);
const refusedStatus = (status: number) => status >= 400 && status < 500 && !TRY_LATER.has(status);

/** True when the machine answered and will answer the same again, such as a sign-in that ran out. */
export function refusedForGood(error: unknown): boolean {
  let cause = error;
  for (let depth = 0; depth < 8 && cause instanceof Error; depth++) {
    if (isVoiceConversationError(cause))
      return cause.reason !== "provider" && cause.reason !== "storage";
    if (Predicate.hasProperty(cause, "_tag") && REFUSALS.has(String(cause._tag))) return true;
    if (cause instanceof RemoteEnvironmentAuthUndeclaredStatusError)
      return refusedStatus(cause.status);
    if (HttpClientError.isHttpClientError(cause) && cause.response)
      return refusedStatus(cause.response.status);
    cause = cause.cause;
  }
  return false;
}
