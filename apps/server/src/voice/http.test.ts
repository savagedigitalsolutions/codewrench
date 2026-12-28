import * as DictationPolish from "./DictationPolish.ts";
import { expect, it } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  EnvironmentHttpApi,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  type AuthEnvironmentScope,
  type VoiceSoundStarted,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpPlatform, Etag } from "effect/unstable/http";
import { HttpApi, HttpApiBuilder } from "effect/unstable/httpapi";
import * as VoiceConversation from "./VoiceConversation.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";
import * as VoiceDirectorStream from "./VoiceDirectorStream.ts";
import * as VoiceCallQuality from "./voiceCallQuality.ts";
import * as VoiceLock from "./VoiceLock.ts";
import * as VoiceTurnEnd from "./VoiceTurnEnd.ts";
import * as VoiceComputer from "./VoiceComputer.ts";
import * as DirectorRing from "../push/DirectorRing.ts";
import { voiceHttpApiLayer } from "./http.ts";
class Api extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.voice) {}
it("requires operate for calls and access:write for changing credentials", async () => {
  let creations = 0;
  let polishes = 0;
  let changes = 0;
  let directorTurns = 0;
  let streamedTurns = 0;
  let preparations = 0;
  let localCalls = 0;
  let rings = 0;
  let lockReads = 0;
  const commands: boolean[] = [];
  const early: { audio: string; text: string; isOwner: boolean }[] = [];
  const arrivals: { isOwner: boolean; listened: number }[] = [];
  let lookFails = false;
  const opened = {
    handled: true,
    speech: "Opening Notes.",
    tool: null,
    screen: null,
    pending: false,
    directorThreadId: null,
    directorName: "Director",
  };
  const lockChanges: string[] = [];
  const saying: string[][] = [];
  /** The call each hearing request was counted for, and whether it held all that was said. */
  const hearings: [string | null | undefined, boolean][] = [];
  const sounds: VoiceSoundStarted[] = [];
  const scopes = new Set<AuthEnvironmentScope>(["orchestration:read"]);
  let session = "test";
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
        wordsOfAnyone: () => Effect.succeed(""),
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
        prepareLocalSpeech: Effect.sync(() => {
          preparations++;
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
        streamSpeech: () => Stream.empty,
      }),
    ),
    Layer.provide(
      Layer.succeed(VoiceDirectorStream.VoiceDirectorStream, {
        turn: (_input, answered) =>
          Stream.suspend(
            (): ReturnType<VoiceDirectorStream.VoiceDirectorStream["Service"]["turn"]> => {
              if (answered !== undefined)
                return Stream.fromEffect(Effect.orDie(answered)).pipe(
                  Stream.map((reply) => ({ type: "reply", reply }) as const),
                );
              streamedTurns++;
              return Stream.make(
                { type: "sentence", index: 0, text: "Nothing is blocked.", filler: false } as const,
                { type: "done" } as const,
              );
            },
          ),
      }),
    ),
    Layer.provide(
      Layer.succeed(VoiceComputer.VoiceComputer, {
        hear: ({ turn, isOwner }) =>
          Effect.sync(() => {
            if (!("text" in turn) || turn.text !== "open notes") return null;
            commands.push(isOwner);
            return isOwner ? Effect.succeed(opened) : null;
          }),
        audioArrived: ({ isOwner }) =>
          Effect.sync(() => {
            if (lookFails) throw new Error("The list of computers can't be read.");
            arrivals.push({ isOwner, listened: localCalls });
          }),
        hearEarly: ({ clip, heard, isOwner }) =>
          Effect.sync(() => {
            early.push({ audio: clip.audioBase64, text: heard.text, isOwner });
            // Still listening for a "stop" long after the words are wanted.
          }).pipe(Effect.andThen(Effect.never)),
      }),
    ),
    Layer.provide(
      Layer.mock(VoiceCallQuality.VoiceCallQuality)({
        hearing: (callId) => (request, whole) => {
          hearings.push([callId, whole]);
          return request;
        },
        answering: () => (work) => work,
        soundStarted: (sound) => Effect.sync(() => void sounds.push(sound)),
      }),
    ),
    Layer.provide(
      Layer.succeed(DirectorRing.DirectorRing, {
        request: () =>
          Effect.sync(() => {
            rings++;
            return { result: "ringing", delaySeconds: 10 } as const;
          }),
      }),
    ),
    Layer.provide(
      Layer.succeed(VoiceLock.VoiceLock, {
        status: Effect.sync(() => {
          lockReads++;
          return { available: true, enrolled: true, on: true, enrolledAt: null };
        }),
        change: (input) =>
          Effect.sync(() => {
            lockChanges.push(input.action);
            return { status: { available: true, enrolled: true, on: true, enrolledAt: null } };
          }),
        headers: () => Effect.succeed({}),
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
    Layer.provide(
      Layer.succeed(VoiceTurnEnd.VoiceTurnEnd, {
        listen: () =>
          Effect.sync(() => {
            localCalls++;
            return { text: "what is", scored: true, complete: false, silenceMs: 1800 };
          }),
      }),
    ),
    Layer.provide(
      Layer.succeed(VoiceDirectorLlm.VoiceDirectorLlm, {
        respond: () => Effect.succeed(null),
        callModel: Effect.succeed({ ready: false, local: false, chosen: null, choices: [] }),
      }),
    ),
    Layer.provide(
      Layer.succeed(VoiceDirectorTools.VoiceDirectorTools, {
        noteSaying: (callId, speech) => Effect.sync(() => void saying.push([callId, speech])),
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
            get sessionId() {
              return AuthSessionId.make(session);
            },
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
    const start = '{"callId":"call-0001","action":"start","localSpeech":true}';
    expect((await request("/api/voice/director", start)).status).toBe(403);
    expect(preparations).toBe(0);
    const turn = '{"callId":"call-0001","action":"utterance","text":"what is blocked"}';
    expect((await request("/api/voice/director", turn)).status).toBe(403);
    expect((await request("/api/voice/local-transcribe", '{"audioBase64":"AAAA"}')).status).toBe(
      403,
    );
    expect((await request("/api/voice/local-speak", '{"text":"Hello"}')).status).toBe(403);
    const streamed = `{"turn":${turn}}`;
    expect((await request("/api/voice/director-stream", streamed)).status).toBe(403);
    expect((await request("/api/voice/turn-end", '{"audioBase64":"AAAA"}')).status).toBe(403);
    const phoneKey = "the-owners-phone-0123456789abcdef";
    const ring = JSON.stringify({ action: "test", phoneKey, topicId: "item-1" });
    expect((await request("/api/voice/director-ring", ring)).status).toBe(403);
    expect(rings).toBe(0);
    const sound = '{"callId":"call-0001","kind":"greeting","firstAudioMs":812.4}';
    expect((await request("/api/voice/sound-started", sound)).status).toBe(403);
    expect(sounds).toEqual([]);
    const deletion = '{"action":"delete"}';
    expect((await request("/api/voice/lock", deletion)).status).toBe(403);
    expect(lockChanges).toEqual([]);
    const lockStatus = await handler(new Request("http://localhost/api/voice/lock"));
    expect(lockStatus.status).toBe(200);
    // A reader sees which model answers calls. Picking one is a change to the server's settings.
    const setUp = await handler(new Request("http://localhost/api/voice"));
    expect(await setUp.json()).toMatchObject({ directorModel: { ready: false, local: false } });
    expect(lockReads).toBe(1);
    expect(streamedTurns).toBe(0);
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
    const stream = await request("/api/voice/director-stream", streamed);
    expect(stream.status).toBe(200);
    expect(stream.headers.get("cache-control")).toContain("no-transform");
    expect(
      (await stream.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).type),
    ).toEqual(["sentence", "done"]);
    expect(streamedTurns).toBe(1);
    expect(
      (await request("/api/voice/director", '{"callId":"call-0002","action":"start"}')).status,
    ).toBe(200);
    expect((await request("/api/voice/director", start.replace("start", "check_in"))).status).toBe(
      200,
    );
    expect(preparations).toBe(0);
    expect((await request("/api/voice/director", start)).status).toBe(200);
    expect(preparations).toBe(1);
    expect((await request("/api/voice/local-transcribe", '{"audioBase64":"AAAA"}')).status).toBe(
      200,
    );
    expect((await request("/api/voice/local-speak", '{"text":"Hello"}')).status).toBe(200);
    expect(localCalls).toBe(2);
    expect((await request("/api/voice/sound-started", sound)).status).toBe(204);
    expect(sounds).toEqual([JSON.parse(sound)]);
    for (const wrong of [sound.replace("812.4", "-1"), sound.replace("greeting", "song")])
      expect((await request("/api/voice/sound-started", wrong)).status).toBe(400);
    // Apps from before calls named themselves here still get heard.
    expect(hearings.splice(0)).toEqual([[undefined, true]]);
    for (const path of ["turn-end", "local-transcribe"])
      expect(
        (await request(`/api/voice/${path}`, '{"audioBase64":"AAAA","callId":"call-0001"}')).status,
      ).toBe(200);
    expect(hearings.splice(0)).toEqual([
      ["call-0001", false],
      ["call-0001", true],
    ]);
    // Speech for anyone but the Director counts for no call, also when only one is open.
    expect(
      (await request("/api/voice/local-transcribe", '{"audioBase64":"AAAA","outsideCall":true}'))
        .status,
    ).toBe(200);
    expect(hearings.splice(0)).toEqual([[null, true]]);
    expect((await request("/api/voice/lock", deletion)).status).toBe(200);
    expect((await request("/api/voice/lock", '{"action":"enroll"}')).status).toBe(400);
    expect(lockChanges).toEqual(["delete"]);
    const rang = await request("/api/voice/director-ring", ring);
    expect([rang.status, await rang.json()]).toEqual([
      200,
      { result: "ringing", delaySeconds: 10 },
    ]);
    // Words must never reach Apple or a locked phone, so a topic can only be an opaque id. A name
    // anyone could guess is not a key.
    for (const refused of [
      ring.replace("item-1", "Refund for a client"),
      ring.replace(phoneKey, "phone"),
      '{"action":"test","deviceId":"phone"}',
      JSON.stringify({ action: "register", phoneKey, token: "not hex" }),
      JSON.stringify({ action: "ring everyone", phoneKey }),
    ]) {
      expect((await request("/api/voice/director-ring", refused)).status).toBe(400);
    }
    expect(rings).toBe(1);
    // A paired guest may talk to the Director, and is never passed on as the owner of a computer.
    const command = '{"callId":"call-0001","action":"utterance","text":"open notes"}';
    const listen = '{"audioBase64":"AAAA"}';
    early.length = 0;
    arrivals.length = 0;
    // Told before anybody listens to the recording, which is why each count is one behind.
    let listened = localCalls;
    const arrived = (isOwner: boolean) => [
      { isOwner, listened: listened++ },
      { isOwner, listened: listened++ },
    ];
    const say = async (turn = command) => {
      const plain = await request("/api/voice/director", turn);
      const streamedReply = await request("/api/voice/director-stream", `{"turn":${turn}}`);
      for (const path of ["turn-end", "local-transcribe"])
        expect((await request(`/api/voice/${path}`, listen)).status).toBe(200);
      return [await plain.text(), await streamedReply.text()];
    };
    for (const text of await say()) expect(text).toContain("Nothing is blocked.");
    expect(commands.splice(0)).toEqual([false, false]);
    const written = (isOwner: boolean) => [
      { audio: "AAAA", text: "what is", isOwner },
      { audio: "AAAA", text: "hello director", isOwner },
    ];
    expect(early.splice(0)).toEqual(written(false));
    expect(arrivals.splice(0)).toEqual(arrived(false));
    // Two guests are the same kind of person to this server, and still not the same person.
    session = "other-guest";
    for (const text of await say()) expect(text).toContain("invalid_input");
    session = "test";
    for (const text of await say()) expect(text).toContain("Nothing is blocked.");
    expect(arrivals.splice(0)).toEqual([...arrived(false), ...arrived(false)]);
    commands.length = early.length = 0;
    expect((await request("/api/voice/configure", '{"apiKey":"secret"}')).status).toBe(403);
    scopes.add("access:write");
    const asked = [directorTurns, streamedTurns];
    // Nor can anyone go on with a call that somebody else is on.
    for (const text of await say()) expect(text).toContain("invalid_input");
    const owned = command.replace("call-0001", "call-0003");
    for (const text of await say(owned)) expect(text).toContain("Opening Notes.");
    expect(commands.splice(0)).toEqual([true, true]);
    // What the computer's own answer says can come back through the microphone. The stream notes
    // its sentences itself.
    expect(saying).toEqual([["call-0003", "Opening Notes."]]);
    // Sent again under the ID it already had, it gets the answer it already has, on either route.
    const named = owned.replace("}", ',"turnId":"turn-0001"}');
    for (const text of await say(named)) expect(text).toContain("Opening Notes.");
    expect(commands).toEqual([true]);
    expect(early.slice(0, 2)).toEqual(written(true));
    expect(arrivals).toEqual([...arrived(true), ...arrived(true), ...arrived(true)]);
    expect([directorTurns, streamedTurns]).toEqual(asked);
    // The person is heard all the same when the computers can't be looked at.
    lookFails = true;
    early.length = 0;
    for (const [path, text] of [
      ["turn-end", "what is"],
      ["local-transcribe", "hello director"],
    ]) {
      const heard = await request(`/api/voice/${path}`, listen);
      expect(heard.status).toBe(200);
      expect(await heard.json()).toMatchObject({ text });
    }
    expect(early).toEqual(written(true));
    expect((await request("/api/voice/configure", '{"apiKey":"secret"}')).status).toBe(200);
    expect(changes).toBe(1);
  } finally {
    await dispose();
  }
});
