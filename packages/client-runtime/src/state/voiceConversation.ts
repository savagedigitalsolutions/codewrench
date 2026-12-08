import type {
  VoiceDirectorTurn,
  VoiceLocalSpeakInput,
  VoiceLocalTranscribeInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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

export function createVoiceConversationAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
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
            timeoutMs: 10000,
            request: ({ client, headers }) => client.director({ headers, payload: input }),
          });
        }),
    }),
    /** Transcribe a spoken utterance using the machine's local Faster-Whisper service ($0). */
    localTranscribe: createEnvironmentCommand(runtime, {
      label: "voice:local-transcribe",
      execute: (input: VoiceLocalTranscribeInput) =>
        Effect.gen(function* () {
          return yield* executeAuthenticatedEnvironmentHttpRequest({
            ...(yield* context),
            group: "voice",
            method: "POST",
            url: (base) => new URL("/api/voice/local-transcribe", base).href,
            timeoutMs: 30000,
            request: ({ client, headers }) => client.localTranscribe({ headers, payload: input }),
          });
        }),
    }),
    /** Synthesize speech using the machine's local Kokoro GPU TTS service ($0). */
    localSpeak: createEnvironmentCommand(runtime, {
      label: "voice:local-speak",
      execute: (input: VoiceLocalSpeakInput) =>
        Effect.gen(function* () {
          return yield* executeAuthenticatedEnvironmentHttpRequest({
            ...(yield* context),
            group: "voice",
            method: "POST",
            url: (base) => new URL("/api/voice/local-speak", base).href,
            timeoutMs: 30000,
            request: ({ client, headers }) => client.localSpeak({ headers, payload: input }),
          });
        }),
    }),
  };
}
