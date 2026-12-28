import { describe, expect, it } from "@effect/vitest";
import { afterEach, beforeEach, vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/unstable/http";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as VoiceConversation from "./VoiceConversation.ts";
import { encodePcm16ToWav } from "./localVoice.ts";
import * as VoiceLock from "./VoiceLock.ts";

const conversationLayer = VoiceConversation.layer.pipe(Layer.provide(VoiceLock.layer));

function setup(status = 201, eleven = false) {
  const values = new Map<string, Uint8Array>();
  const urls: string[] = [];
  const instructions: string[] = [];
  let calls = 0;
  const secrets = Layer.succeed(ServerSecretStore.ServerSecretStore, {
    get: (key) => Effect.sync(() => Option.fromNullishOr(values.get(key))),
    set: (key, value) =>
      Effect.sync(() => {
        values.set(key, value);
      }),
    remove: (key) =>
      Effect.sync(() => {
        values.delete(key);
      }),
    create: () => Effect.die("unexpected"),
    getOrCreateRandom: () => Effect.die("unexpected"),
  });
  const http = HttpClient.make((request) => {
    if (request.url.endsWith("/health")) {
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response("down", { status: 503 })),
      );
    }
    calls++;
    urls.push(request.url);
    if (eleven) {
      expect(request.url).toMatch(
        /^https:\/\/api\.elevenlabs\.io\/v1\/single-use-token\/(realtime_scribe|ttd_websocket)$/,
      );
      expect(request.headers["xi-api-key"]).toBe("eleven-secret");
      expect(request.headers.authorization).toBeUndefined();
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ token: "single-use", secret: "never-return" }, { status }),
        ),
      );
    }
    expect(request.url).toBe("https://api.openai.com/v1/live/sessions");
    expect(request.headers.authorization).toBe("Bearer test-secret");
    if (request.body._tag === "Uint8Array") {
      const body = JSON.parse(new TextDecoder().decode(request.body.body));
      expect(body.session.model).toBe("gpt-live-1");
      expect(body.session.store).toBe(false);
      expect(body.session.delegation).toEqual({ type: "client" });
      expect(body.transport).toEqual({ type: "webrtc", sdp: "offer" });
      instructions.push(body.session.instructions);
    }
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json(
          {
            session: { id: "live_test" },
            transport: { sdp: "answer" },
            secret: "never-return",
          },
          { status },
        ),
      ),
    );
  });
  const layer = conversationLayer.pipe(
    Layer.provide(secrets),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
  );
  return { layer, secrets, calls: () => calls, urls, instructions };
}

function localLayer(fetch: typeof globalThis.fetch, natural?: boolean) {
  return conversationLayer.pipe(
    natural === undefined
      ? (layer) => layer
      : Layer.provide(
          ServerSettingsService.layerTest({ director2: { voiceDirectorNaturalVoice: natural } }),
        ),
    Layer.provide(setup().secrets),
    Layer.provide(
      FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))),
    ),
  );
}

describe("VoiceConversation", () => {
  beforeEach(() => {
    for (const name of ["DISABLED", "TTS_URL", "STT_URL", "TTS_MODEL", "NAME"]) {
      vi.stubEnv(`CODEWRENCH_LOCAL_VOICE_${name}`, undefined);
    }
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.effect("blocks redirects on both health probes, warmup, STT and TTS", () => {
    const primed = Deferred.makeUnsafe<void>();
    const requests: RequestInit[] = [];
    const layer = localLayer((_url, init) => {
      requests.push(init!);
      if (init?.body instanceof FormData) Deferred.doneUnsafe(primed, Effect.void);
      return Promise.resolve(Response.redirect("https://example.invalid/", 307));
    });
    return Effect.gen(function* () {
      const voice = yield* VoiceConversation.VoiceConversation;
      expect((yield* voice.status).localConfigured).toBe(false);
      yield* voice.prepareLocalSpeech;
      yield* Deferred.await(primed);
      expect((yield* voice.localTranscribe({ audioBase64: "AAAA" }).pipe(Effect.flip)).reason).toBe(
        "provider",
      );
      expect((yield* voice.localSpeak({ text: "Hello" }).pipe(Effect.flip)).reason).toBe(
        "provider",
      );
      // Each health probe asks twice before it calls a service unreachable.
      expect(requests.map((request) => request.redirect)).toEqual(Array(7).fill("error"));
      expect(requests.every((request) => request.signal?.aborted)).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("never returns the command prefix of an oversized local transcript", () => {
    const layer = localLayer(async () =>
      Response.json({ text: "Director, confirm".padEnd(4000) + "do not do that" }),
    );
    return Effect.gen(function* () {
      const voice = yield* VoiceConversation.VoiceConversation;
      expect(yield* voice.localTranscribe({ audioBase64: "AAAA" })).toEqual({ text: "" });
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    "http://192.0.2.20:8300",
    "http://[fd00::20]:8300",
    "https://speech.example.com",
    "http://127.0.0.1.example.com",
  ])("never sends a recording, or the names it may hold, to %s", (url) => {
    vi.stubEnv("CODEWRENCH_LOCAL_VOICE_STT_URL", url);
    let requests = 0;
    const layer = localLayer(async () => {
      requests++;
      return Response.json({ text: "hello" });
    });
    return Effect.gen(function* () {
      const voice = yield* VoiceConversation.VoiceConversation;
      const failed = yield* voice.localTranscribe({ audioBase64: "AAAA" }).pipe(Effect.flip);
      expect(failed.reason).toBe("not_configured");
      yield* voice.prepareLocalSpeech.pipe(Effect.ignore);
      expect(requests).toBe(0);
    }).pipe(Effect.provide(layer));
  });

  const operations = ["TTS", "STT", "warmup"] as const;
  const localRequest = (
    voice: VoiceConversation.VoiceConversation["Service"],
    operation: (typeof operations)[number],
  ) => {
    switch (operation) {
      case "warmup":
        return voice.prepareLocalSpeech;
      case "TTS":
        return voice.localSpeak({ text: "Hello" }).pipe(Effect.asVoid);
      case "STT":
        return voice.localTranscribe({ audioBase64: "AAAA" }).pipe(Effect.asVoid);
    }
  };

  it.effect.each(operations)("aborts a stalled %s response body at its deadline", (operation) => {
    const reading = Deferred.makeUnsafe<AbortSignal>();
    const layer = localLayer((_url, init) =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull() {
                Deferred.doneUnsafe(reading, Effect.succeed(init!.signal!));
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      ),
    );
    return Effect.gen(function* () {
      const voice = yield* VoiceConversation.VoiceConversation;
      const fiber = yield* localRequest(voice, operation).pipe(Effect.forkChild);
      const signal = yield* Deferred.await(reading);
      expect(signal.aborted).toBe(false);
      yield* TestClock.adjust(operation === "warmup" ? "12 seconds" : "25 seconds");
      expect(signal.aborted).toBe(true);
      if (operation !== "warmup")
        expect((yield* Fiber.join(fiber).pipe(Effect.flip)).reason).toBe("provider");
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(operations)("propagates %s cancellation to the pending fetch", (operation) => {
    const started = Deferred.makeUnsafe<AbortSignal>();
    const layer = localLayer((_url, init) => {
      Deferred.doneUnsafe(started, Effect.succeed(init!.signal!));
      return new Promise<Response>(() => {});
    });
    return Effect.gen(function* () {
      const voice = yield* VoiceConversation.VoiceConversation;
      const fiber = yield* localRequest(voice, operation).pipe(Effect.forkChild);
      const signal = yield* Deferred.await(started);
      expect(signal.aborted).toBe(false);
      // Warmup belongs to the service scope so the greeting can return immediately.
      if (operation !== "warmup") {
        yield* Fiber.interrupt(fiber);
        expect(signal.aborted).toBe(true);
      }
      return signal;
    }).pipe(
      Effect.provide(layer),
      Effect.map((signal) => expect(signal.aborted).toBe(true)),
    );
  });

  it.effect(
    "primes loopback once without waiting for a stalled recognition and backs off after real audio",
    () => {
      const requests: FormData[] = [];
      let timedOut = false;
      const http = HttpClient.make((request) => {
        if (request.body._tag !== "FormData") return Effect.die("expected a form");
        const form = request.body.formData;
        requests.push(form);
        if (requests.length === 1)
          return Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                timedOut = true;
              }),
            ),
          );
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ text: "hello" })),
        );
      });
      const layer = conversationLayer.pipe(
        Layer.provide(
          Layer.succeed(ServerSecretStore.ServerSecretStore, {
            get: () => Effect.succeedNone,
            set: () => Effect.void,
            remove: () => Effect.void,
            create: () => Effect.die("unexpected"),
            getOrCreateRandom: () => Effect.die("unexpected"),
          }),
        ),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
      );
      return Effect.gen(function* () {
        const voice = yield* VoiceConversation.VoiceConversation;
        yield* Effect.all([voice.prepareLocalSpeech, voice.prepareLocalSpeech], { concurrency: 2 });
        yield* TestClock.adjust("1 second");
        expect(requests).toHaveLength(1);
        expect(requests[0]?.get("prompt")).toBeNull();
        expect(requests[0]?.get("vad_filter")).toBe("true");
        expect((requests[0]!.get("file") as File).size).toBe(6444);
        expect(timedOut).toBe(false);
        expect(yield* voice.localTranscribe({ audioBase64: "AAAA" })).toEqual({ text: "hello" });
        yield* TestClock.adjust("119 seconds");
        expect(timedOut).toBe(true);
        yield* voice.prepareLocalSpeech;
        expect(requests).toHaveLength(2);
        yield* TestClock.adjust("1 second");
        yield* voice.prepareLocalSpeech;
        yield* TestClock.adjust("1 second");
        expect(requests).toHaveLength(3);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("keeps provider keys separate and issues only single-use ElevenLabs tokens", () => {
    const s = setup(200, true);
    return Effect.gen(function* () {
      const voice = yield* VoiceConversation.VoiceConversation;
      expect((yield* voice.token("realtime_scribe").pipe(Effect.flip)).reason).toBe(
        "not_configured",
      );
      yield* voice.configure("test-secret");
      yield* voice.configure("eleven-secret", "elevenlabs");
      expect(yield* voice.status).toEqual({
        configured: true,
        elevenLabsConfigured: true,
        geminiConfigured: false,
        localConfigured: false,
        localSpeaking: false,
        localListening: false,
      });
      expect(yield* voice.token("realtime_scribe")).toEqual({ token: "single-use" });
      expect(yield* voice.token("tts_websocket")).toEqual({ token: "single-use" });
      expect(s.urls).toEqual([
        "https://api.elevenlabs.io/v1/single-use-token/realtime_scribe",
        "https://api.elevenlabs.io/v1/single-use-token/ttd_websocket",
      ]);
      yield* voice.configure("", "elevenlabs");
      expect(yield* voice.status).toEqual({
        configured: true,
        elevenLabsConfigured: false,
        geminiConfigured: false,
        localConfigured: false,
        localSpeaking: false,
        localListening: false,
      });
      expect((yield* voice.token("tts_websocket").pipe(Effect.flip)).reason).toBe("not_configured");
      expect(s.calls()).toBe(2);
    }).pipe(Effect.provide(s.layer));
  });
  it.effect("does not retry or expose ElevenLabs provider errors", () => {
    const s = setup(429, true);
    return Effect.gen(function* () {
      const voice = yield* VoiceConversation.VoiceConversation;
      yield* voice.configure("eleven-secret", "elevenlabs");
      const error = yield* voice.token("tts_websocket").pipe(Effect.flip);
      expect(error.reason).toBe("provider");
      expect(error.message).not.toContain("never-return");
      expect(s.calls()).toBe(1);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect("requires a configured API key before billing", () => {
    const s = setup();
    return Effect.gen(function* () {
      const voice = yield* VoiceConversation.VoiceConversation;
      expect(yield* voice.status).toEqual({
        configured: false,
        elevenLabsConfigured: false,
        geminiConfigured: false,
        localConfigured: false,
        localSpeaking: false,
        localListening: false,
      });
      expect(
        (yield* voice.create({ sdp: "offer", agentName: "Builder" }).pipe(Effect.flip)).reason,
      ).toBe("not_configured");
      expect(s.calls()).toBe(0);
    }).pipe(Effect.provide(s.layer));
  });
  it.effect("returns only the answer and can disconnect the stored key", () => {
    const s = setup();
    return Effect.gen(function* () {
      const voice = yield* VoiceConversation.VoiceConversation;
      yield* voice.configure("test-secret");
      expect(yield* voice.create({ sdp: "offer", agentName: "Builder" })).toEqual({
        sessionId: "live_test",
        sdp: "answer",
      });
      expect(yield* voice.configure("")).toEqual({
        configured: false,
        elevenLabsConfigured: false,
        geminiConfigured: false,
        localSpeaking: false,
        localListening: false,
        localConfigured: false,
      });
      expect(s.calls()).toBe(1);
    }).pipe(Effect.provide(s.layer));
  });
  it.effect("refuses billed Director sessions before contacting the provider", () => {
    const s = setup();
    return Effect.gen(function* () {
      const voice = yield* VoiceConversation.VoiceConversation;
      yield* voice.configure("test-secret");
      expect(
        (yield* voice
          .create({ sdp: "offer", agentName: "Chief", target: "director" })
          .pipe(Effect.flip)).reason,
      ).toBe("not_configured");
      yield* voice.create({ sdp: "offer", agentName: "Builder" });
      expect(s.instructions).toHaveLength(1);
      expect(s.instructions[0]).toContain("CodeWrench agent named Builder");
    }).pipe(Effect.provide(s.layer));
  });
  it.effect("does not retry provider errors or leak response data", () => {
    const s = setup(429);
    return Effect.gen(function* () {
      const voice = yield* VoiceConversation.VoiceConversation;
      yield* voice.configure("test-secret");
      const result = yield* voice.create({ sdp: "offer", agentName: "Builder" }).pipe(Effect.flip);
      expect(result.reason).toBe("provider");
      expect(result.message).not.toContain("never-return");
      expect(s.calls()).toBe(1);
    }).pipe(Effect.provide(s.layer));
  });
  it.effect("rejects invalid input before billing", () => {
    const s = setup();
    return Effect.gen(function* () {
      const voice = yield* VoiceConversation.VoiceConversation;
      yield* voice.configure("test-secret");
      expect(
        (yield* voice.create({ sdp: " ", agentName: "Builder" }).pipe(Effect.flip)).reason,
      ).toBe("invalid_input");
      expect(s.calls()).toBe(0);
    }).pipe(Effect.provide(s.layer));
  });

  it.effect(
    "stores Gemini API key separately and mints single-use Gemini Live ephemeral tokens",
    () => {
      const values = new Map<string, Uint8Array>();
      const secrets = Layer.succeed(ServerSecretStore.ServerSecretStore, {
        get: (key) => Effect.sync(() => Option.fromNullishOr(values.get(key))),
        set: (key, value) =>
          Effect.sync(() => {
            values.set(key, value);
          }),
        remove: (key) =>
          Effect.sync(() => {
            values.delete(key);
          }),
        create: () => Effect.die("unexpected"),
        getOrCreateRandom: () => Effect.die("unexpected"),
      });
      const http = HttpClient.make((request) => {
        if (request.url.endsWith("/health")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("down", { status: 503 })),
          );
        }
        expect(request.url).toBe("https://generativelanguage.googleapis.com/v1alpha/auth_tokens");
        expect(request.headers["x-goog-api-key"]).toBe("gemini-secret");
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ name: "auth_tokens/ephemeral-123" }, { status: 200 }),
          ),
        );
      });
      const layer = conversationLayer.pipe(
        Layer.provide(secrets),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
      );
      return Effect.gen(function* () {
        const voice = yield* VoiceConversation.VoiceConversation;
        expect((yield* voice.token("gemini_live").pipe(Effect.flip)).reason).toBe("not_configured");
        yield* voice.configure("gemini-secret", "gemini");
        expect(yield* voice.status).toEqual({
          configured: false,
          elevenLabsConfigured: false,
          geminiConfigured: true,
          localConfigured: false,
          localSpeaking: false,
          localListening: false,
        });
        const tokenResult = yield* voice.token("gemini_live");
        expect(tokenResult.token).toBe("auth_tokens/ephemeral-123");
        expect(tokenResult.endpoint).toContain("BidiGenerateContent");
        expect(tokenResult.model).toContain("gemini-2.5-flash");
        yield* voice.configure("", "gemini");
        expect((yield* voice.status).geminiConfigured).toBe(false);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("is not ready while the speech gateway is up and nothing behind it can hear", () => {
    const ready = (listening: string | null, status = 200) => {
      const http = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("OK", {
              status,
              headers: listening === null ? {} : { "X-Listening-Model": listening },
            }),
          ),
        ),
      );
      return Effect.gen(function* () {
        const voice = yield* VoiceConversation.VoiceConversation;
        return (yield* voice.status).localConfigured;
      }).pipe(
        Effect.provide(
          conversationLayer.pipe(
            Layer.provide(setup().secrets),
            Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
          ),
        ),
      );
    };
    return Effect.gen(function* () {
      expect(yield* ready("none")).toBe(false);
      expect(yield* ready("none", 503)).toBe(false);
      expect(yield* ready("whisper")).toBe(true);
      // A plain speech server says nothing about its models.
      expect(yield* ready(null)).toBe(true);
    });
  });

  it.effect.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ] as const)("reports speaking (%s) and listening (%s) each by itself", ([speaks, listens]) => {
    const http = HttpClient.make((request) => {
      const up = request.url.includes(":8880/") ? speaks : listens;
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response("OK", { status: up ? 200 : 503 })),
      );
    });
    return Effect.gen(function* () {
      const voice = yield* VoiceConversation.VoiceConversation;
      expect(yield* voice.status).toMatchObject({
        localSpeaking: speaks,
        localListening: listens,
        localConfigured: speaks && listens,
      });
    }).pipe(
      Effect.provide(
        conversationLayer.pipe(
          Layer.provide(setup().secrets),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
        ),
      ),
    );
  });

  it.effect(
    "detects healthy local Kokoro TTS + Faster-Whisper STT and proxies local voice turns",
    () => {
      const seenUrls: string[] = [];
      const secrets = Layer.succeed(ServerSecretStore.ServerSecretStore, {
        get: () => Effect.succeed(Option.none()),
        set: () => Effect.void,
        remove: () => Effect.void,
        create: () => Effect.die("unexpected"),
        getOrCreateRandom: () => Effect.die("unexpected"),
      });
      const http = HttpClient.make((request) => {
        seenUrls.push(request.url);
        if (request.url === "http://127.0.0.1:8880/health") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, Response.json({ status: "healthy" })),
          );
        }
        if (request.url === "http://127.0.0.1:11440/health") {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("OK", { status: 200 })),
          );
        }
        if (request.url === "http://127.0.0.1:11440/v1/audio/transcriptions") {
          expect(request.body._tag).toBe("FormData");
          if (request.body._tag === "FormData") {
            expect(request.body.formData.get("language")).toBe("en");
            expect(request.body.formData.get("vad_filter")).toBe("true");
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ text: "  What is blocked on the board?  " }),
            ),
          );
        }
        if (request.url === "http://127.0.0.1:8880/v1/audio/speech") {
          if (request.body._tag === "Uint8Array") {
            const payload = JSON.parse(new TextDecoder().decode(request.body.body));
            expect(payload).toEqual({
              model: "kokoro",
              input: "Two items are waiting on you.",
              voice: "af_heart",
              response_format: "pcm",
            });
          }
          // Return 5 bytes (odd) to verify server trims cleanly to even PCM16 frame length.
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(new Uint8Array([1, 2, 3, 4, 5]), {
                status: 200,
                headers: { "content-type": "audio/pcm" },
              }),
            ),
          );
        }
        return Effect.die(`unexpected url: ${request.url}`);
      });
      const layer = conversationLayer.pipe(
        Layer.provide(secrets),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
      );
      return Effect.gen(function* () {
        const voice = yield* VoiceConversation.VoiceConversation;
        expect(yield* voice.status).toEqual({
          configured: false,
          elevenLabsConfigured: false,
          geminiConfigured: false,
          localConfigured: true,
          localSpeaking: true,
          localListening: true,
        });
        const pcmBase64 = Buffer.from(new Uint8Array([0, 0, 10, 0, 20, 0])).toString("base64");
        const transcribed = yield* voice.localTranscribe({
          audioBase64: pcmBase64,
          sampleRate: 16000,
        });
        expect(transcribed).toEqual({ text: "What is blocked on the board?" });
        const spoken = yield* voice.localSpeak({ text: "Two items are waiting on you." });
        expect(spoken.sampleRate).toBe(24000);
        expect(Buffer.from(spoken.audioBase64, "base64")).toEqual(Buffer.from([1, 2, 3, 4]));
        expect((yield* voice.localSpeak({ text: "   " }).pipe(Effect.flip)).reason).toBe(
          "invalid_input",
        );
        expect(seenUrls).toContain("http://127.0.0.1:8880/health");
        expect(seenUrls).toContain("http://127.0.0.1:11440/health");
      }).pipe(Effect.provide(layer));
    },
  );

  it("encodes raw PCM16 into a valid 44-byte RIFF/WAVE buffer", () => {
    const pcm = new Uint8Array([1, 2, 3, 4]);
    const wav = encodePcm16ToWav(pcm, 16000);
    expect(wav.byteLength).toBe(48);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
    expect(new TextDecoder().decode(wav.subarray(8, 12))).toBe("WAVE");
    expect(new TextDecoder().decode(wav.subarray(36, 40))).toBe("data");
    const view = new DataView(wav.buffer);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint32(40, true)).toBe(4);
    expect(Array.from(wav.subarray(44))).toEqual([1, 2, 3, 4]);
  });

  it.effect(
    "localTranscribe accepts encoded mobile m4a audio and localSpeak returns WAV when requested",
    () =>
      Effect.gen(function* () {
        let capturedFilename = "";
        let capturedType = "";
        const fakeHttp = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              if (request.url.endsWith("/v1/audio/transcriptions")) {
                if (request.body._tag === "FormData") {
                  const file = request.body.formData.get("file");
                  if (file instanceof File) {
                    capturedFilename = file.name;
                    capturedType = file.type;
                  }
                }
                return HttpClientResponse.fromWeb(
                  request,
                  new Response('{"text":"Open the Codex sign in"}', {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
                );
              }
              if (request.url.endsWith("/v1/audio/speech")) {
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), {
                    status: 200,
                    headers: { "content-type": "application/octet-stream" },
                  }),
                );
              }
              return HttpClientResponse.fromWeb(request, new Response("ok", { status: 200 }));
            }),
          ),
        );

        const emptySecrets = Layer.succeed(ServerSecretStore.ServerSecretStore, {
          get: () => Effect.succeed(Option.none()),
          set: () => Effect.void,
          remove: () => Effect.void,
          create: () => Effect.die("unexpected"),
          getOrCreateRandom: () => Effect.die("unexpected"),
        });
        const svc = yield* VoiceConversation.VoiceConversation.pipe(
          Effect.provide(
            conversationLayer.pipe(Layer.provide(fakeHttp), Layer.provide(emptySecrets)),
          ),
        );

        const transcript = yield* svc.localTranscribe({
          audioBase64: Buffer.from("fake-m4a-bytes").toString("base64"),
          mimeType: "audio/m4a",
        });
        expect(transcript.text).toBe("Open the Codex sign in");
        expect(capturedFilename).toBe("utterance.m4a");
        expect(capturedType).toBe("audio/mp4");

        const spoken = yield* svc.localSpeak({
          text: "Opening Codex sign in.",
          format: "wav",
        });
        expect(spoken.mimeType).toBe("audio/wav");
        const wavBytes = Buffer.from(spoken.audioBase64, "base64");
        expect(wavBytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
        expect(wavBytes.subarray(8, 12).toString("ascii")).toBe("WAVE");
        expect(wavBytes.byteLength).toBe(44 + 8);
      }),
  );

  it.effect("normalizes bracketed silence hallucinations from local STT to empty text", () => {
    const secrets = Layer.succeed(ServerSecretStore.ServerSecretStore, {
      get: () => Effect.succeed(Option.none()),
      set: () => Effect.void,
      remove: () => Effect.void,
      create: () => Effect.die("unexpected"),
      getOrCreateRandom: () => Effect.die("unexpected"),
    });
    const http = HttpClient.make((request) => {
      if (request.url === "http://127.0.0.1:11440/v1/audio/transcriptions") {
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ text: "  [BLANK_AUDIO]  " })),
        );
      }
      return Effect.die(`unexpected url: ${request.url}`);
    });
    const layer = conversationLayer.pipe(
      Layer.provide(secrets),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
    );
    return Effect.gen(function* () {
      const voice = yield* VoiceConversation.VoiceConversation;
      const pcmBase64 = Buffer.from(new Uint8Array([0, 0, 0, 0])).toString("base64");
      const transcribed = yield* voice.localTranscribe({
        audioBase64: pcmBase64,
        sampleRate: 16000,
      });
      expect(transcribed).toEqual({ text: "" });
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "sends domain vocabulary prompt to Faster-Whisper and auto-corrects ASR typos like 'quen4 model'",
    () => {
      let capturedPrompt: string | null = null;
      const secrets = Layer.succeed(ServerSecretStore.ServerSecretStore, {
        get: () => Effect.succeed(Option.none()),
        set: () => Effect.void,
        remove: () => Effect.void,
        create: () => Effect.die("unexpected"),
        getOrCreateRandom: () => Effect.die("unexpected"),
      });
      const http = HttpClient.make((request) => {
        if (request.url === "http://127.0.0.1:11440/v1/audio/transcriptions") {
          if (request.body._tag === "FormData") {
            const promptVal = request.body.formData.get("prompt");
            capturedPrompt = typeof promptVal === "string" ? promptVal : null;
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                text: "switch our codex model to neon or the local quen4 model",
              }),
            ),
          );
        }
        return Effect.die(`unexpected url: ${request.url}`);
      });
      const layer = conversationLayer.pipe(
        Layer.provide(secrets),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
      );
      return Effect.gen(function* () {
        const voice = yield* VoiceConversation.VoiceConversation;
        const pcmBase64 = Buffer.from(new Uint8Array([0, 0, 0, 0])).toString("base64");
        const transcribed = yield* voice.localTranscribe({
          audioBase64: pcmBase64,
          sampleRate: 16000,
        });
        expect(capturedPrompt).not.toBeNull();
        expect(capturedPrompt ?? "").toContain("Qwen4");
        expect(capturedPrompt ?? "").toContain("Codex");
        expect(transcribed).toEqual({
          text: "switch our Codex model to Neon or the local Qwen4 model",
        });
      }).pipe(Effect.provide(layer));
    },
  );

  describe("the natural voice", () => {
    const asked: Array<{ url: string; body: Record<string, unknown> }> = [];
    const service = (natural?: boolean) =>
      localLayer(async (url, init) => {
        const body = init?.body;
        asked.push({
          url: String(url),
          body: JSON.parse(
            typeof body === "string" ? body : new TextDecoder().decode(body as Uint8Array),
          ),
        });
        return new Response(new Uint8Array([1, 2, 3, 4]));
      }, natural);
    beforeEach(() => {
      asked.length = 0;
    });

    it.effect("speaks a named reply on its own service, in place of the picked voice", () =>
      Effect.gen(function* () {
        const voice = yield* VoiceConversation.VoiceConversation;
        const input = { text: "Hello there.", voice: "am_adam", speed: 1.1, reply: "reply-1" };
        yield* voice.localSpeak(input);
        yield* Stream.runDrain(voice.streamSpeech(input));
        expect(asked).toHaveLength(2);
        for (const { url, body } of asked) {
          expect(url).toBe("http://127.0.0.1:8881/v1/audio/speech");
          expect(body).toMatchObject({
            model: "phonon",
            voice: "zoey",
            reply: "reply-1",
            input: "Hello there.",
            speed: 1.1,
            response_format: "pcm",
          });
        }
        // A preview names no reply, so it plays the voice being picked.
        yield* voice.localSpeak({ text: "Hello there.", voice: "am_adam" });
        expect(asked[2]?.url).toBe("http://127.0.0.1:8880/v1/audio/speech");
        expect(asked[2]?.body).toMatchObject({ model: "kokoro", voice: "am_adam" });
      }).pipe(Effect.provide(service(true))),
    );

    it.effect("changes nothing while its switch is off", () =>
      Effect.gen(function* () {
        const voice = yield* VoiceConversation.VoiceConversation;
        const input = { text: "Hello there.", voice: "am_adam", reply: "reply-1" };
        yield* voice.localSpeak(input);
        yield* Stream.runDrain(voice.streamSpeech(input));
        for (const { url, body } of asked) {
          expect(url).toBe("http://127.0.0.1:8880/v1/audio/speech");
          expect(body).toMatchObject({ model: "kokoro", voice: "am_adam" });
          expect(body).not.toHaveProperty("reply");
        }
      }).pipe(Effect.provide(service(false))),
    );

    it.effect("never asks the service of the ordinary voice for it, wherever that is", () =>
      Effect.gen(function* () {
        vi.stubEnv("CODEWRENCH_LOCAL_VOICE_TTS_URL", "http://127.0.0.1:8890");
        const voice = yield* VoiceConversation.VoiceConversation;
        const input = { text: "Hello there.", reply: "reply-1" };
        yield* voice.localSpeak(input);
        yield* Stream.runDrain(voice.streamSpeech(input));
        yield* voice.localSpeak({ text: "Hello there." });
        // It has its own setting, which only takes an address on this machine.
        vi.stubEnv("CODEWRENCH_NATURAL_VOICE_URL", "http://localhost:8891/");
        yield* voice.localSpeak(input);
        vi.stubEnv("CODEWRENCH_NATURAL_VOICE_URL", "https://voice.test");
        yield* voice.localSpeak(input);
        expect(asked.map(({ url }) => new URL(url).origin)).toEqual([
          "http://127.0.0.1:8881",
          "http://127.0.0.1:8881",
          "http://127.0.0.1:8890",
          "http://localhost:8891",
          "http://127.0.0.1:8881",
        ]);
      }).pipe(Effect.provide(service(true))),
    );

    it.effect.each([
      [400, "invalid_input"],
      [401, "invalid_input"],
      [429, "invalid_input"],
      [500, "invalid_input"],
      [502, "provider"],
      [503, "provider"],
      [0, "provider"],
    ] as const)("tells a request it refused (%i) from a voice that is away", ([status, reason]) =>
      Effect.gen(function* () {
        const voice = yield* VoiceConversation.VoiceConversation;
        const input = { text: "Hello there.", reply: "reply-1" };
        const spoken = yield* voice.localSpeak(input).pipe(Effect.flip);
        const streamed = yield* Stream.runDrain(voice.streamSpeech(input)).pipe(Effect.flip);
        expect([spoken.reason, streamed.reason]).toEqual([reason, reason]);
        // The ordinary voice reports what it always did.
        const plain = yield* voice.localSpeak({ text: "Hello there." }).pipe(Effect.flip);
        expect(plain.reason).toBe("provider");
      }).pipe(
        Effect.provide(
          localLayer(async () => {
            if (!status) throw new TypeError("connection refused");
            return new Response(null, { status });
          }, true),
        ),
      ),
    );

    it.effect("says a sentence that is too long for one request in clauses, under one name", () =>
      Effect.gen(function* () {
        const voice = yield* VoiceConversation.VoiceConversation;
        const text = `${"the album is ready, ".repeat(150)}and that is all.`;
        yield* Stream.runDrain(voice.streamSpeech({ text, reply: "reply-1" }));
        expect(asked).toHaveLength(2);
        const pieces = asked.map(({ body }) => String(body.input));
        expect(pieces[0]?.endsWith("ready,")).toBe(true);
        expect(pieces.join(" ")).toBe(text);
        expect(asked.every(({ body }) => body.reply === "reply-1")).toBe(true);
      }).pipe(Effect.provide(service(true))),
    );
  });

  it.effect("streams speech as it is made, in whole samples, at the rate the service names", () =>
    Effect.gen(function* () {
      vi.stubEnv("CODEWRENCH_LOCAL_VOICE_TTS_URL", "http://127.0.0.1:8890");
      const voice = yield* VoiceConversation.VoiceConversation;
      const pieces = yield* Stream.runCollect(voice.streamSpeech({ text: "Hello there." }));
      // A sample split between two packets is joined again.
      expect([...pieces].map(({ pcm }) => pcm.byteLength % 2)).not.toContain(1);
      expect(Buffer.concat([...pieces].map(({ pcm }) => pcm))).toEqual(
        Buffer.from([1, 2, 3, 4, 5, 6]),
      );
      expect([...pieces].map(({ sampleRate }) => sampleRate)).toContain(44_100);
      expect(
        (yield* Stream.runDrain(voice.streamSpeech({ text: " " })).pipe(Effect.flip)).reason,
      ).toBe("invalid_input");
    }).pipe(
      Effect.provide(
        localLayer(async () => {
          const packets = [[1, 2, 3], [4], [5, 6]].map((bytes) => new Uint8Array(bytes));
          return new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                for (const packet of packets) controller.enqueue(packet);
                controller.close();
              },
            }),
            { headers: { "content-type": "audio/pcm; rate=44100" } },
          );
        }),
      ),
    ),
  );
});
