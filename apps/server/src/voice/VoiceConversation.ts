import * as NodeCrypto from "node:crypto";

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
import { speakablePieces } from "@t3tools/shared/spokenTurn";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
} from "effect/unstable/http";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  DEFAULT_LOCAL_STT_URL,
  encodePcm16ToWav,
  isLoopbackUrl,
  readLocalVoiceConfig,
} from "./localVoice.ts";
import * as VoiceLock from "./VoiceLock.ts";
import { CLIP_RATE } from "./voiceClips.ts";
import { connectedAppNames, readOwnNames } from "./VoiceOwnNames.ts";
import { buildVoiceSttVocabulary, correctVoiceTranscript } from "./voiceTranscriptCorrection.ts";

const SECRET = "workbench-voice-openai";
const ELEVEN_SECRET = "workbench-voice-elevenlabs";
const GEMINI_SECRET = "workbench-voice-gemini";
const GEMINI_LIVE_MODEL = "models/gemini-2.5-flash-native-audio-preview-09-2025";
const GEMINI_LIVE_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained";
const isVoiceConversationError = Schema.is(VoiceConversationError);
/** Speaks the natural voice, and falls back by itself for a whole reply (infra/director-voice). */
const DEFAULT_NATURAL_TTS_URL = "http://127.0.0.1:8881";
const NATURAL_TTS_MODEL = "phonon";
const NATURAL_TTS_VOICE = "zoey";
/** The longest text one request to that service may hold. */
const NATURAL_TTS_CHARACTERS = 2400;
/**
 * How long a Director reply waits for the natural voice to begin. That service needs up to 2.5 s to
 * turn to its second voice, and 5 s to give up on a voice that stopped inside a reply. Its last
 * resort can take half a minute, which counts as not being there.
 */
export const NATURAL_SPEECH_WAIT = "6 seconds";
const LOCAL_TTS_PCM_SAMPLE_RATE = 24000;
const LOCAL_HEALTH_CACHE_MS = 15_000;
const MAX_LOCAL_PCM_BYTES = 3_300_000;
// About a tenth of a second: small enough to start at once, large enough not to flood the client.
const SPEECH_PIECE_SECONDS = 0.1;

const decodeGeminiAuthToken = Schema.decodeUnknownEffect(Schema.Struct({ name: Schema.String }));
const decodeVoiceToken = Schema.decodeUnknownEffect(VoiceTokenAnswer);
const decodeLocalTranscription = Schema.decodeUnknownEffect(
  Schema.Struct({
    text: Schema.String,
    speaker: Schema.optional(Schema.String),
    clear: Schema.optional(Schema.Boolean),
    score: Schema.optional(Schema.NullOr(Schema.Number)),
    ending: Schema.optional(Schema.NullOr(Schema.Number)),
    lowest: Schema.optional(Schema.NullOr(Schema.Number)),
    too_long: Schema.optional(Schema.Boolean),
  }),
);
const answer = Schema.Struct({
  session: Schema.Struct({ id: Schema.String }),
  transport: Schema.Struct({ sdp: Schema.String }),
});

/**
 * Only a service that knows the natural voice may be asked for it, and the one that is set up for
 * the ordinary voice may not. So this has a setting of its own.
 */
function naturalTtsUrl() {
  const url = (process.env.CODEWRENCH_NATURAL_VOICE_URL ?? "").trim().replace(/\/+$/, "");
  return isLoopbackUrl(url) ? url : DEFAULT_NATURAL_TTS_URL;
}

/**
 * What a failed request for speech is reported as. The device may read a reply out only when the
 * natural voice could not be reached, so a request it answered and turned down is told apart.
 */
const speechFailure = (cause: unknown, natural: boolean) =>
  new VoiceConversationError({
    reason:
      natural &&
      HttpClientError.isHttpClientError(cause) &&
      cause.response !== undefined &&
      cause.response.status !== 502 &&
      cause.response.status !== 503
        ? "invalid_input"
        : "provider",
  });

/** Speech services name their rate in a header when it is not the one this server is set up for. */
function speechSampleRate(headers: Readonly<Record<string, string | undefined>>): number {
  const named =
    headers["x-sample-rate"] ??
    /\brate=(\d+)/i.exec(headers["content-type"] ?? "")?.[1] ??
    process.env.CODEWRENCH_LOCAL_VOICE_TTS_RATE;
  const rate = Number(named);
  return Number.isInteger(rate) && rate >= 8000 && rate <= 96_000
    ? rate
    : LOCAL_TTS_PCM_SAMPLE_RATE;
}

/** Joins network pieces into whole 16-bit samples of a useful length. */
const joinPcm = <E>(stream: Stream.Stream<Uint8Array, E>, sampleRate: number) => {
  const minimum = Math.round(sampleRate * SPEECH_PIECE_SECONDS) * 2;
  let held: Uint8Array = new Uint8Array(0);
  const release = (final: boolean) => {
    const whole = held.byteLength - (held.byteLength % 2);
    if (whole === 0 || (!final && whole < minimum)) return [];
    const pcm = held.slice(0, whole);
    held = held.slice(whole);
    return [{ pcm, sampleRate }];
  };
  return stream.pipe(
    Stream.flatMap((bytes) => {
      const joined = new Uint8Array(held.byteLength + bytes.byteLength);
      joined.set(held);
      joined.set(bytes, held.byteLength);
      held = joined;
      return Stream.fromIterable(release(false));
    }),
    Stream.concat(Stream.suspend(() => Stream.fromIterable(release(true)))),
  );
};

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
    readonly prepareLocalSpeech: Effect.Effect<void>;
    readonly localTranscribe: (
      input: VoiceLocalTranscribeInput,
    ) => Effect.Effect<VoiceLocalTranscribeAnswer, VoiceConversationError>;
    /** What whoever is speaking said, to find a "stop" in. Never for the Director or a client. */
    readonly wordsOfAnyone: (
      input: VoiceLocalTranscribeInput,
    ) => Effect.Effect<string, VoiceConversationError>;
    readonly localSpeak: (
      input: VoiceLocalSpeakInput,
    ) => Effect.Effect<VoiceLocalSpeakAnswer, VoiceConversationError>;
    /** Mono 16-bit speech as the local service makes it. Stopping early stops the service. */
    readonly streamSpeech: (
      input: Pick<VoiceLocalSpeakInput, "text" | "voice" | "speed" | "reply">,
    ) => Stream.Stream<
      { readonly pcm: Uint8Array; readonly sampleRate: number },
      VoiceConversationError
    >;
  }
>()("t3/voice/VoiceConversation") {}

const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const lock = yield* VoiceLock.VoiceLock;
  const client = yield* HttpClient.HttpClient;
  // Keep the abort signal alive through body reads and release unread bodies on exit.
  const localClient = client.pipe(HttpClient.withScope, HttpClient.filterStatusOk);
  const executeLocal = (request: HttpClientRequest.HttpClientRequest) =>
    localClient
      .execute(request)
      .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }));
  const settingsOpt = yield* Effect.serviceOption(ServerSettingsService);
  const providersOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const agentsOpt = yield* Effect.serviceOption(AgentWorkspace.AgentWorkspace);
  const ownNames = yield* readOwnNames;
  let cachedLocalHealth: { speaking: boolean; listening: boolean; checkedAtMs: number } | null =
    null;
  const read = secrets
    .get(SECRET)
    .pipe(Effect.mapError(() => new VoiceConversationError({ reason: "storage" })));
  const elevenRead = secrets
    .get(ELEVEN_SECRET)
    .pipe(Effect.mapError(() => new VoiceConversationError({ reason: "storage" })));
  const geminiRead = secrets
    .get(GEMINI_SECRET)
    .pipe(Effect.mapError(() => new VoiceConversationError({ reason: "storage" })));
  /** The natural voice for a named Director reply, or null for the voice that was asked for. */
  const naturalVoice = (reply: string | undefined) =>
    reply === undefined || Option.isNone(settingsOpt)
      ? Effect.succeed(null)
      : settingsOpt.value.getSettings.pipe(
          Effect.map(({ director2 }) =>
            director2.voiceDirectorNaturalVoice
              ? {
                  url: naturalTtsUrl(),
                  body: { model: NATURAL_TTS_MODEL, voice: NATURAL_TTS_VOICE, reply },
                }
              : null,
          ),
          Effect.orElseSucceed(() => null),
        );
  const loadSttVocabulary = Effect.all(
    {
      settings: Option.isSome(settingsOpt)
        ? settingsOpt.value.getSettings.pipe(Effect.orElseSucceed(() => null))
        : Effect.succeed(null),
      providers: Option.isSome(providersOpt)
        ? providersOpt.value.getProviders.pipe(Effect.orElseSucceed(() => []))
        : Effect.succeed([]),
      agentNames: Option.isSome(agentsOpt)
        ? agentsOpt.value.list.pipe(
            Effect.map((entries) =>
              entries.filter((entry) => !entry.archivedAt).map((entry) => entry.profile.name),
            ),
            Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
          )
        : Effect.succeed([]),
      own: ownNames,
    },
    { concurrency: 3 },
  ).pipe(
    Effect.map(({ own, ...rest }) =>
      buildVoiceSttVocabulary({
        ...rest,
        appNames: connectedAppNames(rest.settings),
        otherNames: own.spoken,
        projectNames: own.projects,
        threadTitles: own.threads,
      }),
    ),
  );

  // Health checks don't load Whisper. Prime it with 200 ms of silence while the
  // greeting plays. Never send a synthetic request to a configured third party.
  let lastLocalRecognition = -Infinity;
  const prepareLocalSpeech = Effect.gen(function* () {
    // Read while the greeting plays, so the first words are heard with the names in mind.
    yield* ownNames;
    if (readLocalVoiceConfig()?.sttUrl !== DEFAULT_LOCAL_STT_URL) return;
    const now = yield* Clock.currentTimeMillis;
    if (now - lastLocalRecognition < 120_000) return;
    lastLocalRecognition = now;
    const wav = encodePcm16ToWav(new Uint8Array(6400), 16000);
    const form = new FormData();
    form.append(
      "file",
      new Blob([wav.buffer as ArrayBuffer], { type: "audio/wav" }),
      "silence.wav",
    );
    form.append("language", "en");
    form.append("vad_filter", "true");
    const request = HttpClientRequest.post(`${DEFAULT_LOCAL_STT_URL}/v1/audio/transcriptions`).pipe(
      HttpClientRequest.bodyFormData(form),
    );
    yield* executeLocal(request).pipe(
      Effect.flatMap((response) => response.arrayBuffer),
      Effect.scoped,
      Effect.timeout("12 seconds"),
      Effect.ignore,
      Effect.forkIn(scope),
    );
  });
  const probeEndpoint = (url: string) =>
    executeLocal(HttpClientRequest.get(url)).pipe(
      // The speech gateway stays up while every model that can hear is down, and says so here.
      Effect.map((response) => response.headers["x-listening-model"] !== "none"),
      Effect.scoped,
      Effect.timeout("1500 millis"),
      Effect.catch(() => Effect.succeed(false)),
      // One slow answer must not hand a whole call over to the computer's own hearing or voice.
      Effect.repeat({ times: 1, until: (reachable) => reachable }),
    );
  /** Each half by itself, since a computer can speak or listen for a server that cannot. */
  const checkLocalHealth = Effect.gen(function* () {
    const config = readLocalVoiceConfig();
    if (!config) return { speaking: false, listening: false };
    const nowMs = yield* Clock.currentTimeMillis;
    if (cachedLocalHealth && nowMs - cachedLocalHealth.checkedAtMs < LOCAL_HEALTH_CACHE_MS) {
      return cachedLocalHealth;
    }
    const [speaking, listening] = yield* Effect.all(
      [probeEndpoint(`${config.ttsUrl}/health`), probeEndpoint(`${config.sttUrl}/health`)],
      { concurrency: 2 },
    );
    cachedLocalHealth = { speaking, listening, checkedAtMs: nowMs };
    return cachedLocalHealth;
  });
  const status = Effect.gen(function* () {
    const local = yield* checkLocalHealth;
    return {
      configured: Option.isSome(yield* read),
      elevenLabsConfigured: Option.isSome(yield* elevenRead),
      geminiConfigured: Option.isSome(yield* geminiRead),
      localConfigured: local.speaking && local.listening,
      localSpeaking: local.speaking,
      localListening: local.listening,
    };
  });
  /** With `anyone`, whoever speaks is written down and nothing about their voice is kept. */
  const localTranscribe = Effect.fn("VoiceConversation.localTranscribe")(function* (
    input: VoiceLocalTranscribeInput,
    whose?: "anyone",
  ) {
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
    const since = yield* Clock.currentTimeMillis;
    return yield* Effect.gen(function* () {
      if (config.sttUrl === DEFAULT_LOCAL_STT_URL)
        lastLocalRecognition = yield* Clock.currentTimeMillis;
      const vocab = yield* loadSttVocabulary;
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
      form.append("vad_filter", "true");
      if (vocab.prompt) {
        form.append("prompt", vocab.prompt);
      }
      const voiceprint = whose === "anyone" ? {} : yield* lock.headers(config.sttUrl, "anyway");
      const transcribe = (sent: Readonly<Record<string, string>>) =>
        executeLocal(
          HttpClientRequest.post(`${config.sttUrl}/v1/audio/transcriptions`).pipe(
            HttpClientRequest.bodyFormData(form),
            HttpClientRequest.setHeaders(sent),
          ),
        ).pipe(
          Effect.flatMap((response) => response.json),
          Effect.flatMap(decodeLocalTranscription),
        );
      const pcm =
        mimeType === "audio/pcm" && (input.sampleRate ?? CLIP_RATE) === CLIP_RATE
          ? rawBytes
          : undefined;
      const first = yield* transcribe(voiceprint);
      const anyone = yield* lock.heard(voiceprint, first, { pcm });
      const parsed = anyone ? yield* transcribe({}) : first;
      const heard = VoiceLock.isVoiceSpeaker(parsed.speaker)
        ? {
            speaker: parsed.speaker,
            ...(parsed.clear === undefined ? {} : { clear: parsed.clear }),
          }
        : {};
      // A truncated command may have lost a trailing cancellation.
      const cleaned = parsed.text.trim();
      if (
        !cleaned ||
        cleaned.length > 4000 ||
        /^[\s.,!?…-]+$/.test(cleaned) ||
        /^\[[^\]]*\]$/.test(cleaned) ||
        /^\([^)]*\)$/.test(cleaned)
      ) {
        return { text: "", ...heard };
      }
      const corrected = correctVoiceTranscript(cleaned, vocab);
      const learnable = voiceprint["x-voiceprint"] === undefined || first.speaker === "unchecked";
      if (whose === undefined) {
        if (pcm && learnable) yield* lock.offer({ pcm, text: corrected });
        yield* lock.noteWords(voiceprint, {
          text: corrected,
          speaker: first.speaker,
          clear: first.clear,
          score: first.score,
          ending: first.ending,
          lowest: first.lowest,
          tooLong: first.too_long,
          audio: NodeCrypto.createHash("sha256").update(rawBytes).digest("hex"),
          since,
        });
      }
      return { text: corrected.length <= 4000 ? corrected : "", ...heard };
    }).pipe(
      Effect.scoped,
      Effect.timeout("25 seconds"),
      Effect.mapError(() => new VoiceConversationError({ reason: "provider" })),
    );
  });

  return VoiceConversation.of({
    status,
    prepareLocalSpeech,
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
      if (input.target === "director")
        return yield* new VoiceConversationError({ reason: "not_configured" });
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
              instructions: `You are the conversational voice of the CodeWrench agent named ${name}. Speak naturally and briefly. Delegate project questions, requests to do work, and corrections to the backend agent. Keep talking while it works. Never claim work succeeded or was cancelled until backend confirmation. Interrupting speech does not cancel work. Existing permissions and approval requests remain in CodeWrench. Ask when a transcript is ambiguous.`,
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
    localTranscribe: (input) => localTranscribe(input),
    wordsOfAnyone: (input) => localTranscribe(input, "anyone").pipe(Effect.map(({ text }) => text)),
    localSpeak: Effect.fn(function* (input) {
      const config = readLocalVoiceConfig();
      if (!config) return yield* new VoiceConversationError({ reason: "not_configured" });
      const text = input.text.trim();
      if (!text || text.length > 2400)
        return yield* new VoiceConversationError({ reason: "invalid_input" });
      const voice = input.voice?.trim() || config.ttsVoice;
      const wantsWav = input.format === "wav";
      const natural = yield* naturalVoice(input.reply);
      return yield* Effect.gen(function* () {
        const request = yield* HttpClientRequest.post(
          `${natural?.url ?? config.ttsUrl}/v1/audio/speech`,
        ).pipe(
          HttpClientRequest.bodyJson({
            input: text,
            ...(natural?.body ?? { model: config.ttsModel, voice }),
            response_format: "pcm",
            ...(input.speed !== undefined ? { speed: input.speed } : {}),
          }),
        );
        const response = yield* executeLocal(request);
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
        Effect.scoped,
        Effect.timeout("25 seconds"),
        Effect.mapError((cause) => speechFailure(cause, natural !== null)),
      );
    }),
    streamSpeech: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const config = readLocalVoiceConfig();
          if (!config) return yield* new VoiceConversationError({ reason: "not_configured" });
          const text = input.text.trim();
          const natural = yield* naturalVoice(input.reply);
          if (!text || (!natural && text.length > 2400))
            return yield* new VoiceConversationError({ reason: "invalid_input" });
          const speak = (piece: string) =>
            Effect.gen(function* () {
              const request = yield* HttpClientRequest.post(
                `${natural?.url ?? config.ttsUrl}/v1/audio/speech`,
              ).pipe(
                HttpClientRequest.bodyJson({
                  input: piece,
                  ...(natural?.body ?? {
                    model: config.ttsModel,
                    voice: input.voice?.trim() || config.ttsVoice,
                  }),
                  response_format: "pcm",
                  stream: true,
                  ...(input.speed !== undefined ? { speed: input.speed } : {}),
                }),
              );
              const response = yield* executeLocal(request).pipe(Effect.timeout("8 seconds"));
              return joinPcm(response.stream, speechSampleRate(response.headers));
            }).pipe(Effect.mapError((cause) => speechFailure(cause, natural !== null)));
          if (!natural) return yield* speak(text);
          return Stream.fromIterable(speakablePieces(text, NATURAL_TTS_CHARACTERS)).pipe(
            Stream.flatMap((piece) => Stream.unwrap(speak(piece))),
          );
        }),
      ).pipe(
        Stream.mapError((error) =>
          isVoiceConversationError(error)
            ? error
            : new VoiceConversationError({ reason: "provider" }),
        ),
      ),
  });
});
export const layer = Layer.effect(VoiceConversation, make);
