import * as DictationPolish from "./DictationPolish.ts";
import { expect, it } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  EnvironmentHttpApi,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpPlatform, Etag } from "effect/unstable/http";
import { HttpApi, HttpApiBuilder } from "effect/unstable/httpapi";
import * as VoiceConversation from "./VoiceConversation.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";
import { voiceHttpApiLayer } from "./http.ts";
class Api extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.voice) {}
it("requires operate for calls and access:write for changing credentials", async () => {
  let creations = 0;
  let polishes = 0;
  let changes = 0;
  let directorTurns = 0;
  let localCalls = 0;
  const scopes = new Set<AuthEnvironmentScope>(["orchestration:read"]);
  const app = HttpApiBuilder.layer(Api).pipe(
    Layer.provide(voiceHttpApiLayer),
    Layer.provide(
      Layer.succeed(DictationPolish.DictationPolish, {
        polish: (input) =>
          Effect.sync(() => {
            polishes++;
            return {
              text: input.text,
              revision: input.revision,
              requiresAcceptance: false,
              status: "unchanged",
              reasons: [],
            } as const;
          }),
      }),
    ),
    Layer.provide(
      Layer.succeed(VoiceConversation.VoiceConversation, {
        status: Effect.succeed({
          configured: true,
          elevenLabsConfigured: true,
          geminiConfigured: false,
          localConfigured: true,
        }),
        configure: () =>
          Effect.sync(() => {
            changes++;
            return {
              configured: true,
              elevenLabsConfigured: true,
              geminiConfigured: false,
              localConfigured: true,
            };
          }),
        token: () =>
          Effect.sync(() => {
            creations++;
            return { token: "single-use" };
          }),
        create: () =>
          Effect.sync(() => {
            creations++;
            return { sessionId: "live", sdp: "answer" };
          }),
        localTranscribe: () =>
          Effect.sync(() => {
            localCalls++;
            return { text: "hello director" };
          }),
        localSpeak: () =>
          Effect.sync(() => {
            localCalls++;
            return { audioBase64: "AAAA", sampleRate: 24000 };
          }),
      }),
    ),
    Layer.provide(
      Layer.succeed(VoiceDirectorTools.VoiceDirectorTools, {
        turn: () =>
          Effect.sync(() => {
            directorTurns++;
            return {
              handled: true,
              speech: "Nothing is blocked.",
              tool: "whats_blocked",
              screen: null,
              pending: false,
              directorThreadId: null,
              directorName: "Director",
            };
          }),
      }),
    ),
    Layer.provide(
      Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
        effect.pipe(
          Effect.provideService(EnvironmentAuthenticatedPrincipal, {
            sessionId: AuthSessionId.make("test"),
            subject: "owner",
            method: "browser-session-cookie",
            scopes,
          }),
        ),
      ),
    ),
    Layer.provide(
      HttpPlatform.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(Etag.layerWeak),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(app, { disableLogger: true });
  const request = (path: string, body: string) =>
    handler(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
    );
  try {
    expect(
      (await request("/api/voice/sessions", '{"sdp":"offer","agentName":"Builder"}')).status,
    ).toBe(403);
    expect((await request("/api/voice/configure", '{"apiKey":"secret"}')).status).toBe(403);
    expect(
      (await request("/api/voice/elevenlabs-token", '{"purpose":"tts_websocket"}')).status,
    ).toBe(403);
    const turn = '{"callId":"call-0001","action":"utterance","text":"what is blocked"}';
    expect((await request("/api/voice/director", turn)).status).toBe(403);
    expect((await request("/api/voice/local-transcribe", '{"audioBase64":"AAAA"}')).status).toBe(
      403,
    );
    expect((await request("/api/voice/local-speak", '{"text":"Hello"}')).status).toBe(403);
    expect(creations).toBe(0);
    expect(changes).toBe(0);
    expect(directorTurns).toBe(0);
    expect(localCalls).toBe(0);
    const polishBody = JSON.stringify({
      threadId: "thread",
      text: "hello",
      mode: "cleanup",
      revision: 0,
    });
    expect((await request("/api/voice/polish", polishBody)).status).toBe(403);
    expect(polishes).toBe(0);
    scopes.add("orchestration:operate");
    scopes.delete("orchestration:read");
    expect((await request("/api/voice/polish", polishBody)).status).toBe(403);
    expect(polishes).toBe(0);
    scopes.add("orchestration:read");
    expect((await request("/api/voice/polish", polishBody)).status).toBe(200);
    expect(polishes).toBe(1);
    expect(
      (
        await request(
          "/api/voice/polish",
          JSON.stringify({
            threadId: "thread",
            text: "x".repeat(12001),
            mode: "cleanup",
            revision: 0,
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await request(
          "/api/voice/polish",
          JSON.stringify({ threadId: "thread", text: "hello", mode: "formal", revision: 0 }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await request(
          "/api/voice/polish",
          JSON.stringify({ threadId: "thread", text: "hello", mode: "cleanup", revision: -1 }),
        )
      ).status,
    ).toBe(400);
    expect(polishes).toBe(1);
    expect(
      (await request("/api/voice/sessions", '{"sdp":"offer","agentName":"Builder"}')).status,
    ).toBe(200);
    expect(creations).toBe(1);
    expect(
      (await request("/api/voice/elevenlabs-token", '{"purpose":"realtime_scribe"}')).status,
    ).toBe(200);
    expect(creations).toBe(2);
    expect((await request("/api/voice/director", turn)).status).toBe(200);
    expect(directorTurns).toBe(1);
    expect((await request("/api/voice/local-transcribe", '{"audioBase64":"AAAA"}')).status).toBe(
      200,
    );
    expect((await request("/api/voice/local-speak", '{"text":"Hello"}')).status).toBe(200);
    expect(localCalls).toBe(2);
    expect((await request("/api/voice/configure", '{"apiKey":"secret"}')).status).toBe(403);
    scopes.add("access:write");
    expect((await request("/api/voice/configure", '{"apiKey":"secret"}')).status).toBe(200);
    expect(changes).toBe(1);
  } finally {
    await dispose();
  }
});
