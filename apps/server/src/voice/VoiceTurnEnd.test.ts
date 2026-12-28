import { assert, describe, it } from "@effect/vitest";
import type { VoiceLocalTranscribeInput } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";

import { ServerSettingsService } from "../serverSettings.ts";
import * as VoiceConversation from "./VoiceConversation.ts";
import * as VoiceLock from "./VoiceLock.ts";
import * as VoiceTurnEnd from "./VoiceTurnEnd.ts";

const HEARD = "What is blocked right now?";
const audio = (seconds = 1): VoiceLocalTranscribeInput => ({
  audioBase64: Buffer.alloc(16_000 * 2 * seconds).toString("base64"),
  mimeType: "audio/pcm",
  sampleRate: 16_000,
});

const setup = (
  options: {
    text?: string;
    on?: boolean;
    url?: string;
    model?: Effect.Effect<Response>;
    /** Whose voice the transcription heard, with a voice enrolled. */
    speaker?: "owner" | "other";
    clear?: boolean;
    /** What was said, whoever said it. */
    anyone?: string;
  } = {},
) => {
  const again: number[] = [];
  const requests: { url: string; bytes: number }[] = [];
  const voiceprints: (string | undefined)[] = [];
  const http = HttpClient.make((request) => {
    voiceprints.push(request.headers["x-voiceprint"]);
    requests.push({
      url: request.url,
      bytes: request.body._tag === "Uint8Array" ? request.body.body.byteLength : 0,
    });
    return (options.model ?? Effect.succeed(Response.json({ probability: 0.93 }))).pipe(
      Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
    );
  });
  const layer = VoiceTurnEnd.layer.pipe(
    Layer.provide(
      Layer.succeed(VoiceConversation.VoiceConversation, {
        localTranscribe: () =>
          Effect.succeed({
            text: options.text ?? HEARD,
            ...(options.speaker ? { speaker: options.speaker } : {}),
            ...(options.clear === undefined ? {} : { clear: options.clear }),
          }),
        wordsOfAnyone: (input: VoiceLocalTranscribeInput) =>
          Effect.sync(() => {
            again.push(input.audioBase64.length);
            return options.anyone ?? "";
          }),
      } as unknown as VoiceConversation.VoiceConversation["Service"]),
    ),
    Layer.provide(
      Layer.succeed(VoiceLock.VoiceLock, {
        status: Effect.die("unexpected"),
        change: () => Effect.die("unexpected"),
        headers: () =>
          Effect.succeed(
            options.speaker ? { "x-voiceprint": "test-print" } : ({} as Record<string, string>),
          ),
        heard: () => Effect.succeed(false),
        noteWords: () => Effect.void,
        whoSaid: () => Effect.succeed({ by: "unknown", recording: null, used: false }),
        useWords: () => Effect.void,
        offer: () => Effect.void,
        callStarted: () => Effect.void,
        callSeen: () => Effect.void,
        callEnded: () => Effect.void,
        recordingOf: () => Effect.succeed(null),
        learnFrom: () => Effect.void,
        learnAgain: Effect.void,
        takeNews: Effect.succeed(false),
      }),
    ),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: { CODEWRENCH_LOCAL_TURN_URL: options.url ?? "http://127.0.0.1:8890/" },
        }),
      ),
    ),
    Layer.provide(
      ServerSettingsService.layerTest({
        director2: { voiceDirectorConversation: options.on ?? true },
      }),
    ),
  );
  const listen = (input = audio()) =>
    Effect.gen(function* () {
      return yield* (yield* VoiceTurnEnd.VoiceTurnEnd).listen(input);
    }).pipe(Effect.provide(layer));
  return { requests, voiceprints, again, listen };
};

describe("VoiceTurnEnd", () => {
  it.effect("ends the turn early when the model hears a finished sentence", () =>
    Effect.gen(function* () {
      const { listen, requests } = setup();
      assert.deepEqual(yield* listen(audio(20)), {
        text: HEARD,
        scored: true,
        complete: true,
        silenceMs: 350,
      });
      // The model only takes the last eight seconds.
      assert.deepEqual(requests, [
        { url: "http://127.0.0.1:8890/v1/turn-end", bytes: 16_000 * 2 * 8 },
      ]);
    }),
  );

  it.effect("keeps listening when the voice or the words say there is more", () =>
    Effect.gen(function* () {
      const trailing = yield* setup({
        model: Effect.succeed(Response.json({ probability: 0.1 })),
      }).listen();
      assert.include(trailing, { scored: true, complete: false, silenceMs: 1800 });
      const unfinished = yield* setup({ text: "Tell me about the" }).listen();
      assert.include(unfinished, { scored: true, complete: false, silenceMs: 1800 });
    }),
  );

  it.effect("falls back to the timer when the model is missing, broken or answers nonsense", () =>
    Effect.gen(function* () {
      const timer = { text: HEARD, scored: false, complete: false, silenceMs: 1000 };
      for (const model of [
        Effect.succeed(new Response("down", { status: 503 })),
        Effect.succeed(Response.json({ probability: 7 })),
        Effect.succeed(new Response("not json")),
      ])
        assert.deepEqual(yield* setup({ model }).listen(), timer);
      for (const url of ["", "http://turn.example.com:8890", "http://127.0.0.1.example.com"]) {
        const { listen, requests } = setup({ url });
        assert.deepEqual(yield* listen(), timer, url);
        assert.isEmpty(requests, url);
      }
    }),
  );

  it.effect("does not wait for a slow model", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const { listen } = setup({
        model: Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const answer = yield* listen().pipe(Effect.forkChild);
      yield* Deferred.await(asked);
      yield* TestClock.adjust("250 millis");
      assert.include(yield* Fiber.join(answer), { scored: false, silenceMs: 1000 });
    }),
  );

  it.effect("says how long the enrolled person has been quiet, whoever has talked since", () =>
    Effect.gen(function* () {
      const talking = setup({
        speaker: "owner",
        model: Effect.succeed(
          Response.json({ probability: 0.93, speaker: "owner", quiet_ms: 1400 }),
        ),
      });
      assert.deepEqual(yield* talking.listen(), {
        text: HEARD,
        scored: true,
        complete: true,
        silenceMs: 350,
        speaker: "owner",
        clear: false,
        quietMs: 1400,
      });
      assert.deepEqual(talking.voiceprints, ["test-print"]);
      assert.deepEqual((yield* setup().listen()).speaker, undefined);

      // Only somebody else in the last eight seconds: the person was done before that.
      const television = Response.json({ probability: 0.02, speaker: "other" });
      const before = yield* setup({
        speaker: "owner",
        model: Effect.sync(() => television.clone()),
      }).listen(audio(20));
      assert.deepEqual(before, {
        text: HEARD,
        scored: false,
        complete: false,
        silenceMs: 1000,
        speaker: "owner",
        clear: false,
        quietMs: 8000,
      });
      const never = yield* setup({
        speaker: "other",
        text: "",
        model: Effect.sync(() => television.clone()),
      }).listen();
      assert.deepEqual(never, {
        text: "",
        scored: false,
        complete: false,
        silenceMs: 1000,
        speaker: "other",
      });
    }),
  );

  it.effect("says whether it was clearly the enrolled person", () =>
    Effect.gen(function* () {
      const ending = (clear: boolean) =>
        Effect.sync(() =>
          Response.json({ probability: 0.93, speaker: "owner", clear, quiet_ms: 0 }),
        );
      const heard = (options: Parameters<typeof setup>[0]) => setup(options).listen();
      // The transcription heard all of it, the model only the end.
      const whole = yield* heard({ speaker: "owner", clear: true, model: ending(false) });
      assert.include(whole, { speaker: "owner", clear: true });
      const weak = yield* heard({ speaker: "owner", clear: false, model: ending(true) });
      assert.include(weak, { speaker: "owner", clear: false });
      assert.include(yield* heard({ model: ending(true) }), { speaker: "owner", clear: true });
      assert.notProperty(yield* heard({ speaker: "other", text: "" }), "clear");
    }),
  );

  it.effect('tells of a short "stop" from anybody, and passes on no words of theirs', () =>
    Effect.gen(function* () {
      const other = (anyone: string) => setup({ speaker: "other", text: "", anyone });
      for (const words of ["Stop.", "Hold on.", "Never mind."])
        assert.include(yield* other(words).listen(), { text: "", speaker: "other", stop: true });
      for (const words of ["Yes, confirm.", "Delete it.", "Stop the deploy."]) {
        const answer = yield* other(words).listen();
        assert.include(answer, { text: "", speaker: "other" });
        assert.notProperty(answer, "stop");
      }
      // More than a "stop" takes is not listened to twice, and neither are the person's own words.
      const long = other("Stop.");
      assert.notProperty(yield* long.listen(audio(3)), "stop");
      const own = setup({ speaker: "owner" });
      assert.include(yield* own.listen(), { text: HEARD });
      assert.isEmpty([...long.again, ...own.again]);
    }),
  );

  it.effect("gives a comparison of voices longer to answer", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const { listen } = setup({
        speaker: "owner",
        model: Deferred.succeed(asked, undefined).pipe(
          Effect.andThen(Effect.sleep("400 millis")),
          Effect.as(Response.json({ probability: 0.93, speaker: "owner", quiet_ms: 0 })),
        ),
      });
      const answer = yield* listen().pipe(Effect.forkChild);
      yield* Deferred.await(asked);
      yield* TestClock.adjust("400 millis");
      assert.include(yield* Fiber.join(answer), { scored: true, quietMs: 0 });
    }),
  );

  it.effect("is refused while Natural Conversation is off", () =>
    Effect.gen(function* () {
      const { listen, requests } = setup({ on: false });
      assert.include(yield* listen().pipe(Effect.flip), { reason: "disabled" });
      assert.isEmpty(requests);
    }),
  );
});
