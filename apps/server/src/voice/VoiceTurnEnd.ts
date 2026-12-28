import {
  VoiceConversationError,
  type VoiceLocalTranscribeInput,
  type VoiceTurnEndAnswer,
} from "@t3tools/contracts";
import { asksToStop, soundsUnfinished } from "@t3tools/shared/spokenTurn";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientRequest from "effect/unstable/http/HttpClientRequest";

import { ServerSettingsService } from "../serverSettings.ts";
import * as VoiceConversation from "./VoiceConversation.ts";
import * as VoiceLock from "./VoiceLock.ts";

const LOOPBACK_URL = /^https?:\/\/(?:127\.0\.0\.1|\[::1\]|localhost)(?::\d{1,5})?$/iu;
/** The model listens to the last eight seconds, at 16 kHz. */
const MODEL_RATE = 16_000;
const MODEL_BYTES = MODEL_RATE * 2 * 8;
const SCORE_WAIT = "250 millis";
/** Comparing the voice first takes up to 0.15 s more. */
const SPEAKER_WAIT = "500 millis";
const FINISHED = 0.5;

/**
 * A "stop" is shorter than this. More of somebody else's voice than this is not listened to again:
 * a television would keep the service busy, and the client only ever keeps the end of it.
 */
const STOP_BYTES = MODEL_RATE * 2 * 1.9;

/** Silence, from the last sound, that ends the turn. */
const SILENCE = { finished: 350, unsure: 1000, unfinished: 1800 } as const;

const decodeScore = Schema.decodeUnknownEffect(
  Schema.Struct({
    probability: Schema.Number.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(1),
    ),
    speaker: Schema.optional(Schema.String),
    clear: Schema.optional(Schema.Boolean),
    quiet_ms: Schema.optional(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
);
type Score = Effect.Success<ReturnType<typeof decodeScore>>;

export class VoiceTurnEnd extends Context.Service<
  VoiceTurnEnd,
  {
    /**
     * Listens to what the person said so far during a pause. It only advises the client: nothing
     * here reaches the Director, so an early transcript can never start or approve anything. The one
     * thing it may do is end a computer command ("stop"), in `VoiceComputer.hearEarly`.
     */
    readonly listen: (
      input: VoiceLocalTranscribeInput,
    ) => Effect.Effect<VoiceTurnEndAnswer, VoiceConversationError>;
  }
>()("t3/voice/VoiceTurnEnd") {}

const make = Effect.gen(function* () {
  const voice = yield* VoiceConversation.VoiceConversation;
  const lock = yield* VoiceLock.VoiceLock;
  const settings = yield* ServerSettingsService;
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.withScope,
    HttpClient.filterStatusOk,
  );
  const configured = yield* Config.String("CODEWRENCH_LOCAL_TURN_URL").pipe(Config.option);
  const modelUrl = configured.pipe(
    Option.map((url) => url.trim().replace(/\/+$/, "")),
    Option.filter((url) => url !== ""),
  );
  const loopbackUrl = Option.filter(modelUrl, (url) => LOOPBACK_URL.test(url));
  if (Option.isSome(modelUrl) && Option.isNone(loopbackUrl))
    yield* Effect.logWarning("CODEWRENCH_LOCAL_TURN_URL is not a loopback address; not used");

  const score = Effect.fnUntraced(function* (
    input: VoiceLocalTranscribeInput,
  ): Effect.fn.Return<Option.Option<Score>> {
    const pcm = (input.mimeType ?? "audio/pcm") === "audio/pcm";
    if (Option.isNone(loopbackUrl) || !pcm || (input.sampleRate ?? MODEL_RATE) !== MODEL_RATE)
      return Option.none();
    const bytes = Buffer.from(input.audioBase64, "base64");
    const whole = bytes.subarray(0, bytes.byteLength - (bytes.byteLength % 2));
    const voiceprint = yield* lock.headers(loopbackUrl.value);
    const request = HttpClientRequest.post(`${loopbackUrl.value}/v1/turn-end`).pipe(
      HttpClientRequest.bodyUint8Array(
        new Uint8Array(whole.subarray(Math.max(0, whole.byteLength - MODEL_BYTES))),
        "application/octet-stream",
      ),
      HttpClientRequest.setHeaders(voiceprint),
    );
    return yield* client.execute(request).pipe(
      Effect.flatMap((response) => response.json),
      Effect.flatMap(decodeScore),
      Effect.tap((found) => lock.heard(voiceprint, found)),
      Effect.scoped,
      Effect.timeout("x-voiceprint" in voiceprint ? SPEAKER_WAIT : SCORE_WAIT),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.option,
    );
  });

  const listen = Effect.fn("VoiceTurnEnd.listen")(function* (input: VoiceLocalTranscribeInput) {
    const { director2 } = yield* settings.getSettings.pipe(
      Effect.mapError(() => new VoiceConversationError({ reason: "storage" })),
    );
    if (!director2.voiceDirectorConversation)
      return yield* new VoiceConversationError({ reason: "disabled" });
    const [heard, scored] = yield* Effect.all([voice.localTranscribe(input), score(input)], {
      concurrency: 2,
    });
    const lately = Option.getOrUndefined(scored);
    // The model hears the end only, so someone else may be all it heard. How finished they sound
    // says nothing about the enrolled person, who has then been quiet for all of it.
    const elsewhere = lately?.speaker === "other" || lately?.speaker === "none";
    const speaker = heard.speaker ?? lately?.speaker;
    // What anybody else says is left out. That they asked for quiet is told apart from the words,
    // because a client may take any words for the enrolled person's.
    const others =
      heard.text.trim() === "" &&
      (speaker === "other" || speaker === "none") &&
      Buffer.byteLength(input.audioBase64, "base64") <=
        (STOP_BYTES * (input.sampleRate ?? MODEL_RATE)) / MODEL_RATE
        ? yield* voice.wordsOfAnyone(input).pipe(Effect.orElseSucceed(() => ""))
        : "";
    const { text } = heard;
    const quietMs = !elsewhere
      ? lately?.quiet_ms
      : speaker === "owner"
        ? Math.min(MODEL_BYTES, Buffer.byteLength(input.audioBase64, "base64")) /
          ((MODEL_RATE * 2) / 1000)
        : undefined;
    const probability = elsewhere ? undefined : lately?.probability;
    const unfinished = soundsUnfinished(text);
    const finished = probability !== undefined && probability > FINISHED;
    const complete = finished && !unfinished && text !== "";
    return {
      text,
      scored: probability !== undefined,
      complete,
      silenceMs: complete
        ? SILENCE.finished
        : unfinished || (probability !== undefined && !finished)
          ? SILENCE.unfinished
          : SILENCE.unsure,
      ...(VoiceLock.isVoiceSpeaker(speaker) ? { speaker } : {}),
      ...(speaker === "owner" ? { clear: (heard.speaker ? heard : lately)?.clear === true } : {}),
      ...(quietMs === undefined ? {} : { quietMs }),
      ...(asksToStop(others) ? { stop: true } : {}),
    };
  });

  return VoiceTurnEnd.of({ listen });
});

export const layer = Layer.effect(VoiceTurnEnd, make);
