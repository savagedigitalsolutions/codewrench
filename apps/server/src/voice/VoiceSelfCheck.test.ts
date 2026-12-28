import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, VoiceConversationError } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig, layerTest as configLayer } from "../config.ts";
import * as DirectorHealthPush from "../director/DirectorHealthPush.ts";
import * as DevicePush from "../push/DevicePush.ts";
import * as ScoutWorld from "../director/ScoutWorld.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as VoiceCallQuality from "./voiceCallQuality.ts";
import * as VoiceConversation from "./VoiceConversation.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";
import * as VoiceSelfCheck from "./VoiceSelfCheck.ts";

type Part = "listening" | "thinking" | "speaking";
const failed = Effect.fail(new VoiceConversationError({ reason: "provider" }));
const missing = Effect.fail(new VoiceConversationError({ reason: "not_configured" }));

/** The check over its real alerts and call counting, with a voice whose parts can be broken. */
const withVoice = <A, E, R>(
  use: (
    voice: {
      readonly broken: Set<Part>;
      readonly used: Part[];
      /** Speech that is asked for waits for this. */
      hold: Effect.Effect<void>;
      configured: boolean;
      /** The voice server was taken out of the setup, which is no outage. */
      removed: boolean;
      /** The model is answering somebody. */
      busy: boolean;
      /** Somebody picked a provider for calls. */
      picked: boolean;
      /** Alerts that are sent wait for this. */
      sending: Effect.Effect<void>;
      readonly replies: (string | undefined)[];
      readonly pushed: { title: string; body: string }[];
    },
    check: Effect.Effect<void>,
  ) => Effect.Effect<A, E, R>,
  voiceDirectorCall = true,
) =>
  Effect.suspend(() => {
    const voice = {
      broken: new Set<Part>(),
      used: [] as Part[],
      hold: Effect.void as Effect.Effect<void>,
      configured: true,
      removed: false,
      busy: false,
      picked: false,
      sending: Effect.void as Effect.Effect<void>,
      replies: [] as (string | undefined)[],
      pushed: [] as { title: string; body: string }[],
    };
    const part = <B>(name: Part, works: B) =>
      Effect.suspend(() => {
        voice.used.push(name);
        if (voice.removed && name !== "thinking") return missing;
        return voice.broken.has(name) ? failed : Effect.succeed(works);
      });
    return Effect.gen(function* () {
      const { check } = yield* VoiceSelfCheck.make;
      return yield* use(voice, check);
    }).pipe(
      Effect.provide(
        VoiceCallQuality.layer.pipe(
          Layer.provideMerge(DirectorHealthPush.layer),
          Layer.provide(Layer.mock(ScoutWorld.ScoutWorld)({})),
          Layer.provide(
            Layer.mock(DevicePush.DevicePush)({
              sendSummary: ({ title, body }) =>
                Effect.suspend(() => voice.sending).pipe(
                  Effect.map(() => {
                    voice.pushed.push({ title, body });
                    return "sent" as const;
                  }),
                ),
            }),
          ),
          Layer.provideMerge(
            Layer.mock(VoiceConversation.VoiceConversation)({
              status: Effect.sync(() => ({
                configured: false,
                elevenLabsConfigured: false,
                geminiConfigured: false,
                localConfigured: voice.configured,
              })),
              localSpeak: ({ reply }) =>
                Effect.suspend(() => {
                  voice.replies.push(reply);
                  return voice.hold;
                }).pipe(
                  Effect.andThen(part("speaking", { audioBase64: "AAAA", sampleRate: 24_000 })),
                ),
              wordsOfAnyone: () => part("listening", "Director, what day is it today?"),
            }),
          ),
          Layer.provideMerge(
            Layer.succeed(VoiceDirectorLlm.VoiceDirectorLlm, {
              capacitySnapshot: () => ({
                dedicated: voice.busy ? "interactive" : "idle",
                background: "idle",
              }),
              callModel: Effect.sync(() => ({
                ready: voice.picked,
                local: !voice.picked,
                chosen: voice.picked ? ProviderInstanceId.make("codex") : null,
                choices: [],
              })),
              respond: () =>
                part("thinking", { kind: "answer", speech: "It is Tuesday." } as const).pipe(
                  Effect.orElseSucceed(() => null),
                ),
            }),
          ),
          Layer.provideMerge(
            ServerSettingsService.layerTest({ director2: { enabled: true, voiceDirectorCall } }),
          ),
          Layer.provideMerge(configLayer(process.cwd(), { prefix: "voice-self-check-" })),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );
  });

describe("the voice check between calls", () => {
  it.effect("does not spend the plan of a provider picked for calls", () =>
    withVoice((voice, check) =>
      Effect.gen(function* () {
        voice.picked = true;
        voice.broken.add("thinking");
        yield* check;
        yield* check;
        assert.notInclude(voice.used, "thinking");
        assert.include(voice.used, "speaking");
        assert.isEmpty(voice.pushed);
      }),
    ),
  );

  it.effect.each([
    ["listening", "Director Calls Are Not Working", "the Director cannot hear you"],
    ["thinking", "Director Calls Are Not Working", "the Director cannot work out an answer"],
    // A phone or computer can still speak by itself.
    ["speaking", "The Director's Voice Is Down", "the server's voice is down"],
  ] as const)(
    "alerts once when %s fails twice in a row, and once when it is back",
    ([part, title, means]) =>
      withVoice((voice, check) =>
        Effect.gen(function* () {
          yield* check;
          // One bad moment is not an outage.
          voice.broken.add(part);
          yield* check;
          voice.broken.clear();
          yield* check;
          voice.broken.add(part);
          yield* check;
          assert.isEmpty(voice.pushed);
          yield* check;
          yield* check;
          assert.lengthOf(voice.pushed, 1);
          assert.strictEqual(voice.pushed[0]!.title, title);
          assert.include(voice.pushed[0]!.body, `On a call, ${means}.`);
          voice.broken.clear();
          yield* check;
          yield* check;
          assert.deepStrictEqual(
            voice.pushed.map(({ title }) => title),
            [title, "Director Calls Work Again"],
          );
        }),
      ),
  );

  it.effect("names every part that is down", () =>
    withVoice((voice, check) =>
      Effect.gen(function* () {
        yield* check;
        voice.broken.add("listening").add("speaking");
        yield* check;
        yield* check;
        assert.include(
          voice.pushed[0]!.body,
          "the Director cannot hear you and the server's voice is down",
        );
      }),
    ),
  );

  it.effect("counts a service that hangs as failed, and goes on to the others", () =>
    withVoice((voice, check) =>
      Effect.gen(function* () {
        yield* check;
        for (let look = 0; look < 2; look++) {
          const reached = yield* Deferred.make<void>();
          voice.hold = Effect.andThen(Deferred.succeed(reached, undefined), Effect.never);
          const looking = yield* Effect.forkChild(check, { startImmediately: true });
          yield* Deferred.await(reached);
          yield* TestClock.adjust("30 seconds");
          yield* Fiber.join(looking);
        }
        assert.include(voice.pushed[0]!.body, "the server's voice is down");
      }),
    ),
  );

  it.effect("does nothing where calls are off or no voice is set up", () =>
    Effect.gen(function* () {
      yield* withVoice(
        (voice, check) =>
          Effect.gen(function* () {
            yield* check;
            assert.isEmpty(voice.used);
          }),
        false,
      );
      yield* withVoice((voice, check) =>
        Effect.gen(function* () {
          voice.configured = false;
          yield* check;
          assert.isEmpty(voice.used);
        }),
      );
    }),
  );

  it.effect("alerts nobody until voice has worked here once", () =>
    withVoice((voice, check) =>
      Effect.gen(function* () {
        voice.broken.add("speaking");
        for (let look = 0; look < 3; look++) yield* check;
        assert.isEmpty(voice.pushed);
        const fs = yield* FileSystem.FileSystem;
        const { stateDir } = yield* ServerConfig;
        const clip = `${stateDir}/voice-check-clip.txt`;
        assert.isFalse(yield* fs.exists(clip));
        voice.broken.clear();
        yield* check;
        assert.strictEqual(yield* fs.readFileString(clip), "AAAA");
        // From then on, a service that is down altogether is trouble too.
        voice.configured = false;
        voice.broken.add("listening");
        yield* check;
        yield* check;
        assert.lengthOf(voice.pushed, 1);
      }),
    ),
  );

  it.effect("stays out of a call, and gives way to one that starts", () =>
    withVoice((voice, check) =>
      Effect.gen(function* () {
        yield* check;
        const quality = yield* VoiceCallQuality.VoiceCallQuality;
        yield* quality.open("call-one");
        voice.used.length = 0;
        yield* check;
        assert.isEmpty(voice.used);
        yield* quality.close("call-one");

        // Two looks that a call cut short are not two failures.
        voice.broken.add("listening");
        for (const callId of ["call-two", "call-three"]) {
          const reached = yield* Deferred.make<void>();
          voice.hold = Effect.andThen(Deferred.succeed(reached, undefined), Effect.never);
          const looking = yield* Effect.forkChild(check, { startImmediately: true });
          yield* Deferred.await(reached);
          yield* quality.open(callId);
          yield* Fiber.join(looking);
          yield* quality.close(callId);
        }
        voice.hold = Effect.void;
        yield* check;
        assert.isEmpty(voice.pushed);
      }),
    ),
  );

  it.effect("gives way to speech in a quiet call, and is not held off by one that crashed", () =>
    withVoice((voice, check) =>
      Effect.gen(function* () {
        const quality = yield* VoiceCallQuality.VoiceCallQuality;
        yield* check;
        const { turns } = yield* quality.open("call-crashed");
        turns.lost = 1;
        voice.used.length = 0;
        yield* TestClock.adjust("9 minutes");
        yield* check;
        assert.isEmpty(voice.used);
        yield* TestClock.adjust("1 minute");
        yield* check;
        assert.include(voice.used, "thinking");
        assert.include(voice.pushed[0]!.body, "on a recent call");

        voice.used.length = 0;
        const reached = yield* Deferred.make<void>();
        voice.hold = Effect.andThen(Deferred.succeed(reached, undefined), Effect.never);
        const looking = yield* Effect.forkChild(check, { startImmediately: true });
        yield* Deferred.await(reached);
        yield* quality.hearing("call-crashed")(Effect.succeed({ text: "Hello?" }), true);
        yield* Fiber.join(looking);
        voice.hold = Effect.void;
        voice.used.length = 0;
        yield* check;
        assert.isEmpty(voice.used);
        assert.lengthOf(voice.pushed, 1);
      }),
    ),
  );

  it.effect("leaves a model alone that is answering, and learns nothing about it", () =>
    withVoice((voice, check) =>
      Effect.gen(function* () {
        voice.busy = true;
        yield* check;
        assert.notInclude(voice.used, "thinking");
        const fs = yield* FileSystem.FileSystem;
        const { stateDir } = yield* ServerConfig;
        assert.isFalse(yield* fs.exists(`${stateDir}/voice-check-clip.txt`));
        voice.busy = false;
        yield* check;
        voice.broken.add("thinking");
        yield* check;
        // Neither a failure nor a recovery.
        voice.busy = true;
        yield* check;
        assert.isEmpty(voice.pushed);
        voice.busy = false;
        yield* check;
        assert.lengthOf(voice.pushed, 1);
        voice.busy = true;
        yield* check;
        assert.lengthOf(voice.pushed, 1);
        // The speech service keeps one voice per reply name, so every look uses the same one.
        assert.deepStrictEqual([...new Set(voice.replies)], ["voice-check"]);
      }),
    ),
  );

  it.effect.each(["taken out", "switched off"] as const)(
    "ends an alert without a word once voice was %s",
    (how) =>
      withVoice((voice, check) =>
        Effect.gen(function* () {
          const settings = yield* ServerSettingsService;
          const { director2 } = yield* settings.getSettings;
          const calls = (voiceDirectorCall: boolean) =>
            settings.updateSettings({ director2: { ...director2, voiceDirectorCall } });
          yield* check;
          voice.broken.add("listening");
          yield* check;
          yield* check;
          assert.lengthOf(voice.pushed, 1);
          if (how === "taken out") voice.removed = true;
          else yield* calls(false);
          for (let look = 0; look < 3; look++) yield* check;
          assert.lengthOf(voice.pushed, 1);
          // Back again and working, there is no alert left to end.
          voice.broken.clear();
          voice.removed = false;
          yield* calls(true);
          yield* check;
          assert.lengthOf(voice.pushed, 1);
        }),
      ),
  );

  it.effect(
    "finishes an alert it began when a call starts, so the all-clear has one before it",
    () =>
      withVoice((voice, check) =>
        Effect.gen(function* () {
          const quality = yield* VoiceCallQuality.VoiceCallQuality;
          yield* check;
          voice.broken.add("listening");
          yield* check;
          const reached = yield* Deferred.make<void>();
          const sent = yield* Deferred.make<void>();
          voice.sending = Effect.andThen(
            Deferred.succeed(reached, undefined),
            Deferred.await(sent),
          );
          const looking = yield* Effect.forkChild(check, { startImmediately: true });
          yield* Deferred.await(reached);
          yield* quality.open("call-now");
          yield* Deferred.succeed(sent, undefined);
          yield* Fiber.join(looking);
          yield* quality.close("call-now");
          voice.broken.clear();
          yield* check;
          assert.deepStrictEqual(
            voice.pushed.map(({ title }) => title),
            ["Director Calls Are Not Working", "Director Calls Work Again"],
          );
        }),
      ),
  );

  it.effect("looks shortly after the start and then every 15 minutes, one look at a time", () =>
    withVoice((voice) =>
      Effect.gen(function* () {
        // With the alerts already read, a clip that needs no real file leaves only the clock to
        // wait for.
        const alerts = yield* DirectorHealthPush.DirectorHealthPush;
        yield* alerts.settle("voice-check", { title: "", body: "" });
        const clip = FileSystem.makeNoop({ readFileString: () => Effect.succeed("AAAA") });
        yield* VoiceSelfCheck.start.pipe(Effect.provideService(FileSystem.FileSystem, clip));
        const looks = () => voice.used.filter((part) => part === "listening").length;
        const slow = yield* Deferred.make<void>();
        voice.hold = Deferred.await(slow);
        yield* TestClock.adjust("119 seconds");
        assert.strictEqual(looks(), 0);
        yield* TestClock.adjust("1 second");
        assert.strictEqual(looks(), 1);

        // The next one is 15 minutes from when a slow one ended, not from when it began.
        yield* TestClock.adjust("20 seconds");
        yield* Deferred.succeed(slow, undefined);
        yield* TestClock.adjust("899 seconds");
        assert.strictEqual(looks(), 1);
        yield* TestClock.adjust("1 second");
        assert.strictEqual(looks(), 2);
      }),
    ),
  );
});
