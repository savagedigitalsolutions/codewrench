import {
  type DirectorRingRequest,
  VoiceDirectorStreamEvent,
  type VoiceDirectorStreamInput,
  type VoiceDirectorTurn,
  type VoiceHearingInput,
  type VoiceLocalSpeakInput,
  type VoiceSoundStarted,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { Atom } from "effect/unstable/reactivity";
import type { HttpClient } from "effect/unstable/http";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { RemoteEnvironmentAuthorization } from "../authorization/service.ts";
import { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import { createEnvironmentCommand } from "./runtime.ts";
import { EnvironmentHttpConnectionNotReadyError } from "./pullRequests.ts";

// Keep cancellation local. Interrupt the authenticated request, including response reads.
export function interruptibleSpeech<A, E, R>(
  request: Effect.Effect<A, E, R>,
  signal?: AbortSignal,
) {
  if (!signal) return request;
  return Effect.suspend(() => {
    if (signal.aborted) return Effect.interrupt;
    const cancelled = Effect.callback<never>((resume) => {
      const abort = () => resume(Effect.interrupt);
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
      return Effect.sync(() => signal.removeEventListener("abort", abort));
    });
    return Effect.raceFirst(request, cancelled);
  });
}

const decodeStreamEvent = Schema.decodeUnknownEffect(
  Schema.fromJsonString(VoiceDirectorStreamEvent),
);

export function createVoiceConversationAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
  options?: {
    /** Runs a request on a transport that hands over the response while it is still arriving. */
    readonly streaming?: <A, E, R>(request: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  },
) {
  const streaming = options?.streaming ?? ((request) => request);
  const context = Effect.gen(function* () {
    const supervisor = yield* EnvironmentSupervisor;
    const prepared = yield* SubscriptionRef.get(supervisor.prepared);
    if (Option.isNone(prepared))
      return yield* new EnvironmentHttpConnectionNotReadyError({
        message: "Connect to this machine first.",
      });
    return {
      prepared: prepared.value,
      signer: yield* Effect.serviceOption(ManagedRelayDpopSigner),
      remoteAuthorization: yield* Effect.serviceOption(RemoteEnvironmentAuthorization),
    };
  });
  return {
    status: createEnvironmentCommand(runtime, {
      label: "voice:status",
      execute: (_input: Record<string, never>) =>
        Effect.gen(function* () {
          return yield* executeAuthenticatedEnvironmentHttpRequest({
            ...(yield* context),
            group: "voice",
            method: "GET",
            url: (base) => new URL("/api/voice", base).href,
            timeoutMs: 25000,
            request: ({ client, headers }) => client.status({ headers }),
          });
        }),
    }),
    configure: createEnvironmentCommand(runtime, {
      label: "voice:configure",
      execute: (input: { apiKey: string; provider?: "openai" | "elevenlabs" | "gemini" }) =>
        Effect.gen(function* () {
          return yield* executeAuthenticatedEnvironmentHttpRequest({
            ...(yield* context),
            group: "voice",
            method: "POST",
            url: (base) => new URL("/api/voice/configure", base).href,
            timeoutMs: 10000,
            request: ({ client, headers }) => client.configure({ headers, payload: input }),
          });
        }),
    }),
    token: createEnvironmentCommand(runtime, {
      label: "voice:elevenlabs-token",
      execute: (input: { purpose: "realtime_scribe" | "tts_websocket" | "gemini_live" }) =>
        Effect.gen(function* () {
          return yield* executeAuthenticatedEnvironmentHttpRequest({
            ...(yield* context),
            group: "voice",
            method: "POST",
            url: (base) => new URL("/api/voice/elevenlabs-token", base).href,
            timeoutMs: 20000,
            request: ({ client, headers }) => client.token({ headers, payload: input }),
          });
        }),
    }),
    create: createEnvironmentCommand(runtime, {
      label: "voice:create",
      execute: (input: { sdp: string; agentName: string; target?: "thread" | "director" }) =>
        Effect.gen(function* () {
          return yield* executeAuthenticatedEnvironmentHttpRequest({
            ...(yield* context),
            group: "voice",
            method: "POST",
            url: (base) => new URL("/api/voice/sessions", base).href,
            timeoutMs: 30000,
            request: ({ client, headers }) => client.create({ headers, payload: input }),
          });
        }),
    }),
    /** One step of a Director call; board questions are answered here with no model turn. */
    director: createEnvironmentCommand(runtime, {
      label: "voice:director",
      execute: (input: VoiceDirectorTurn) =>
        Effect.gen(function* () {
          return yield* executeAuthenticatedEnvironmentHttpRequest({
            ...(yield* context),
            group: "voice",
            method: "POST",
            url: (base) => new URL("/api/voice/director", base).href,
            timeoutMs: 35000,
            // Hanging up is often the last thing a page does before it closes.
            keepalive: input.action === "end",
            request: ({ client, headers }) => client.director({ headers, payload: input }),
          });
        }),
    }),
    /** The owner's iPhone and its rings: its address for calls, a test, and how a ring ended. */
    directorRing: createEnvironmentCommand(runtime, {
      label: "voice:director-ring",
      execute: (input: DirectorRingRequest) =>
        Effect.gen(function* () {
          return yield* executeAuthenticatedEnvironmentHttpRequest({
            ...(yield* context),
            group: "voice",
            method: "POST",
            url: (base) => new URL("/api/voice/director-ring", base).href,
            timeoutMs: 15000,
            // The generated type wants one request per kind of payload, not one with any of them.
            request: ({ client, headers }) =>
              client.directorRing({ headers, payload: input } as Parameters<
                typeof client.directorRing
              >[0]),
          });
        }),
    }),
    /**
     * A Director turn given to `onEvent` as it is produced. Aborting `signal` is how the person
     * interrupts: the server stops writing and speaking, and nothing more is handed over.
     */
    directorStream: createEnvironmentCommand(runtime, {
      label: "voice:director-stream",
      execute: ({
        signal,
        onEvent,
        ...input
      }: VoiceDirectorStreamInput & {
        readonly signal: AbortSignal;
        readonly onEvent: (event: VoiceDirectorStreamEvent) => void;
      }) =>
        interruptibleSpeech(
          Effect.gen(function* () {
            return yield* executeAuthenticatedEnvironmentHttpRequest({
              ...(yield* context),
              group: "voice",
              method: "POST",
              url: (base) => new URL("/api/voice/director-stream", base).href,
              timeoutMs: 90000,
              request: ({ client, headers }) =>
                streaming(
                  client.directorStream({ headers, payload: input }).pipe(
                    Effect.flatMap((body) =>
                      body.pipe(
                        Stream.decodeText,
                        Stream.splitLines,
                        Stream.filter((line) => line.length > 0),
                        Stream.runForEach((line) =>
                          decodeStreamEvent(line).pipe(
                            Effect.map((event) => {
                              if (!signal.aborted) onEvent(event);
                            }),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
            });
          }),
          signal,
        ),
    }),
    /** Whether the person sounds finished. Advice for the caller's own timer, never a turn. */
    turnEnd: createEnvironmentCommand(runtime, {
      label: "voice:turn-end",
      execute: ({ signal, ...input }: VoiceHearingInput & { readonly signal: AbortSignal }) =>
        interruptibleSpeech(
          Effect.gen(function* () {
            return yield* executeAuthenticatedEnvironmentHttpRequest({
              ...(yield* context),
              group: "voice",
              method: "POST",
              url: (base) => new URL("/api/voice/turn-end", base).href,
              timeoutMs: 10000,
              request: ({ client, headers }) => client.turnEnd({ headers, payload: input }),
            });
          }),
          signal,
        ),
    }),
    /** Transcribe a spoken utterance using the machine's local Faster-Whisper service ($0). */
    localTranscribe: createEnvironmentCommand(runtime, {
      label: "voice:local-transcribe",
      execute: ({ signal, ...input }: VoiceHearingInput & { readonly signal?: AbortSignal }) =>
        interruptibleSpeech(
          Effect.gen(function* () {
            return yield* executeAuthenticatedEnvironmentHttpRequest({
              ...(yield* context),
              group: "voice",
              method: "POST",
              url: (base) => new URL("/api/voice/local-transcribe", base).href,
              timeoutMs: 40000,
              request: ({ client, headers }) => client.localTranscribe({ headers, payload: input }),
            });
          }),
          signal,
        ),
    }),
    /** Whether calls listen to one enrolled voice. */
    voiceLock: createEnvironmentCommand(runtime, {
      label: "voice:lock",
      execute: ({ signal }: { readonly signal: AbortSignal }) =>
        interruptibleSpeech(
          Effect.gen(function* () {
            return yield* executeAuthenticatedEnvironmentHttpRequest({
              ...(yield* context),
              group: "voice",
              method: "GET",
              url: (base) => new URL("/api/voice/lock", base).href,
              timeoutMs: 10000,
              request: ({ client, headers }) => client.voiceLock({ headers }),
            });
          }),
          signal,
        ),
    }),
    /** The speaker started. Only measured: an older server without this route changes nothing. */
    soundStarted: createEnvironmentCommand(runtime, {
      label: "voice:sound-started",
      execute: (input: VoiceSoundStarted) =>
        Effect.gen(function* () {
          return yield* executeAuthenticatedEnvironmentHttpRequest({
            ...(yield* context),
            group: "voice",
            method: "POST",
            url: (base) => new URL("/api/voice/sound-started", base).href,
            timeoutMs: 10000,
            request: ({ client, headers }) => client.soundStarted({ headers, payload: input }),
          });
        }),
    }),
    /** Synthesize speech using the machine's local Kokoro GPU TTS service ($0). */
    localSpeak: createEnvironmentCommand(runtime, {
      label: "voice:local-speak",
      execute: ({ signal, ...input }: VoiceLocalSpeakInput & { readonly signal?: AbortSignal }) =>
        interruptibleSpeech(
          Effect.gen(function* () {
            return yield* executeAuthenticatedEnvironmentHttpRequest({
              ...(yield* context),
              group: "voice",
              method: "POST",
              url: (base) => new URL("/api/voice/local-speak", base).href,
              timeoutMs: 35000,
              request: ({ client, headers }) => client.localSpeak({ headers, payload: input }),
            });
          }),
          signal,
        ),
    }),
  };
}
