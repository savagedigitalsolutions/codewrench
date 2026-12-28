import * as NodeUtil from "node:util";

import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { afterEach, beforeEach, vi } from "vite-plus/test";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as VoiceConversation from "./VoiceConversation.ts";
import * as VoiceLock from "./VoiceLock.ts";

const GATEWAY = "http://127.0.0.1:8881";
const PRINT = `campp-lm-1:${"A".repeat(1368)}`;
const enrollment = {
  action: "enroll",
  audioBase64: Buffer.alloc(16_000 * 2 * 15).toString("base64"),
} as const;

const setup = (
  answer: (request: { readonly url: string; readonly size: number }) => Response = () =>
    Response.json({ voiceprint: PRINT, seconds: 14 }),
  wait: () => Effect.Effect<void> = () => Effect.void,
) => {
  const files = new Map<string, Uint8Array>();
  const requests: { url: string; voiceprint: string | undefined; file: File | undefined }[] = [];
  const http = HttpClient.make((request) => {
    const form = request.body._tag === "FormData" ? request.body.formData : undefined;
    requests.push({
      url: request.url,
      voiceprint: request.headers["x-voiceprint"],
      file: (form?.get("file") ?? undefined) as File | undefined,
    });
    const size = requests.at(-1)?.file?.size ?? 0;
    const response = HttpClientResponse.fromWeb(request, answer({ url: request.url, size }));
    return Effect.as(wait(), response);
  });
  const layer = VoiceConversation.layer.pipe(
    Layer.provideMerge(VoiceLock.layer),
    Layer.provide(
      Layer.succeed(ServerSecretStore.ServerSecretStore, {
        get: (name) => Effect.sync(() => Option.fromNullishOr(files.get(name))),
        set: (name, value) => Effect.sync(() => void files.set(name, value)),
        remove: (name) => Effect.sync(() => void files.delete(name)),
        create: () => Effect.die("unexpected"),
        getOrCreateRandom: () => Effect.die("unexpected"),
      }),
    ),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
  );
  return { files, requests, layer };
};

describe("VoiceLock", () => {
  beforeEach(() => {
    vi.stubEnv("CODEWRENCH_LOCAL_VOICE_DISABLED", undefined);
    vi.stubEnv("CODEWRENCH_LOCAL_VOICE_TTS_URL", undefined);
    vi.stubEnv("CODEWRENCH_LOCAL_VOICE_STT_URL", GATEWAY);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.effect("listens to the enrolled voice until it is paused or deleted", () => {
    let heard: object = { text: "What is blocked?", speaker: "owner" };
    const { files, requests, layer } = setup(() =>
      Response.json({ voiceprint: PRINT, seconds: 14, ...heard }),
    );
    return Effect.gen(function* () {
      const lock = yield* VoiceLock.VoiceLock;
      const voice = yield* VoiceConversation.VoiceConversation;
      yield* lock.callStarted("call");
      const listen = voice.localTranscribe({ audioBase64: "AAAA" });
      const nobody = { available: true, enrolled: false, on: false, enrolledAt: null };
      assert.deepEqual(yield* lock.status, nobody);
      yield* listen;
      assert.isUndefined(requests.at(-1)?.voiceprint);

      const enrolled = yield* lock.change(enrollment);
      assert.include(enrolled.status, { available: true, enrolled: true, on: true });
      assert.notInclude(NodeUtil.inspect(enrolled, { depth: null }), "campp");
      assert.strictEqual(requests.at(-1)?.url, `${GATEWAY}/v1/voiceprint`);
      assert.strictEqual(requests.at(-1)?.file?.size, 16_000 * 2 * 15 + 44);

      assert.deepEqual(yield* listen, { text: "What is blocked?", speaker: "owner" });
      assert.strictEqual(requests.at(-1)?.voiceprint, PRINT);
      heard = { text: "Yes.", speaker: "owner", clear: true, score: 0.7 };
      assert.deepEqual(yield* listen, { text: "Yes.", speaker: "owner", clear: true });
      heard = { text: "", speaker: "other" };
      assert.deepEqual(yield* listen, { text: "", speaker: "other" });
      heard = { text: "Hello.", speaker: "somebody" };
      assert.deepEqual(yield* listen, { text: "Hello." });

      assert.include((yield* lock.change({ action: "set", on: false })).status, {
        enrolled: true,
        on: false,
      });
      yield* listen;
      assert.isUndefined(requests.at(-1)?.voiceprint);
      yield* lock.change({ action: "set", on: true });
      yield* listen;
      assert.strictEqual(requests.at(-1)?.voiceprint, PRINT);

      assert.deepEqual((yield* lock.change({ action: "delete" })).status, nobody);
      assert.isFalse(
        [...files.values()].some((file) => new TextDecoder().decode(file).includes("campp")),
      );
      // Turning on what is not there enrolls nobody.
      assert.deepEqual((yield* lock.change({ action: "set", on: true })).status, nobody);
      yield* listen;
      assert.isUndefined(requests.at(-1)?.voiceprint);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps the voice it has when a new recording cannot be used", () => {
    let answer = () => Response.json({ voiceprint: PRINT });
    const { layer } = setup(() => answer());
    return Effect.gen(function* () {
      const lock = yield* VoiceLock.VoiceLock;
      const { status } = yield* lock.change(enrollment);
      const refused = (error: string) => () => Response.json({ error }, { status: 422 });
      answer = refused("too little speech");
      assert.deepEqual(yield* lock.change(enrollment), { status, problem: "too_short" });
      answer = refused("more than one voice, or too much noise");
      assert.deepEqual(yield* lock.change(enrollment), { status, problem: "unclear" });
      for (const broken of [
        () => new Response("down", { status: 503 }),
        () => Response.json({ voiceprint: "bad\r\nheader: 1" }),
      ]) {
        answer = broken;
        assert.isTrue(Option.isNone(yield* lock.change(enrollment).pipe(Effect.option)));
        assert.deepEqual(yield* lock.status, status);
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("never gives the voiceprint to Whisper or another machine", () => {
    const { layer, requests } = setup();
    return Effect.gen(function* () {
      const lock = yield* VoiceLock.VoiceLock;
      yield* lock.change(enrollment);
      // Talking to anyone but the Director works as it does without a voiceprint.
      assert.deepEqual(yield* lock.headers(GATEWAY, "anyway"), {});
      yield* lock.callStarted("call");
      assert.deepEqual(yield* lock.headers(GATEWAY), { "x-voiceprint": PRINT });
      for (const url of [
        "http://127.0.0.1:11440",
        "http://localhost:11440",
        "http://[::1]:11440/",
        "https://speech.example.com",
        "",
      ])
        assert.deepEqual(yield* lock.headers(url), {}, url);

      vi.stubEnv("CODEWRENCH_LOCAL_VOICE_STT_URL", undefined);
      const before = requests.length;
      assert.isFalse((yield* lock.status).available);
      assert.strictEqual(
        (yield* lock.change(enrollment).pipe(Effect.flip)).reason,
        "not_configured",
      );
      assert.lengthOf(requests, before);
    }).pipe(Effect.provide(layer));
  });

  it.effect("says so when the service can no longer use the recording", () => {
    let heard: object = { text: "What is blocked?", speaker: "unchecked" };
    const { layer } = setup(() => Response.json({ voiceprint: PRINT, ...heard }));
    return Effect.gen(function* () {
      const lock = yield* VoiceLock.VoiceLock;
      const voice = yield* VoiceConversation.VoiceConversation;
      const { status } = yield* lock.change(enrollment);
      assert.notProperty(status, "unreadable");
      yield* lock.callStarted("call");
      const listen = voice.localTranscribe({ audioBase64: "AAAA" });
      yield* listen;
      assert.deepEqual(yield* lock.status, { ...status, on: false, unreadable: true });
      // Whisper answered this one, which says nothing about the recording.
      heard = { text: "What is blocked?" };
      yield* listen;
      assert.include(yield* lock.status, { unreadable: true });
      heard = { text: "What is blocked?", speaker: "owner" };
      yield* listen;
      assert.deepEqual(yield* lock.status, status);
    }).pipe(Effect.provide(layer));
  });

  it.effect("treats a file it cannot read as nobody enrolled", () => {
    const { layer, files } = setup();
    files.set("workbench-voice-lock", new TextEncoder().encode("{"));
    return Effect.gen(function* () {
      const lock = yield* VoiceLock.VoiceLock;
      yield* lock.callStarted("call");
      assert.include(yield* lock.status, { enrolled: false, on: false });
      assert.deepEqual(yield* lock.headers(GATEWAY), {});
    }).pipe(Effect.provide(layer));
  });

  describe("learning from calls", () => {
    const tone = (seconds: number) => {
      const pcm = Buffer.alloc(seconds * 32_000);
      for (let at = 0; at < pcm.byteLength; at += 2)
        pcm.writeInt16LE(Math.round(6000 * Math.sin(at / 9)), at);
      return pcm;
    };
    /** Learning goes on beside the call, so this lets it finish. */
    const settle = Effect.promise(async () => {
      for (let turn = 0; turn < 40; turn += 1)
        await new Promise((resolve) => setImmediate(resolve));
    });
    const say = Effect.fnUntraced(function* (text: string, seconds = 5) {
      const lock = yield* VoiceLock.VoiceLock;
      yield* lock.callSeen("a call");
      yield* lock.offer({ pcm: tone(seconds), text });
      const clip = yield* lock.recordingOf(text);
      assert.isNotNull(clip);
      yield* lock.learnFrom(clip!);
      yield* settle;
    });
    /** The service, with who it thinks the Director's own line came from. */
    const service =
      (state: { director?: string; print?: () => Response }) =>
      ({ url }: { readonly url: string }) =>
        url.endsWith("/v1/audio/speech")
          ? new Response(new Uint8Array(48_000))
          : url.endsWith("/v1/audio/transcriptions")
            ? Response.json({ text: "", speaker: state.director ?? "other" })
            : (state.print?.() ?? Response.json({ voiceprint: PRINT, seconds: 14 }));
    const enrollments = (requests: readonly { readonly url: string }[]) =>
      requests.filter(({ url }) => url.endsWith("/v1/voiceprint")).length;

    it.effect("learns after enough was said, over more than one call, and says so once", () => {
      const { files, requests, layer } = setup(service({}));
      return Effect.gen(function* () {
        const lock = yield* VoiceLock.VoiceLock;
        yield* lock.callStarted("one");
        yield* say("What is blocked today?");
        yield* say("Tell me about the first one.");
        yield* lock.callEnded("one");
        assert.strictEqual(enrollments(requests), 0);
        assert.isFalse(yield* lock.takeNews);
        yield* lock.callStarted("two");
        yield* say("How are we doing this month?");
        assert.strictEqual(enrollments(requests), 1);
        assert.include(yield* lock.status, { enrolled: true, on: true });
        assert.deepEqual(yield* lock.headers(GATEWAY), { "x-voiceprint": PRINT });
        assert.isTrue(yield* lock.takeNews);
        assert.isFalse(yield* lock.takeNews);
        // A voice it has is never replaced by a later one.
        yield* say("And something much longer after that.", 20);
        assert.strictEqual(enrollments(requests), 1);
        assert.strictEqual(files.size, 1);
      }).pipe(Effect.provide(layer));
    });

    it.effect("does not hold on to what was said for longer than half a day", () => {
      const { requests, layer } = setup(service({}));
      return Effect.gen(function* () {
        yield* say("What is blocked today?", 10);
        yield* TestClock.adjust("13 hours");
        yield* say("How are we doing this month?", 10);
        assert.strictEqual(enrollments(requests), 0);
      }).pipe(Effect.provide(layer));
    });

    it.effect("never learns the Director's own voice", () => {
      const state = { director: "owner" };
      const { files, layer } = setup(service(state));
      return Effect.gen(function* () {
        const lock = yield* VoiceLock.VoiceLock;
        for (const director of ["owner", "unsure", "unchecked"]) {
          state.director = director;
          yield* say("Two jobs finished overnight.", 14);
          assert.isFalse((yield* lock.status).enrolled, director);
          assert.isFalse(yield* lock.takeNews);
        }
        assert.strictEqual(files.size, 0);
      }).pipe(Effect.provide(layer));
    });

    it.effect("drops the oldest words when they are not all one voice", () => {
      const refused = Response.json.bind(null, { error: "more than one voice" }, { status: 422 });
      const state: { print?: () => Response } = { print: () => refused() };
      const { requests, layer } = setup(service(state));
      return Effect.gen(function* () {
        const lock = yield* VoiceLock.VoiceLock;
        yield* say("Somebody else said this.", 6);
        yield* say("What is blocked today?", 7);
        assert.strictEqual(enrollments(requests), 1);
        assert.isFalse((yield* lock.status).enrolled);
        delete state.print;
        yield* say("How are we doing?", 6);
        assert.isTrue((yield* lock.status).enrolled);
        const last = requests.findLast(({ url }) => url.endsWith("/v1/voiceprint"));
        assert.isBelow(last?.file?.size ?? 0, 32_000 * 14);
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "forgets on request, does not learn again by itself, and starts over when asked",
      () => {
        const { layer } = setup(service({}));
        return Effect.gen(function* () {
          const lock = yield* VoiceLock.VoiceLock;
          yield* say("What is blocked today?", 14);
          yield* lock.change({ action: "delete" });
          assert.isFalse(yield* lock.takeNews);
          // Not even held for a moment, whoever asks for it.
          yield* lock.offer({ pcm: tone(14), text: "How are we doing?" });
          assert.isNull(yield* lock.recordingOf("How are we doing?"));
          yield* lock.learnFrom({ pcm: tone(14), text: "How are we doing?", at: 0 });
          yield* settle;
          assert.isFalse((yield* lock.status).enrolled);
          yield* lock.learnAgain;
          yield* say("How are we doing this month?", 14);
          assert.isTrue((yield* lock.status).enrolled);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("takes only the latest words, and only while they are fresh", () => {
      const { layer } = setup(service({}));
      return Effect.gen(function* () {
        const lock = yield* VoiceLock.VoiceLock;
        // Outside a call with the Director nothing is held at all.
        yield* lock.offer({ pcm: tone(3), text: "What is blocked today?" });
        assert.isNull(yield* lock.recordingOf("What is blocked today?"));
        yield* lock.callStarted("call");
        yield* lock.offer({ pcm: tone(3), text: "And now the weather" });
        assert.isNull(yield* lock.recordingOf("What is blocked today?"));
        yield* lock.offer({ pcm: tone(3), text: "What is blocked today?" });
        yield* TestClock.adjust("16 seconds");
        assert.isNull(yield* lock.recordingOf("What is blocked today?"));
      }).pipe(Effect.provide(layer));
    });

    const remark = Effect.fnUntraced(function* (speaker: string, clear = false) {
      const lock = yield* VoiceLock.VoiceLock;
      yield* TestClock.adjust("10 seconds");
      yield* lock.heard({ "x-voiceprint": PRINT }, { speaker, clear }, { pcm: tone(2) });
      // The same remark, asked about once more while it goes on.
      yield* TestClock.adjust("500 millis");
      return yield* lock.heard({ "x-voiceprint": PRINT }, { speaker, clear }, { pcm: tone(2.5) });
    });
    const strangers = Effect.fnUntraced(function* (times: number) {
      let open = false;
      for (let time = 0; time < times; time += 1) open = yield* remark("other");
      return open;
    });
    const learned = Effect.gen(function* () {
      const lock = yield* VoiceLock.VoiceLock;
      yield* lock.callStarted("learning");
      yield* say("What is blocked today?", 14);
      yield* lock.callEnded("learning");
      assert.isTrue((yield* lock.status).enrolled);
    });

    it.effect("listens to everyone when it never hears the voice it knows, and unlearns it", () => {
      const { layer } = setup(service({}));
      return Effect.gen(function* () {
        const lock = yield* VoiceLock.VoiceLock;
        yield* learned;
        yield* lock.callStarted("next");
        assert.isFalse(yield* strangers(2));
        assert.isTrue(yield* strangers(1));
        assert.deepEqual(yield* lock.headers(GATEWAY), {});
        // Only the whole call says whether the voice was wrong.
        assert.isTrue((yield* lock.status).enrolled);
        yield* lock.callEnded("next");
        assert.isFalse((yield* lock.status).enrolled);
      }).pipe(Effect.provide(layer));
    });

    it.effect("is not fooled by a wrong voice that fits now and then", () => {
      const { layer } = setup(service({}));
      return Effect.gen(function* () {
        const lock = yield* VoiceLock.VoiceLock;
        yield* learned;
        yield* lock.callStarted("next");
        yield* remark("owner");
        assert.isTrue(yield* strangers(3));
        yield* remark("owner", true);
        assert.isFalse(yield* strangers(2));
        assert.isTrue(yield* strangers(1));
        yield* lock.callEnded("next");
        assert.isFalse((yield* lock.status).enrolled);
      }).pipe(Effect.provide(layer));
    });

    it.effect("keeps the right voice however noisy the start of its calls is", () => {
      const { layer } = setup(service({}));
      return Effect.gen(function* () {
        const lock = yield* VoiceLock.VoiceLock;
        yield* learned;
        for (const id of ["one", "two", "three"]) {
          yield* lock.callStarted(id);
          assert.isTrue(yield* strangers(3), id);
          // The person speaks up, and the call is theirs again.
          yield* remark("owner", true);
          assert.deepEqual(yield* lock.headers(GATEWAY), { "x-voiceprint": PRINT });
          yield* remark("owner", true);
          yield* remark("owner", true);
          // By now others stay locked out for a long time.
          assert.isFalse(yield* strangers(20), id);
          yield* lock.callEnded(id);
          assert.isTrue((yield* lock.status).enrolled, id);
        }
      }).pipe(Effect.provide(layer));
    });

    it.effect("keeps a voice it has recognized through one call with others, not two", () => {
      const { layer } = setup(service({}));
      return Effect.gen(function* () {
        const lock = yield* VoiceLock.VoiceLock;
        yield* learned;
        yield* lock.callStarted("known");
        yield* remark("owner", true);
        yield* lock.callEnded("known");
        for (const [id, enrolled] of [
          ["first miss", true],
          ["second miss", false],
        ] as const) {
          yield* lock.callStarted(id);
          yield* strangers(3);
          // Another call starting ends this one too.
          yield* lock.callStarted("later");
          assert.strictEqual((yield* lock.status).enrolled, enrolled, id);
        }
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "picks up a call that started before the server, and drops one that went quiet",
      () => {
        const { layer } = setup(service({}));
        return Effect.gen(function* () {
          const lock = yield* VoiceLock.VoiceLock;
          yield* lock.change(enrollment);
          yield* lock.callSeen("call");
          assert.deepEqual(yield* lock.headers(GATEWAY), { "x-voiceprint": PRINT });
          // Talking elsewhere does not keep a call going that nobody ended.
          yield* strangers(1);
          yield* TestClock.adjust("20 minutes");
          yield* strangers(1);
          yield* TestClock.adjust("11 minutes");
          assert.deepEqual(yield* lock.headers(GATEWAY), {});
          yield* lock.callSeen("call");
          assert.deepEqual(yield* lock.headers(GATEWAY), { "x-voiceprint": PRINT });
          yield* lock.callEnded("call");
          // A turn that finishes after the call is over does not open it again.
          yield* lock.callSeen("call");
          assert.deepEqual(yield* lock.headers(GATEWAY), {});
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("forgets a voice at whatever moment of being learned it is asked to", () => {
      const { files, layer } = setup(service({}));
      return Effect.gen(function* () {
        const lock = yield* VoiceLock.VoiceLock;
        for (let moment = 0; moment < 40; moment += 1) {
          yield* lock.learnAgain;
          yield* lock.learnFrom({ pcm: tone(14), text: "What is blocked today?", at: 0 });
          for (let turn = 0; turn < moment; turn += 1) yield* Effect.yieldNow;
          yield* lock.change({ action: "delete" });
          yield* settle;
          assert.deepEqual([...files.keys()], ["workbench-voice-lock-forgotten"], `${moment}`);
        }
      }).pipe(Effect.provide(layer));
    });

    it.effect("hears a call out again without the voiceprint once it listens to everyone", () => {
      const { requests, layer } = setup(({ url }) =>
        url.endsWith("/v1/voiceprint")
          ? Response.json({ voiceprint: PRINT })
          : requests.at(-1)?.voiceprint === undefined
            ? Response.json({ text: "What is blocked?" })
            : Response.json({ text: "", speaker: "other" }),
      );
      return Effect.gen(function* () {
        const lock = yield* VoiceLock.VoiceLock;
        const voice = yield* VoiceConversation.VoiceConversation;
        yield* lock.change(enrollment);
        yield* lock.callStarted("call");
        const listen = voice.localTranscribe({ audioBase64: tone(2).toString("base64") });
        for (const text of ["", "", "What is blocked?"]) {
          yield* TestClock.adjust("10 seconds");
          assert.strictEqual((yield* listen).text, text);
        }
      }).pipe(Effect.provide(layer));
    });
  });

  describe("who said it", () => {
    /** A call in which the service answers with `answer.now`, and what the lock then says of words. */
    const surely = { clear: true, score: 0.7, ending: 0.7, lowest: 0.7 };
    const inCall = <A, E>(
      body: (call: {
        readonly lock: VoiceLock.VoiceLock["Service"];
        /** Every recording sounds different, unless it is the one with this number. */
        readonly hear: (
          text: string,
          speaker?: string,
          /** Without it, an owner is surely the owner. */
          sure?: {
            readonly clear?: boolean;
            readonly score?: number | null;
            readonly ending?: number | null;
            readonly lowest?: number | null;
            readonly too_long?: boolean;
          },
          audio?: number,
        ) => Effect.Effect<void>;
        readonly by: (text: string) => Effect.Effect<string>;
        readonly files: Map<string, Uint8Array>;
      }) => Effect.Effect<A, E>,
      wait?: () => Effect.Effect<void>,
    ) => {
      let now: object = {};
      let recorded = 100;
      const { files, layer } = setup(
        () => Response.json({ voiceprint: PRINT, seconds: 14, ...now }),
        wait,
      );
      return Effect.gen(function* () {
        const lock = yield* VoiceLock.VoiceLock;
        const voice = yield* VoiceConversation.VoiceConversation;
        yield* lock.callStarted("call");
        return yield* body({
          lock,
          files,
          hear: (text, speaker, sure = speaker === "owner" ? surely : {}, audio = ++recorded) => {
            now = { text, speaker, ...sure };
            return voice
              .localTranscribe({ audioBase64: Buffer.alloc(64_000, audio).toString("base64") })
              .pipe(
                // The call hears the words, however sure it is.
                Effect.tap((heard) => Effect.sync(() => assert.equal(heard.text, text))),
                Effect.asVoid,
                Effect.orDie,
              );
          },
          by: (text) => lock.whoSaid(text).pipe(Effect.map(({ by }) => by)),
        });
      }).pipe(Effect.provide(layer));
    };

    it.effect("is the owner only when these very words were heard in the enrolled voice", () =>
      inCall(({ lock, hear, by }) =>
        Effect.gen(function* () {
          yield* lock.change(enrollment);
          assert.equal(yield* by("Open Notes."), "unknown");
          yield* hear("Open Notes.", "owner");
          assert.equal(yield* by("open notes"), "owner");
          assert.equal(yield* by("Open Notes and Slack"), "unknown");
          for (const [speaker, who] of [
            ["unsure", "unclear"],
            ["other", "unknown"],
            [undefined, "unknown"],
            ["none", "unknown"],
            // The service could not read the voice it was given.
            ["unchecked", "not_set_up"],
          ] as const) {
            yield* hear("Scroll down.", speaker);
            assert.equal(yield* by("Scroll down."), who, String(speaker));
          }
        }),
      ),
    );

    it.effect("needs a surer match than a call does to listen", () =>
      inCall(({ lock, hear, by }) =>
        Effect.gen(function* () {
          yield* lock.change(enrollment);
          for (const [sure, who] of [
            [{ ...surely, score: VoiceLock.COMMAND_ALIKE }, "owner"],
            [{ ...surely, score: VoiceLock.COMMAND_ALIKE - 0.001 }, "unclear"],
            [{ ...surely, clear: false }, "unclear"],
            [{ score: 0.7, ending: 0.7, lowest: 0.7 }, "unclear"],
            // Somebody else finished the sentence.
            [{ ...surely, ending: VoiceLock.COMMAND_ENDING_ALIKE }, "owner"],
            [{ ...surely, ending: VoiceLock.COMMAND_ENDING_ALIKE - 0.001 }, "unclear"],
            // Somebody else said another part of it.
            [{ ...surely, lowest: VoiceLock.COMMAND_LOWEST_ALIKE }, "owner"],
            [{ ...surely, lowest: VoiceLock.COMMAND_LOWEST_ALIKE - 0.001 }, "unclear"],
            // Services from before they told parts of a sentence apart, or said how sure they are.
            [{ clear: true, score: 0.7, ending: 0.7 }, "unclear"],
            [{ clear: true, score: 0.7, lowest: 0.7 }, "unclear"],
            [{ clear: true, ending: 0.7, lowest: 0.7 }, "unclear"],
            [{ ...surely, score: null }, "unclear"],
            [{ ...surely, ending: null }, "unclear"],
            [{ ...surely, lowest: null }, "unclear"],
            [{ clear: true, score: 0.7 }, "unclear"],
            [{}, "unclear"],
            // Too long to look at its parts.
            [{ clear: true, score: 0.7, too_long: true }, "too_long"],
          ] as const) {
            yield* hear("Open Notes.", "owner", sure);
            assert.equal(yield* by("Open Notes."), who, NodeUtil.inspect(sure));
          }
          // How alike somebody else is does not matter.
          yield* hear("Open Notes.", "other", surely);
          assert.equal(yield* by("Open Notes."), "unknown");
        }),
      ),
    );

    it.effect("takes the latest hearing of the same words, and forgets it in time", () =>
      inCall(({ lock, hear, by }) =>
        Effect.gen(function* () {
          yield* lock.change(enrollment);
          yield* hear("Open Notes.", "owner");
          const first = yield* lock.whoSaid("Open Notes.");
          assert.deepEqual(yield* lock.whoSaid("Open Notes."), first);
          yield* hear("Open Notes.", "unsure");
          assert.equal(yield* by("Open Notes."), "unclear");
          yield* hear("Open Notes.", "owner");
          const again = yield* lock.whoSaid("Open Notes.");
          assert.equal(again.by, "owner");
          assert.notEqual(again.recording, first.recording);
          yield* TestClock.adjust("16 seconds");
          assert.equal(yield* by("Open Notes."), "unknown");
        }),
      ),
    );

    it.effect("counts every recording of words that were used as used, also a late one", () => {
      const asked = Deferred.makeUnsafe<void>();
      const answer = Deferred.makeUnsafe<void>();
      let isSlow = false;
      return inCall(
        ({ lock, hear }) =>
          Effect.gen(function* () {
            yield* lock.change(enrollment);
            yield* hear("Undo that.", "owner", undefined, 1);
            yield* hear("Undo that.", "owner", undefined, 2);
            yield* hear("Scroll down.", "owner");
            assert.equal((yield* lock.whoSaid("Undo that.")).used, false);
            // One more recording of it is still being written down when the command runs.
            isSlow = true;
            const slow = yield* Effect.forkChild(hear("Undo that.", "owner", undefined, 3));
            yield* Deferred.await(asked);
            isSlow = false;
            const sentAt = yield* Clock.currentTimeMillis;
            // Said again at once: this one comes in while the first command is still beginning.
            yield* TestClock.adjust("1 second");
            yield* hear("Page down.", "owner");
            yield* lock.useWords("undo that", sentAt);
            yield* lock.useWords("page down", sentAt);
            assert.equal((yield* lock.whoSaid("Page down.")).used, false);
            assert.equal((yield* lock.whoSaid("Undo that.")).used, true);
            assert.equal((yield* lock.whoSaid("Scroll down.")).used, false);
            yield* Deferred.succeed(answer, undefined);
            yield* Fiber.join(slow);
            assert.equal((yield* lock.whoSaid("Undo that.")).used, true);
            // Sent in once more afterwards, the same audio is still the same words.
            yield* TestClock.adjust("1 second");
            yield* hear("Undo that.", "owner", undefined, 1);
            assert.equal((yield* lock.whoSaid("Undo that.")).used, true);
            // Really said again, it is a new command.
            yield* hear("Undo that.", "owner");
            const again = yield* lock.whoSaid("Undo that.");
            assert.deepEqual([again.by, again.used], ["owner", false]);
          }),
        () =>
          isSlow
            ? Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(answer)))
            : Effect.void,
      );
    });

    it.effect("says that a voice must be set up when none is, or it is paused", () =>
      inCall(({ lock, hear, by }) =>
        Effect.gen(function* () {
          yield* hear("Open Notes.");
          assert.equal(yield* by("Open Notes."), "not_set_up");
          yield* lock.change(enrollment);
          yield* lock.change({ action: "set", on: false });
          yield* hear("Open Notes.");
          assert.equal(yield* by("Open Notes."), "not_set_up");
        }),
      ),
    );

    it.effect("does not count words heard in a voice that was replaced since", () =>
      inCall(({ lock, hear, by, files }) =>
        Effect.gen(function* () {
          yield* lock.change(enrollment);
          yield* hear("Open Notes.", "owner");
          for (const [name, bytes] of files)
            files.set(
              name,
              new TextEncoder().encode(
                new TextDecoder().decode(bytes).replace(PRINT, `campp-lm-1:${"B".repeat(1368)}`),
              ),
            );
          assert.equal(yield* by("Open Notes."), "unknown");
        }),
      ),
    );

    it.effect("trusts a voice it learned by itself only once a later call clearly has it", () =>
      inCall(({ lock, hear, by, files }) =>
        Effect.gen(function* () {
          yield* lock.change(enrollment);
          for (const [name, bytes] of files)
            files.set(
              name,
              new TextEncoder().encode(
                new TextDecoder().decode(bytes).replace('"on":true', '"on":true,"unproven":true'),
              ),
            );
          yield* hear("Open Notes.", "owner", { ...surely, clear: false });
          assert.equal(yield* by("Open Notes."), "new_voice");
          yield* hear("Open Notes.", "owner");
          assert.equal(yield* by("Open Notes."), "owner");
        }),
      ),
    );

    it.effect("knows nobody in a call that listens to everyone", () =>
      inCall(({ lock, hear, by }) =>
        Effect.gen(function* () {
          yield* lock.change(enrollment);
          for (let i = 0; i < 7; i += 1) {
            yield* TestClock.adjust("10 seconds");
            yield* hear("Something else.", "other");
          }
          yield* TestClock.adjust("10 seconds");
          yield* hear("Open Notes.", "owner");
          assert.equal(yield* by("Open Notes."), "unknown");
        }),
      ),
    );

    it.effect("writes down what anyone said, for one question only", () => {
      const { requests, layer } = setup(() =>
        Response.json({ voiceprint: PRINT, seconds: 14, text: "Stop.", speaker: "owner" }),
      );
      return Effect.gen(function* () {
        const lock = yield* VoiceLock.VoiceLock;
        const voice = yield* VoiceConversation.VoiceConversation;
        yield* lock.callStarted("call");
        yield* lock.change(enrollment);
        const clip = { audioBase64: Buffer.alloc(64_000).toString("base64") };
        assert.equal(yield* voice.wordsOfAnyone(clip), "Stop.");
        assert.equal(requests.at(-1)?.voiceprint, undefined);
        assert.equal((yield* lock.whoSaid("Stop.")).by, "unknown");
        assert.equal(yield* lock.recordingOf("Stop."), null);
      }).pipe(Effect.provide(layer));
    });
  });
});
