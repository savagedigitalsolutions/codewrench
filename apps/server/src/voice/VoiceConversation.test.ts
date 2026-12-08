import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as VoiceConversation from "./VoiceConversation.ts";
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
  const layer = VoiceConversation.layer.pipe(
    Layer.provide(secrets),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
  );
  return { layer, calls: () => calls, urls, instructions };
}
describe("VoiceConversation", () => {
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
        localConfigured: false,
      });
      expect(s.calls()).toBe(1);
    }).pipe(Effect.provide(s.layer));
  });
  it.effect("gives a Director call the Director's voice rules", () => {
    const s = setup();
    return Effect.gen(function* () {
      const voice = yield* VoiceConversation.VoiceConversation;
      yield* voice.configure("test-secret");
      yield* voice.create({ sdp: "offer", agentName: "Chief", target: "director" });
      yield* voice.create({ sdp: "offer", agentName: "Builder" });
      expect(s.instructions[0]).toContain("the CodeWrench Director");
      expect(s.instructions[0]).toContain("never answer for them");
      expect(s.instructions[1]).toContain("CodeWrench agent named Builder");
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
      const layer = VoiceConversation.layer.pipe(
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
      const layer = VoiceConversation.layer.pipe(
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
    const wav = VoiceConversation.encodePcm16ToWav(pcm, 16000);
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
            VoiceConversation.layer.pipe(Layer.provide(fakeHttp), Layer.provide(emptySecrets)),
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
});
