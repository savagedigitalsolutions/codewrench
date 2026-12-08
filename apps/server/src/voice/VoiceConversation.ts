import {
  VoiceConversationError,
  VoiceTokenAnswer,
  type VoiceTokenPurpose,
  type VoiceConversationStatus,
  type VoiceConversationCreate,
  type VoiceConversationAnswer,
  type VoiceLocalTranscribeInput,
  type VoiceLocalTranscribeAnswer,
  type VoiceLocalSpeakInput,
  type VoiceLocalSpeakAnswer,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/unstable/http";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const SECRET = "workbench-voice-openai";
const ELEVEN_SECRET = "workbench-voice-elevenlabs";
const GEMINI_SECRET = "workbench-voice-gemini";
const GEMINI_LIVE_MODEL = "models/gemini-2.5-flash-native-audio-preview-09-2025";
const GEMINI_LIVE_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained";
const DEFAULT_LOCAL_TTS_URL = "http://127.0.0.1:8880";
const DEFAULT_LOCAL_STT_URL = "http://127.0.0.1:11440";
const DEFAULT_LOCAL_TTS_MODEL = "kokoro";
const DEFAULT_LOCAL_TTS_VOICE = "af_heart";
const LOCAL_TTS_PCM_SAMPLE_RATE = 24000;
const LOCAL_HEALTH_CACHE_MS = 15_000;
const MAX_LOCAL_PCM_BYTES = 3_300_000;

const decodeGeminiAuthToken = Schema.decodeUnknownEffect(Schema.Struct({ name: Schema.String }));
const decodeVoiceToken = Schema.decodeUnknownEffect(VoiceTokenAnswer);
const decodeLocalTranscription = Schema.decodeUnknownEffect(Schema.Struct({ text: Schema.String }));
const answer = Schema.Struct({
  session: Schema.Struct({ id: Schema.String }),
  transport: Schema.Struct({ sdp: Schema.String }),
});

/** Wraps raw mono signed 16-bit little-endian PCM bytes in a 44-byte RIFF/WAVE header. */
export function encodePcm16ToWav(pcmBytes: Uint8Array, sampleRate: number): Uint8Array {
  const dataLength = pcmBytes.byteLength - (pcmBytes.byteLength % 2);
  const wav = new Uint8Array(44 + dataLength);
  const view = new DataView(wav.buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) wav[offset + i] = text.charCodeAt(i);
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataLength, true);
  wav.set(pcmBytes.subarray(0, dataLength), 44);
  return wav;
}

function readLocalVoiceConfig() {
  if (process.env.CODEWRENCH_LOCAL_VOICE_DISABLED === "1") return null;
  const ttsUrl = (process.env.CODEWRENCH_LOCAL_VOICE_TTS_URL ?? DEFAULT_LOCAL_TTS_URL)
    .trim()
    .replace(/\/+$/, "");
  const sttUrl = (process.env.CODEWRENCH_LOCAL_VOICE_STT_URL ?? DEFAULT_LOCAL_STT_URL)
    .trim()
    .replace(/\/+$/, "");
  if (!ttsUrl || !sttUrl) return null;
  const ttsModel =
    (process.env.CODEWRENCH_LOCAL_VOICE_TTS_MODEL ?? DEFAULT_LOCAL_TTS_MODEL).trim() ||
    DEFAULT_LOCAL_TTS_MODEL;
  const ttsVoice =
    (process.env.CODEWRENCH_LOCAL_VOICE_NAME ?? DEFAULT_LOCAL_TTS_VOICE).trim() ||
    DEFAULT_LOCAL_TTS_VOICE;
  return { ttsUrl, sttUrl, ttsModel, ttsVoice };
}

export class VoiceConversation extends Context.Service<
  VoiceConversation,
  {
    readonly status: Effect.Effect<typeof VoiceConversationStatus.Type, VoiceConversationError>;
    readonly configure: (
      key: string,
      provider?: "openai" | "elevenlabs" | "gemini",
    ) => Effect.Effect<typeof VoiceConversationStatus.Type, VoiceConversationError>;
    readonly token: (
      purpose: typeof VoiceTokenPurpose.Type,
    ) => Effect.Effect<typeof VoiceTokenAnswer.Type, VoiceConversationError>;
    readonly create: (
      input: typeof VoiceConversationCreate.Type,
    ) => Effect.Effect<typeof VoiceConversationAnswer.Type, VoiceConversationError>;
    readonly localTranscribe: (
      input: VoiceLocalTranscribeInput,
    ) => Effect.Effect<VoiceLocalTranscribeAnswer, VoiceConversationError>;
    readonly localSpeak: (
      input: VoiceLocalSpeakInput,
    ) => Effect.Effect<VoiceLocalSpeakAnswer, VoiceConversationError>;
  }
>()("t3/voice/VoiceConversation") {}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const client = yield* HttpClient.HttpClient;
  let cachedLocalHealth: { ok: boolean; checkedAtMs: number } | null = null;
  const read = secrets
    .get(SECRET)
    .pipe(Effect.mapError(() => new VoiceConversationError({ reason: "storage" })));
  const elevenRead = secrets
    .get(ELEVEN_SECRET)
    .pipe(Effect.mapError(() => new VoiceConversationError({ reason: "storage" })));
  const geminiRead = secrets
    .get(GEMINI_SECRET)
    .pipe(Effect.mapError(() => new VoiceConversationError({ reason: "storage" })));
  const probeEndpoint = (url: string) =>
    client.execute(HttpClientRequest.get(url)).pipe(
      Effect.map((response) => response.status >= 200 && response.status < 300),
      Effect.timeout("1500 millis"),
      Effect.catch(() => Effect.succeed(false)),
    );
  const checkLocalConfigured = Effect.gen(function* () {
    const config = readLocalVoiceConfig();
    if (!config) return false;
    const nowMs = yield* Clock.currentTimeMillis;
    if (cachedLocalHealth && nowMs - cachedLocalHealth.checkedAtMs < LOCAL_HEALTH_CACHE_MS) {
      return cachedLocalHealth.ok;
    }
    const [ttsOk, sttOk] = yield* Effect.all(
      [probeEndpoint(`${config.ttsUrl}/health`), probeEndpoint(`${config.sttUrl}/health`)],
      { concurrency: 2 },
    );
    const ok = ttsOk && sttOk;
    cachedLocalHealth = { ok, checkedAtMs: nowMs };
    return ok;
  });
  const status = Effect.gen(function* () {
    return {
      configured: Option.isSome(yield* read),
      elevenLabsConfigured: Option.isSome(yield* elevenRead),
      geminiConfigured: Option.isSome(yield* geminiRead),
      localConfigured: yield* checkLocalConfigured,
    };
  });
  return VoiceConversation.of({
    status,
    configure: Effect.fn(function* (input, provider = "openai") {
      const key = input.trim();
      if (key && (/\s/.test(key) || key.length > 1024))
        return yield* new VoiceConversationError({ reason: "invalid_input" });
      const secretName =
        provider === "elevenlabs" ? ELEVEN_SECRET : provider === "gemini" ? GEMINI_SECRET : SECRET;
      yield* (
        key ? secrets.set(secretName, new TextEncoder().encode(key)) : secrets.remove(secretName)
      ).pipe(Effect.mapError(() => new VoiceConversationError({ reason: "storage" })));
      return yield* status;
    }),
    token: Effect.fn(function* (purpose) {
      if (purpose === "gemini_live") {
        const key = yield* geminiRead;
        if (Option.isNone(key))
          return yield* new VoiceConversationError({ reason: "not_configured" });
        return yield* Effect.gen(function* () {
          const nowMs = yield* Clock.currentTimeMillis;
          const expireTime = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 10 * 60_000));
          const request = yield* HttpClientRequest.post(
            "https://generativelanguage.googleapis.com/v1alpha/auth_tokens",
          ).pipe(
            HttpClientRequest.setHeader("x-goog-api-key", new TextDecoder().decode(key.value)),
            HttpClientRequest.bodyJson({
              uses: 1,
              expireTime,
              bidiGenerateContentSetup: {
                model: GEMINI_LIVE_MODEL,
              },
            }),
          );
          const response = yield* client.execute(request);
          if (response.status < 200 || response.status >= 300)
            return yield* new VoiceConversationError({ reason: "provider" });
          const authToken = yield* decodeGeminiAuthToken(yield* response.json);
          return {
            token: authToken.name,
            endpoint: GEMINI_LIVE_WS_URL,
            model: GEMINI_LIVE_MODEL,
          };
        }).pipe(
          Effect.timeout("15 seconds"),
          Effect.mapError(() => new VoiceConversationError({ reason: "provider" })),
        );
      }
      if (purpose !== "realtime_scribe" && purpose !== "tts_websocket")
        return yield* new VoiceConversationError({ reason: "invalid_input" });
      const key = yield* elevenRead;
      if (Option.isNone(key))
        return yield* new VoiceConversationError({ reason: "not_configured" });
      // Keep the existing client purpose compatible, but dialogue sockets require
      // their own token type; ElevenLabs rejects TTS tokens with invalid_token_type.
      const tokenType = purpose === "tts_websocket" ? "ttd_websocket" : purpose;
      return yield* Effect.gen(function* () {
        const response = yield* client.execute(
          HttpClientRequest.post(`https://api.elevenlabs.io/v1/single-use-token/${tokenType}`).pipe(
            HttpClientRequest.setHeader("xi-api-key", new TextDecoder().decode(key.value)),
          ),
        );
        if (response.status !== 200)
          return yield* new VoiceConversationError({ reason: "provider" });
        return yield* decodeVoiceToken(yield* response.json);
      }).pipe(
        Effect.timeout("15 seconds"),
        Effect.mapError(() => new VoiceConversationError({ reason: "provider" })),
      );
    }),
    create: Effect.fn(function* (input) {
      if (
        !input.sdp.trim() ||
        input.sdp.length > 65536 ||
        !input.agentName.trim() ||
        input.agentName.length > 200
      )
        return yield* new VoiceConversationError({ reason: "invalid_input" });
      const key = yield* read;
      if (Option.isNone(key))
        return yield* new VoiceConversationError({ reason: "not_configured" });
      const name = input.agentName.replace(/[\r\n]/g, " ");
      // Creating sessions bills duration. Never retry a creation whose outcome is unknown.
      return yield* Effect.gen(function* () {
        const request = yield* HttpClientRequest.post(
          "https://api.openai.com/v1/live/sessions",
        ).pipe(
          HttpClientRequest.bearerToken(Redacted.make(new TextDecoder().decode(key.value))),
          HttpClientRequest.bodyJson({
            session: {
              model: "gpt-live-1",
              store: false,
              delegation: { type: "client" },
              client: {
                data_channel: {
                  allowed_client_events: [
                    "session.close",
                    "session.commentary.append",
                    "session.thinking.append",
                  ],
                },
              },
              instructions:
                input.target === "director"
                  ? `You are the voice of ${name}, the CodeWrench Director, who runs the owner's board of work across several agents. Speak naturally and briefly. Delegate every question about the work, every request and every correction to the backend; it answers board questions at once and reads back any change before making it. Say what the backend tells you, in your own words, without adding facts. Never claim work was started, changed, paused or cancelled until the backend confirms it. When the backend reads back a change, ask the owner to say yes, and delegate their answer; never answer for them. Spending, deleting data, client messages and secrets are never done by voice; the backend puts those on the owner's screen. Interrupting your speech does not cancel work. Ask when a transcript is ambiguous.`
                  : `You are the conversational voice of the CodeWrench agent named ${name}. Speak naturally and briefly. Delegate project questions, requests to do work, and corrections to the backend agent. Keep talking while it works. Never claim work succeeded or was cancelled until backend confirmation. Interrupting speech does not cancel work. Existing permissions and approval requests remain in CodeWrench. Ask when a transcript is ambiguous.`,
            },
            transport: { type: "webrtc", sdp: input.sdp },
          }),
        );
        const response = yield* client.execute(request);
        if (response.status !== 201)
          return yield* new VoiceConversationError({ reason: "provider" });
        const result = yield* Schema.decodeUnknownEffect(answer)(yield* response.json);
        return { sessionId: result.session.id, sdp: result.transport.sdp };
      }).pipe(
        Effect.timeout("25 seconds"),
        Effect.mapError(() => new VoiceConversationError({ reason: "provider" })),
      );
    }),
    localTranscribe: Effect.fn(function* (input) {
      const config = readLocalVoiceConfig();
      if (!config) return yield* new VoiceConversationError({ reason: "not_configured" });
      const raw = input.audioBase64.trim();
      if (!raw || raw.length > 4_500_000)
        return yield* new VoiceConversationError({ reason: "invalid_input" });
      const rawBytes = Buffer.from(raw, "base64");
      if (rawBytes.byteLength < 2 || rawBytes.byteLength > MAX_LOCAL_PCM_BYTES)
        return yield* new VoiceConversationError({ reason: "invalid_input" });
      const mimeType = input.mimeType ?? "audio/pcm";
      const fileExtensions: Record<string, string> = {
        "audio/wav": "wav",
        "audio/m4a": "m4a",
        "audio/mp4": "m4a",
        "audio/webm": "webm",
        "audio/ogg": "ogg",
      };
      return yield* Effect.gen(function* () {
        const form = new FormData();
        if (mimeType === "audio/pcm") {
          const sampleRate = input.sampleRate ?? 16000;
          const wav = encodePcm16ToWav(rawBytes, sampleRate);
          form.append(
            "file",
            new Blob([wav.buffer as ArrayBuffer], { type: "audio/wav" }),
            "utterance.wav",
          );
        } else {
          const ext = fileExtensions[mimeType] ?? "m4a";
          const uploadMime = mimeType === "audio/m4a" ? "audio/mp4" : mimeType;
          form.append(
            "file",
            new Blob([new Uint8Array(rawBytes)], { type: uploadMime }),
            `utterance.${ext}`,
          );
        }
        form.append("language", "en");
        const request = HttpClientRequest.post(`${config.sttUrl}/v1/audio/transcriptions`).pipe(
          HttpClientRequest.bodyFormData(form),
        );
        const response = yield* client.execute(request);
        if (response.status < 200 || response.status >= 300)
          return yield* new VoiceConversationError({ reason: "provider" });
        const parsed = yield* decodeLocalTranscription(yield* response.json);
        return { text: parsed.text.trim().slice(0, 4000) };
      }).pipe(
        Effect.timeout("25 seconds"),
        Effect.mapError(() => new VoiceConversationError({ reason: "provider" })),
      );
    }),
    localSpeak: Effect.fn(function* (input) {
      const config = readLocalVoiceConfig();
      if (!config) return yield* new VoiceConversationError({ reason: "not_configured" });
      const text = input.text.trim();
      if (!text || text.length > 2400)
        return yield* new VoiceConversationError({ reason: "invalid_input" });
      const voice = input.voice?.trim() || config.ttsVoice;
      const wantsWav = input.format === "wav";
      return yield* Effect.gen(function* () {
        const request = yield* HttpClientRequest.post(`${config.ttsUrl}/v1/audio/speech`).pipe(
          HttpClientRequest.bodyJson({
            model: config.ttsModel,
            input: text,
            voice,
            response_format: "pcm",
          }),
        );
        const response = yield* client.execute(request);
        if (response.status < 200 || response.status >= 300)
          return yield* new VoiceConversationError({ reason: "provider" });
        const rawBytes = new Uint8Array(yield* response.arrayBuffer);
        const evenLength = rawBytes.byteLength - (rawBytes.byteLength % 2);
        if (evenLength === 0) return yield* new VoiceConversationError({ reason: "provider" });
        const pcmSlice = rawBytes.subarray(0, evenLength);
        const outBytes = wantsWav
          ? encodePcm16ToWav(pcmSlice, LOCAL_TTS_PCM_SAMPLE_RATE)
          : pcmSlice;
        return {
          audioBase64: Buffer.from(outBytes).toString("base64"),
          sampleRate: LOCAL_TTS_PCM_SAMPLE_RATE,
          mimeType: wantsWav ? ("audio/wav" as const) : ("audio/pcm" as const),
        };
      }).pipe(
        Effect.timeout("25 seconds"),
        Effect.mapError(() => new VoiceConversationError({ reason: "provider" })),
      );
    }),
  });
});
export const layer = Layer.effect(VoiceConversation, make);
