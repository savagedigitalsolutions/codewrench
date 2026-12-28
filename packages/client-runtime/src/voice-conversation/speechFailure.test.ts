import { VoiceConversationError } from "@t3tools/contracts";
import { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/unstable/http";
import { describe, expect, it } from "vite-plus/test";

import {
  RemoteEnvironmentAuthFetchError,
  RemoteEnvironmentAuthInvalidJsonError,
  RemoteEnvironmentAuthTimeoutError,
  RemoteEnvironmentAuthUndeclaredStatusError,
} from "../rpc/http.ts";
import { refusedForGood, speechUnreachable } from "./speechFailure.ts";

const SPEAK_URL = "https://machine.test/api/voice/local-speak";
const request = HttpClientRequest.post(SPEAK_URL);
const status = (code: number) => new RemoteEnvironmentAuthUndeclaredStatusError(SPEAK_URL, code);
const lost = new HttpClientError.HttpClientError({
  reason: new HttpClientError.TransportError({ request, cause: new TypeError("Failed to fetch") }),
});
const answered = new HttpClientError.HttpClientError({
  reason: new HttpClientError.StatusCodeError({
    request,
    response: HttpClientResponse.fromWeb(request, new Response(null, { status: 401 })),
  }),
});
const fetchError = (cause: unknown) =>
  new RemoteEnvironmentAuthFetchError({ message: "No answer.", cause });

describe("speechUnreachable", () => {
  it.each([
    ["the voice is down", new VoiceConversationError({ reason: "provider" })],
    ["the machine did not answer", fetchError(lost)],
    ["the machine took too long", new RemoteEnvironmentAuthTimeoutError(SPEAK_URL, 35_000)],
    ["502", status(502)],
    ["503", status(503)],
    ["the tunnel to the machine is down", status(530)],
    ["it is the cause of another error", new Error("No speech.", { cause: status(503) })],
  ])("is true when %s", (_, error) => expect(speechUnreachable(error)).toBe(true));

  it.each([
    ["a refused request", new VoiceConversationError({ reason: "invalid_input" })],
    ["a bad request", status(400)],
    ["a rate limit", status(429)],
    ["a server error", status(500)],
    ["an invalid sign-in", status(401)],
    ["a sign-in that could not be renewed", fetchError(answered)],
    [
      "a sign-in page in place of an answer",
      new RemoteEnvironmentAuthInvalidJsonError({ message: "Not JSON.", cause: null }),
    ],
    ["anything it does not know", new Error("?")],
    ["nothing", undefined],
  ])("is false for %s", (_, error) => expect(speechUnreachable(error)).toBe(false));
});

describe("refusedForGood", () => {
  it.each([
    ["an invalid sign-in", status(401)],
    ["a bad request", status(400)],
    ["calls that are switched off", new VoiceConversationError({ reason: "disabled" })],
    [
      "a sign-in the server names as expired, inside another error",
      new Error("Failed.", {
        cause: Object.assign(new Error(), { _tag: "EnvironmentAuthInvalidError" }),
      }),
    ],
  ])("is true for %s", (_, error) => expect(refusedForGood(error)).toBe(true));

  it.each([
    ["a voice that failed", new VoiceConversationError({ reason: "provider" })],
    ["a rate limit", status(429)],
    ["a server error", status(500)],
    ["a server that is starting", status(502)],
    ["anything it does not know", new Error("?")],
    ["nothing", undefined],
  ])("is false for %s", (_, error) => expect(refusedForGood(error)).toBe(false));
});
