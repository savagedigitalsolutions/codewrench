import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  VoiceConversationError,
  type VoiceDirectorStreamEvent,
  type VoiceDirectorStreamInput,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as DirectorStore from "../director/DirectorStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as VoiceConversation from "./VoiceConversation.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";
import * as VoiceDirectorStream from "./VoiceDirectorStream.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";

type Llm = VoiceDirectorLlm.VoiceDirectorLlm["Service"];
type Speak = VoiceConversation.VoiceConversation["Service"]["streamSpeech"];

const clip = { pcm: new Uint8Array([1, 0, 2, 0]), sampleRate: 44_100 };
const layer = (
  llm: Partial<Llm>,
  speak: Speak = () => Stream.make(clip, clip),
  on = true,
  memory = false,
  natural = false,
) =>
  VoiceDirectorStream.layer.pipe(
    Layer.provideMerge(VoiceDirectorTools.layer),
    Layer.provideMerge(
      Layer.succeed(VoiceDirectorLlm.VoiceDirectorLlm, {
        respond: () => Effect.succeed(null),
        ...llm,
      }),
    ),
    Layer.provideMerge(
      Layer.succeed(VoiceConversation.VoiceConversation, {
        streamSpeech: speak,
      } as unknown as VoiceConversation.VoiceConversation["Service"]),
    ),
    Layer.provideMerge(DirectorStore.layer),
    Layer.provideMerge(AgentWorkspace.layer),
    Layer.provideMerge(
      ServerSettingsService.layerTest({
        director2: {
          voiceDirectorCall: true,
          voiceDirectorConversation: on,
          voiceDirectorMemory: memory,
          voiceDirectorNaturalVoice: natural,
          enabled: true,
        },
      }),
    ),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(SqlitePersistenceMemory),
  );

const callId = "call-0001";
const openCall = Effect.gen(function* () {
  const stream = yield* VoiceDirectorStream.VoiceDirectorStream;
  const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
  const store = yield* DirectorStore.DirectorStore;
  yield* tools.turn({ callId, action: "start" });
  const turn = (text: string, extra: Partial<VoiceDirectorStreamInput["turn"]> = {}) =>
    stream.turn({
      turn: { callId, action: "utterance", text, ...extra },
      speech: { format: "pcm" },
    });
  return {
    store,
    stream,
    tools,
    turn,
    say: (text: string, extra?: Partial<VoiceDirectorStreamInput["turn"]>) =>
      Stream.runCollect(turn(text, extra)).pipe(
        Effect.map((events): ReadonlyArray<VoiceDirectorStreamEvent> => [...events]),
      ),
  };
});
const spoken = (events: ReadonlyArray<VoiceDirectorStreamEvent>) =>
  events.flatMap((event) => (event.type === "sentence" ? [event.text] : []));
const replyOf = (events: ReadonlyArray<VoiceDirectorStreamEvent>) => {
  const event = events.find((candidate) => candidate.type === "reply");
  assert(event?.type === "reply");
  return event.reply;
};
const kinds = (events: ReadonlyArray<VoiceDirectorStreamEvent>) =>
  events.map((event) => event.type);

describe("VoiceDirectorStream", () => {
  it.effect("says a reply that is already there, without asking a model", () => {
    let asked = 0;
    return Effect.gen(function* () {
      const call = yield* openCall;
      const reply = {
        handled: true,
        speech: "Opening Notes.",
        tool: null,
        screen: null,
        pending: false,
        directorThreadId: null,
        directorName: "Director",
      };
      const events = yield* Stream.runCollect(
        call.stream.turn(
          {
            turn: { callId, action: "utterance", text: "open Notes" },
            speech: { format: "pcm" },
          },
          Effect.succeed(reply),
        ),
      );
      assert.deepEqual(spoken([...events]), ["Opening Notes."]);
      assert.deepEqual(replyOf([...events]), reply);
      assert.equal(asked, 0);
    }).pipe(
      Effect.provide(
        layer({
          respond: () =>
            Effect.sync(() => {
              asked++;
              return null;
            }),
        }),
      ),
    );
  });

  it.effect("speaks a plain answer while the rest of it is still being written", () =>
    Effect.gen(function* () {
      const rest = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const call = yield* openCall;
        const heard: VoiceDirectorStreamEvent[] = [];
        const spokenEarly = yield* Deferred.make<void>();
        const turn = yield* call.turn("Director, what makes a good week?").pipe(
          Stream.runForEach((event) => {
            heard.push(event);
            return event.type === "spoken" ? Deferred.succeed(spokenEarly, undefined) : Effect.void;
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(spokenEarly);
        // Its audio is already out, at the rate the voice gave, before the answer is complete.
        assert.deepEqual(kinds(heard), ["sentence", "audio", "audio", "spoken"]);
        assert.include(heard[1], { sampleRate: 44_100, mimeType: "audio/pcm", index: 0 });
        yield* Deferred.succeed(rest, undefined);
        yield* Fiber.join(turn);
        assert.deepEqual(spoken(heard), ["Finished work.", "And no surprises."]);
        assert.equal(replyOf(heard).speech, "Finished work. And no surprises.");
        assert.equal(heard.at(-1)?.type, "done");
      }).pipe(
        Effect.provide(
          layer({
            converse: (_, say) =>
              say("Finished work.").pipe(
                Effect.andThen(Deferred.await(rest)),
                Effect.as({ kind: "answer" as const, speech: "Finished work. And no surprises." }),
              ),
          }),
        ),
      );
    }),
  );

  it.effect(
    "gives a confirmation whole, in its fixed words, and only a full yes carries it out",
    () =>
      Effect.gen(function* () {
        const reworded: string[] = [];
        yield* Effect.gen(function* () {
          const call = yield* openCall;
          const asked = yield* call.say("Pause the board");
          assert.isTrue(replyOf(asked).pending);
          // The reply comes first: nothing about a change is said before it is decided.
          assert.equal(asked[0]?.type, "reply");
          assert.equal(spoken(asked).join(" "), replyOf(asked).speech);

          // Talked over during the read-back: the yes only gets the question again.
          const early = yield* call.say("Director, confirm", { heard: "I'll" });
          assert.isTrue(replyOf(early).pending);
          assert.isFalse((yield* call.store.board).paused);

          const confirmed = yield* call.say("Director, confirm");
          assert.equal(replyOf(confirmed).speech, "Done. The Director is paused.");
          assert.isTrue((yield* call.store.board).paused);
          assert.isEmpty(reworded);
        }).pipe(
          Effect.provide(
            layer({
              word: ({ report }) => {
                reworded.push(report);
                return Effect.succeed(true);
              },
            }),
          ),
        );
      }),
  );

  it.effect.each(
    [
      "yes",
      "yes, do it",
      "go ahead",
      "confirm",
      "Sure.",
      "do it",
      "please go ahead",
      "Director, yes",
      "Director, sure",
      "Director, go for it",
      "Director, approve it",
      "cancel",
      "no, cancel that",
      "Director, what does that do?",
    ].flatMap((text) => [
      { text, extra: { heard: "I'll" } },
      { text, extra: { heard: "" } },
      { text, extra: {} },
    ]),
  )("carries nothing out on $text, however much was heard ($extra)", ({ text, extra }) =>
    Effect.gen(function* () {
      const call = yield* openCall;
      assert.isTrue(replyOf(yield* call.say("Pause the board")).pending);
      const answered = replyOf(yield* call.say(text, extra));
      assert.isFalse((yield* call.store.board).paused);
      // Unless the question was asked again, it is gone, and a later yes finds nothing.
      if (answered.pending) return;
      yield* call.say("Director, confirm");
      assert.isFalse((yield* call.store.board).paused);
    }).pipe(Effect.provide(layer({}))),
  );

  it.effect("drops a question that was cut off when told to cancel", () =>
    Effect.gen(function* () {
      const call = yield* openCall;
      yield* call.say("Pause the board");
      const dropped = replyOf(yield* call.say("cancel", { heard: "I'll" }));
      assert.isFalse(dropped.pending);
      assert.equal(dropped.speech, "Okay, I won't do that.");
    }).pipe(Effect.provide(layer({}))),
  );

  const status = "Director, what's the status of the board?";
  it.effect("words a report freshly, and says it plainly when the words would change it", () =>
    Effect.gen(function* () {
      const plain = yield* Effect.gen(function* () {
        return replyOf(yield* (yield* openCall).say(status)).speech;
      }).pipe(Effect.provide(layer({})));

      const withWords = (words: string) =>
        Effect.gen(function* () {
          return spoken(yield* (yield* openCall).say(status)).join(" ");
        }).pipe(
          Effect.provide(layer({ word: (_, onText) => onText(words).pipe(Effect.as(true)) })),
        );
      const fixed = yield* withWords("");
      assert.equal(fixed, plain);
      // A made-up number stops the wording, and the report is said as it was written.
      assert.equal(yield* withWords("There are 41 items running. "), plain);
      const fresh = `Right now, ${plain.charAt(0).toLowerCase()}${plain.slice(1)}`;
      assert.isTrue((yield* withWords(fresh)).startsWith("Right now, "));
    }),
  );

  it.effect("does not wait for slow wording", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const call = yield* openCall;
        const turn = yield* call.say(status).pipe(Effect.forkChild);
        yield* Deferred.await(asked);
        yield* TestClock.adjust("900 millis");
        const events = yield* Fiber.join(turn);
        assert.equal(spoken(events).join(" "), replyOf(events).speech);
      }).pipe(
        Effect.provide(
          layer({
            word: () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never)),
          }),
        ),
      );
    }),
  );

  it.effect("holds attention with one short phrase, never the same twice running", () =>
    Effect.gen(function* () {
      const lookups: Deferred.Deferred<void>[] = [];
      let begun = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const call = yield* openCall;
        const fillers: string[] = [];
        for (let round = 0; round < 6; round++) {
          begun = yield* Deferred.make<void>();
          const heard = yield* Deferred.make<void>();
          const events: VoiceDirectorStreamEvent[] = [];
          const turn = yield* call.turn("Director, what makes a good week?").pipe(
            Stream.runForEach((event) => {
              events.push(event);
              return event.type === "spoken" ? Deferred.succeed(heard, undefined) : Effect.void;
            }),
            Effect.forkChild,
          );
          yield* Deferred.await(begun);
          yield* TestClock.adjust("1299 millis");
          assert.isEmpty(events);
          yield* TestClock.adjust("1 millis");
          yield* Deferred.await(heard);
          yield* Deferred.succeed(lookups.at(-1)!, undefined);
          yield* Fiber.join(turn);
          const [first, ...rest] = events.filter((event) => event.type === "sentence");
          assert.isTrue(first?.filler);
          assert.deepEqual(
            rest.map((event) => event.text),
            ["A calm one."],
          );
          assert.notEqual(first?.text, fillers.at(-1));
          fillers.push(first!.text);
          // It is not part of the answer.
          assert.equal(replyOf(events).speech, "A calm one.");
        }
      }).pipe(
        Effect.provide(
          layer({
            converse: () =>
              Effect.gen(function* () {
                const lookup = yield* Deferred.make<void>();
                lookups.push(lookup);
                yield* Deferred.succeed(begun, undefined);
                yield* Deferred.await(lookup);
                return { kind: "answer" as const, speech: "A calm one." };
              }),
          }),
        ),
      );
    }),
  );

  describe("the phrase that holds attention", () => {
    const answers = (wait: Effect.Effect<void>, begun?: Deferred.Deferred<void>) => ({
      converse: () =>
        (begun ? Deferred.succeed(begun, undefined) : Effect.void).pipe(
          Effect.andThen(wait),
          Effect.as({ kind: "answer" as const, speech: "A calm one." }),
        ),
    });
    const question = "Director, what makes a good week?";

    it.effect("counts from the end of the person's words, and as no answer to them", () =>
      Effect.gen(function* () {
        const begun = yield* Deferred.make<void>();
        const held = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const call = yield* openCall;
          const times: Array<readonly [string, number]> = [];
          Object.assign(call.tools, {
            noteTime: (_: string, kind: string, ms: number) => times.push([kind, ms]),
          });
          const events: VoiceDirectorStreamEvent[] = [];
          const turn = yield* call.stream
            .turn({
              turn: { callId, action: "utterance", text: question },
              speech: { format: "pcm" },
              timing: { requestSentMs: 500 },
            })
            .pipe(
              Stream.runForEach((event) => {
                events.push(event);
                return event.type === "spoken" ? Deferred.succeed(held, undefined) : Effect.void;
              }),
              Effect.forkChild,
            );
          yield* Deferred.await(begun);
          yield* TestClock.adjust("799 millis");
          assert.isEmpty(events);
          yield* TestClock.adjust("1 millis");
          yield* Deferred.await(held);
          assert.deepEqual(kinds(events), ["sentence", "audio", "audio", "spoken"]);
          assert.isEmpty(times);
          yield* TestClock.adjust("1200 millis");
          yield* Fiber.join(turn);
          assert.deepEqual(times, [
            ["firstSound", 2_500],
            ["replyStart", 2_500],
          ]);
        }).pipe(Effect.provide(layer(answers(Effect.sleep("2 seconds"), begun))));
      }),
    );

    it.effect("is dropped when the answer comes before its first sound", () =>
      Effect.gen(function* () {
        const making = yield* Deferred.make<void>();
        const begun = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const call = yield* openCall;
          const turn = yield* Effect.forkChild(call.say(question));
          yield* Deferred.await(begun);
          yield* TestClock.adjust("1300 millis");
          yield* Deferred.await(making);
          yield* TestClock.adjust("100 millis");
          const events = yield* Fiber.join(turn);
          assert.deepEqual(spoken(events), ["A calm one."]);
          assert.deepEqual(
            events.map((event) => ("index" in event ? event.index : 0)),
            events.map(() => 0),
          );
        }).pipe(
          Effect.provide(
            layer(answers(Effect.sleep("1400 millis"), begun), ({ text }) =>
              text === "A calm one."
                ? Stream.make(clip, clip)
                : Stream.fromEffect(
                    Deferred.succeed(making, undefined).pipe(Effect.andThen(Effect.never)),
                  ),
            ),
          ),
        );
      }),
    );

    it.effect("never comes before silence, for words nobody said to the Director", () =>
      Effect.gen(function* () {
        const begun = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const call = yield* openCall;
          yield* call.say("Director, what's the status of the board?");
          const turn = yield* Effect.forkChild(call.say("Would music make the video better?"));
          yield* Deferred.await(begun);
          yield* TestClock.adjust("5 seconds");
          const events = yield* Fiber.join(turn);
          assert.isEmpty(spoken(events));
          assert.isTrue(replyOf(events).ignored);
        }).pipe(
          Effect.provide(
            layer({
              converse: (_, _say, options) =>
                Deferred.succeed(begun, undefined).pipe(
                  Effect.andThen(Effect.sleep("4 seconds")),
                  Effect.andThen(Effect.sync(() => (options?.unmet?.("not_for_me"), null))),
                ),
            }),
          ),
        );
      }),
    );
  });

  describe("a turn that runs out of time", () => {
    const TOO_SLOW = "My language model took too long to answer that. Please ask me again.";
    /** Every board change takes this long once it has begun. */
    const slowly = (store: DirectorStore.DirectorStore["Service"], ms: number) => {
      const { command } = store;
      const begun = Deferred.makeUnsafe<void>();
      Object.assign(store, {
        command: (...args: Parameters<typeof command>) =>
          Deferred.succeed(begun, undefined).pipe(
            Effect.andThen(Effect.sleep(ms)),
            Effect.andThen(command(...args)),
          ),
      });
      return Deferred.await(begun);
    };

    it.effect("reports a change that had begun as done, however late", () =>
      Effect.gen(function* () {
        const call = yield* openCall;
        yield* call.say("Pause the board");
        const begun = slowly(call.store, 15_000);
        const turn = yield* Effect.forkChild(call.say("Director, confirm"));
        yield* begun;
        yield* TestClock.adjust("14 seconds");
        assert.isUndefined(turn.pollUnsafe());
        yield* TestClock.adjust("1 second");
        const events = yield* Fiber.join(turn);
        assert.equal(replyOf(events).speech, "Done. The Director is paused.");
        assert.notInclude(spoken(events), TOO_SLOW);
        assert.isTrue((yield* call.store.board).paused);
      }).pipe(Effect.provide(layer({}))),
    );

    it.effect("does nothing at all when it was still waiting for its place", () =>
      Effect.gen(function* () {
        const call = yield* openCall;
        yield* call.tools.turn({ callId: "call-0002", action: "start" });
        yield* call.say("Pause the board");
        const begun = slowly(call.store, 20_000);
        const first = yield* Effect.forkChild(call.say("Director, confirm"));
        yield* begun;
        const second = yield* Effect.forkChild(
          Stream.runCollect(
            call.stream.turn({
              turn: {
                callId: "call-0002",
                action: "utterance",
                text: "Director, resume the board",
              },
            }),
          ),
        );
        yield* TestClock.adjust("12 seconds");
        const late = [...(yield* Fiber.join(second))];
        assert.equal(replyOf(late).speech, TOO_SLOW);
        assert.isFalse(replyOf(late).pending);
        yield* TestClock.adjust("8 seconds");
        assert.equal(replyOf(yield* Fiber.join(first)).speech, "Done. The Director is paused.");
        yield* TestClock.adjust("1 minute");
        assert.isTrue((yield* call.store.board).paused);
      }).pipe(Effect.provide(layer({}))),
    );

    it.effect("leaves no question open when the words after it were lost", () =>
      Effect.gen(function* () {
        const call = yield* openCall;
        const other = (turn: Partial<VoiceDirectorStreamInput["turn"]>) =>
          call.tools.turn({ callId: "call-0002", action: "utterance", ...turn });
        yield* other({ action: "start" });
        yield* other({ text: "Pause the board" });
        yield* call.say("Pause the board");
        let changes = 0;
        const { command } = call.store;
        Object.assign(call.store, {
          command: (...args: Parameters<typeof command>) => {
            changes++;
            return command(...args);
          },
        });
        const begun = slowly(call.store, 20_000);
        const first = yield* Effect.forkChild(other({ text: "Director, confirm" }));
        yield* begun;
        const lost = yield* Effect.forkChild(call.say("No, leave it running"));
        yield* TestClock.adjust("12 seconds");
        assert.equal(replyOf(yield* Fiber.join(lost)).speech, TOO_SLOW);
        yield* TestClock.adjust("8 seconds");
        assert.equal((yield* Fiber.join(first)).speech, "Done. The Director is paused.");
        const late = yield* Effect.forkChild(call.say("Director, confirm"));
        yield* TestClock.adjust("30 seconds");
        assert.isFalse(replyOf(yield* Fiber.join(late)).pending);
        assert.equal(changes, 1);
      }).pipe(Effect.provide(layer({}))),
    );

    it.effect("does not touch a call whose earlier turn is still making a change", () =>
      Effect.gen(function* () {
        const call = yield* openCall;
        yield* call.say("Pause the board");
        const begun = slowly(call.store, 20_000);
        const first = yield* Effect.forkChild(
          call.tools.turn({
            callId,
            action: "utterance",
            text: "Director, confirm",
          }),
        );
        yield* begun;
        const lost = yield* Effect.forkChild(call.say("What needs me?"));
        yield* TestClock.adjust("12 seconds");
        assert.equal(replyOf(yield* Fiber.join(lost)).speech, TOO_SLOW);
        yield* TestClock.adjust("8 seconds");
        assert.equal((yield* Fiber.join(first)).speech, "Done. The Director is paused.");
        // The call still knows both answers, in the order in which they were given.
        yield* call.tools.turn({ callId, action: "end" });
        const { events } = yield* call.store.eventsPage({ kindPrefix: "voice.call" });
        assert.include(
          events[0]!.detail,
          [
            "User: Director, confirm",
            "Voice: Done. The Director is paused.",
            "User: What needs me?",
            `Voice: ${TOO_SLOW}`,
          ].join("\\n"),
        );
      }).pipe(Effect.provide(layer({}))),
    );

    it.effect(
      "is told with the next answer when it was cancelled and the change went through",
      () =>
        Effect.gen(function* () {
          const call = yield* openCall;
          yield* call.say("Pause the board");
          const begun = slowly(call.store, 1_000);
          const turn = yield* Effect.forkChild(call.say("Director, confirm"));
          yield* begun;
          yield* Fiber.interrupt(turn);
          yield* TestClock.adjust("1 second");
          assert.isTrue((yield* call.store.board).paused);
          const next = yield* call.say("Director, what's the status of the board?", { heard: "" });
          assert.isTrue(replyOf(next).speech.startsWith("Done. The Director is paused."));
        }).pipe(Effect.provide(layer({}))),
    );
  });

  it.effect.each(["Stop.", "Director, stop!", "Hold on a second.", "Never mind.", "Wait, wait."])(
    "only goes quiet on %s, and leaves the question that waits as it was",
    (text) =>
      Effect.gen(function* () {
        const call = yield* openCall;
        yield* call.say("Pause the board");
        const quiet = yield* call.say(text, { heard: "I'll" });
        assert.isEmpty(spoken(quiet));
        assert.isTrue(replyOf(quiet).pending);
        assert.isUndefined(replyOf(quiet).ignored);
        // The question was cut off, so a yes to it asks it again and approves nothing.
        assert.isTrue(replyOf(yield* call.say("Director, confirm")).pending);
        assert.isFalse((yield* call.store.board).paused);
        yield* call.say("Director, confirm");
        assert.isTrue((yield* call.store.board).paused);
      }).pipe(Effect.provide(layer({}))),
  );

  it.effect("stops the model when the person talks over it, and remembers what was heard", () =>
    Effect.gen(function* () {
      const stopped = yield* Deferred.make<void>();
      const histories: string[][] = [];
      yield* Effect.gen(function* () {
        const call = yield* openCall;
        yield* call.turn("Director, what makes a good week?").pipe(
          Stream.takeUntil((event) => event.type === "spoken"),
          Stream.runDrain,
        );
        yield* Deferred.await(stopped);
        const next = yield* call.say("Director, why is that?", { heard: "Finished" });
        assert.equal(replyOf(next).speech, "Because it is calm.");
        assert.include(histories[1] ?? [], "Finished (cut off here by the owner)");
        assert.notInclude(histories[1]!.join(" "), "Finished work");
      }).pipe(
        Effect.provide(
          layer({
            converse: (input, say) => {
              histories.push(input.history.map((entry) => entry.text));
              return histories.length === 1
                ? say("Finished work.").pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
                  )
                : Effect.succeed({ kind: "answer" as const, speech: "Because it is calm." });
            },
          }),
        ),
      );
    }),
  );

  it.effect("keeps the answer on screen when no voice can be made", () =>
    Effect.gen(function* () {
      const call = yield* openCall;
      const events = yield* call.say(status);
      const lines = spoken(events);
      assert.equal(lines.join(" "), replyOf(events).speech);
      assert.lengthOf(
        events.filter((event) => event.type === "spoken" && !event.spoken),
        lines.length,
      );
      assert.equal(events.at(-1)?.type, "done");
    }).pipe(
      Effect.provide(
        layer({}, () => Stream.fail(new VoiceConversationError({ reason: "provider" }))),
      ),
    ),
  );

  const broken = Stream.fail(new VoiceConversationError({ reason: "provider" }));

  it.effect("does not take a yes to a read-back whose voice broke off", () => {
    let failing = true;
    return Effect.gen(function* () {
      const call = yield* openCall;
      const asked = yield* call.say("Pause the board");
      assert.isTrue(replyOf(asked).pending);
      assert.include(kinds(asked), "audio");
      assert.isFalse(asked.some((event) => event.type === "spoken" && event.spoken));
      failing = false;
      assert.isTrue(replyOf(yield* call.say("Director, confirm")).pending);
      assert.isFalse((yield* call.store.board).paused);
      assert.isFalse(replyOf(yield* call.say("Director, confirm")).pending);
      assert.isTrue((yield* call.store.board).paused);
    }).pipe(
      Effect.provide(
        layer({}, () =>
          failing ? Stream.make(clip).pipe(Stream.concat(broken)) : Stream.make(clip, clip),
        ),
      ),
    );
  });

  it.effect("takes a yes when the device says it read all of what the server could not", () =>
    Effect.gen(function* () {
      const call = yield* openCall;
      yield* call.say("Pause the board");
      assert.isTrue(replyOf(yield* call.say("Director, confirm")).pending);
      const asked = replyOf(yield* call.say("Director, confirm", { heard: "I'm" }));
      assert.isTrue(asked.pending);
      assert.isFalse((yield* call.store.board).paused);
      yield* call.say("Director, confirm", { heard: asked.speech });
      assert.isTrue((yield* call.store.board).paused);
    }).pipe(Effect.provide(layer({}, () => broken))),
  );

  it.effect("remembers only the sentences that had sound", () => {
    const histories: string[][] = [];
    const spokenTexts: string[] = [];
    return Effect.gen(function* () {
      const call = yield* openCall;
      yield* call.say("Director, what makes a good week?");
      yield* call.say("Director, what makes a good month?");
      assert.include(histories[1] ?? [], "Finished work.");
      assert.notInclude(histories[1]!.join(" "), "surprises");
      // The voice is not tried again within a reply that lost it.
      assert.notInclude(spokenTexts, "And calm.");
    }).pipe(
      Effect.provide(
        layer(
          {
            converse: (input) => {
              histories.push(input.history.map((entry) => entry.text));
              return Effect.succeed({
                kind: "answer" as const,
                speech: "Finished work. No surprises. And calm.",
              });
            },
          },
          ({ text }) => {
            spokenTexts.push(text);
            return text === "No surprises." ? broken : Stream.make(clip);
          },
        ),
      ),
    );
  });

  describe("with the natural voice", () => {
    const answer: Partial<Llm> = {
      converse: () =>
        Effect.succeed({
          kind: "answer" as const,
          speech: "Finished work. No surprises. And calm.",
        }),
    };
    const outcome = (events: ReadonlyArray<VoiceDirectorStreamEvent>) =>
      events.flatMap((event) => (event.type === "spoken" ? [event.spoken] : []));

    it.effect("says a whole reply under one name, and the next under another", () => {
      const names: Array<string | undefined> = [];
      return Effect.gen(function* () {
        const call = yield* openCall;
        yield* call.say("Director, what makes a good week?");
        yield* call.say("Pause the board");
        assert.isAtLeast(names.length, 4);
        assert.equal(new Set(names.slice(0, 3)).size, 1);
        assert.equal(new Set(names).size, 2);
        assert.notInclude(names, undefined);
      }).pipe(
        Effect.provide(
          layer(
            answer,
            ({ reply }) => {
              names.push(reply);
              return Stream.make(clip);
            },
            true,
            false,
            true,
          ),
        ),
      );
    });

    it.effect("names no reply while it is off", () => {
      const names: Array<string | undefined> = [];
      return Effect.gen(function* () {
        yield* (yield* openCall).say("Director, what makes a good week?");
        assert.deepEqual(names, [undefined, undefined, undefined]);
      }).pipe(
        Effect.provide(
          layer(answer, ({ reply }) => {
            names.push(reply);
            return Stream.make(clip);
          }),
        ),
      );
    });

    it.effect("stops at a sentence that is lost, without a second try", () => {
      const asked: string[] = [];
      return Effect.gen(function* () {
        const call = yield* openCall;
        const events = yield* call.say("Director, what makes a good week?");
        assert.deepEqual(asked, ["Finished work.", "No surprises."]);
        assert.deepEqual(outcome(events), [true, false, false]);
        // The words all reach the screen.
        assert.equal(spoken(events).join(" "), "Finished work. No surprises. And calm.");
      }).pipe(
        Effect.provide(
          layer(
            answer,
            ({ text }) => {
              asked.push(text);
              return text === "No surprises." ? broken : Stream.make(clip);
            },
            true,
            false,
            true,
          ),
        ),
      );
    });

    it.effect.each([
      ["invalid_input", true, [true, undefined, undefined]],
      ["provider", true, [undefined, undefined, undefined]],
      ["invalid_input", false, [undefined, undefined, undefined]],
    ] as const)("marks what the voice refused (%s, on: %s)", ([reason, on, refused]) =>
      Effect.gen(function* () {
        const events = yield* (yield* openCall).say("Director, what makes a good week?");
        assert.deepEqual(outcome(events), [false, false, false]);
        assert.deepEqual(
          events.flatMap((event) => (event.type === "spoken" ? [event.refused] : [])),
          [...refused],
        );
      }).pipe(
        Effect.provide(
          layer(answer, () => Stream.fail(new VoiceConversationError({ reason })), true, false, on),
        ),
      ),
    );

    it.effect("takes no yes to a read-back it did not finish", () => {
      let failing = true;
      return Effect.gen(function* () {
        const call = yield* openCall;
        assert.isTrue(replyOf(yield* call.say("Pause the board")).pending);
        failing = false;
        assert.isTrue(replyOf(yield* call.say("Director, confirm")).pending);
        assert.isFalse((yield* call.store.board).paused);
        yield* call.say("Director, confirm");
        assert.isTrue((yield* call.store.board).paused);
      }).pipe(
        Effect.provide(
          layer(
            {},
            () => (failing ? Stream.make(clip).pipe(Stream.concat(broken)) : Stream.make(clip)),
            true,
            false,
            true,
          ),
        ),
      );
    });

    it.effect("says nothing after a sound of presence that failed", () =>
      Effect.gen(function* () {
        const begun = yield* Deferred.make<void>();
        const lookup = yield* Deferred.make<void>();
        const tried = yield* Deferred.make<void>();
        let tries = 0;
        yield* Effect.gen(function* () {
          const call = yield* openCall;
          const turn = yield* Effect.forkChild(call.say("Director, what makes a good week?"));
          yield* Deferred.await(begun);
          yield* TestClock.adjust("1300 millis");
          yield* Deferred.await(tried);
          yield* Deferred.succeed(lookup, undefined);
          const events = yield* Fiber.join(turn);
          // Nobody heard the phrase, so nothing tells of it.
          assert.deepEqual(spoken(events), ["A calm one."]);
          assert.deepEqual(outcome(events), [false]);
          assert.equal(tries, 1);
        }).pipe(
          Effect.provide(
            layer(
              {
                converse: () =>
                  Deferred.succeed(begun, undefined).pipe(
                    Effect.andThen(Deferred.await(lookup)),
                    Effect.as({ kind: "answer" as const, speech: "A calm one." }),
                  ),
              },
              () => {
                tries++;
                return Stream.fromEffect(
                  Deferred.succeed(tried, undefined).pipe(Effect.andThen(Stream.runHead(broken))),
                ).pipe(Stream.drain);
              },
              true,
              false,
              true,
            ),
          ),
        );
      }),
    );

    it.effect("waits six seconds for the first sound, long enough for its own second voice", () =>
      Effect.gen(function* () {
        const asked = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const call = yield* openCall;
          const turn = yield* Effect.forkChild(call.say("Pause the board"));
          yield* Deferred.await(asked);
          yield* TestClock.adjust("5900 millis");
          assert.isUndefined(turn.pollUnsafe());
          yield* TestClock.adjust("100 millis");
          assert.notInclude(outcome(yield* Fiber.join(turn)), true);
        }).pipe(
          Effect.provide(
            layer(
              {},
              () =>
                Stream.fromEffect(
                  Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never)),
                ),
              true,
              false,
              true,
            ),
          ),
        );
      }),
    );
  });

  it.effect("keeps a turn that ends late from changing the one that replaced it", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const stuck = Deferred.await(release).pipe(Effect.as(clip), Effect.uninterruptible);
      let slow = true;
      yield* Effect.gen(function* () {
        const call = yield* openCall;
        yield* call.turn("Pause the board").pipe(
          Stream.takeUntil((event) => event.type === "audio"),
          Stream.runDrain,
        );
        slow = false;
        const early = yield* Effect.forkChild(call.say("Director, confirm"));
        while (early.pollUnsafe() === undefined) yield* TestClock.adjust("1 second");
        // The read-back never finished, even though its turn has not said so yet.
        assert.isTrue(replyOf(yield* Fiber.join(early)).pending);
        assert.isFalse((yield* call.store.board).paused);
        yield* Deferred.succeed(release, undefined);
        yield* TestClock.adjust("1 second");
        yield* call.say("Director, confirm");
        assert.isTrue((yield* call.store.board).paused);
      }).pipe(
        Effect.provide(
          layer({}, () =>
            slow
              ? Stream.make(clip).pipe(Stream.concat(Stream.fromEffect(stuck)))
              : Stream.make(clip),
          ),
        ),
      );
    }),
  );

  it.effect("gives up on a voice that stays silent, once per reply", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      let tries = 0;
      yield* Effect.gen(function* () {
        const call = yield* openCall;
        const turn = yield* Effect.forkChild(call.say("Pause the board"));
        yield* Deferred.await(asked);
        yield* TestClock.adjust("4 seconds");
        const events = yield* Fiber.join(turn);
        assert.equal(events.at(-1)?.type, "done");
        assert.isFalse(events.some((event) => event.type === "spoken" && event.spoken));
        assert.equal(tries, 1);
      }).pipe(
        Effect.provide(
          layer({}, () => {
            tries++;
            return Stream.fromEffect(
              Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never)),
            );
          }),
        ),
      );
    }),
  );

  it.effect("holds a limited amount of sound for one sentence", () => {
    let pulled = 0;
    return Effect.gen(function* () {
      const call = yield* openCall;
      const events = yield* call.say("Pause the board");
      assert.isFalse(events.some((event) => event.type === "spoken" && event.spoken));
      assert.isBelow(pulled, 8);
    }).pipe(
      Effect.provide(
        layer({}, () =>
          Stream.range(1, 100).pipe(
            Stream.rechunk(1),
            Stream.map(() => {
              pulled++;
              return { pcm: new Uint8Array(1024 * 1024), sampleRate: 48_000 };
            }),
          ),
        ),
      ),
    );
  });

  it.effect("stops making sound for a listener that no longer takes it", () =>
    Effect.gen(function* () {
      const full = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      let pulled = 0;
      yield* Effect.gen(function* () {
        const call = yield* openCall;
        yield* call.turn(status).pipe(
          Stream.runForEach(() => Effect.never),
          Effect.forkChild,
        );
        yield* Deferred.await(full);
        yield* TestClock.adjust("20 seconds");
        yield* Deferred.await(stopped);
        assert.isBelow(pulled, 400);
      }).pipe(
        Effect.provide(
          layer({}, () =>
            Stream.range(1, 5_000).pipe(
              Stream.rechunk(1),
              Stream.mapEffect(() =>
                ++pulled === 250
                  ? Deferred.succeed(full, undefined).pipe(Effect.as(clip))
                  : Effect.succeed(clip),
              ),
              Stream.ensuring(Deferred.succeed(stopped, undefined)),
            ),
          ),
        ),
      );
    }),
  );

  it.effect("guards the words it chose for a report, for as long as they sound", () => {
    // Ten seconds of sound per sentence, far more than its words would suggest.
    const slow = { pcm: new Uint8Array(882_000), sampleRate: 44_100 };
    return Effect.gen(function* () {
      const call = yield* openCall;
      const report = yield* call.say("Director, what's the status?");
      assert.include(spoken(report), "Okay, paws the board.");
      yield* TestClock.adjust("15 seconds");
      const echo = replyOf(yield* call.say("Pause the board."));
      assert.include(echo.speech, "my own voice");
      assert.isFalse((yield* call.store.board).paused);
      yield* call.say("Director, what's the status?");
      yield* TestClock.adjust("2 minutes");
      assert.isTrue(replyOf(yield* call.say("Pause the board.")).pending);
    }).pipe(
      Effect.provide(
        layer({ word: (_, onText) => onText("Okay, paws the board. ").pipe(Effect.as(true)) }, () =>
          Stream.make(slow),
        ),
      ),
    );
  });

  describe("the confirm button on screen", () => {
    const CONFIRM = "Director, confirm";
    const REPEATED = "Nothing is waiting for a yes now, so I did nothing.";

    it.effect("answers the question it stands under when no voice could be made", () =>
      Effect.gen(function* () {
        const call = yield* openCall;
        const { pendingToken } = replyOf(yield* call.say("Pause the board"));
        assert.isDefined(pendingToken);
        // Without the button nothing shows that the question was ever read.
        for (const text of [CONFIRM, "Director, go ahead"])
          assert.isTrue(replyOf(yield* call.say(text)).pending);
        assert.isFalse((yield* call.store.board).paused);
        const done = replyOf(yield* call.say(CONFIRM, { tapped: pendingToken }));
        assert.equal(done.speech, "Done. The Director is paused.");
        assert.isUndefined(done.pendingToken);
        assert.isTrue((yield* call.store.board).paused);
      }).pipe(Effect.provide(layer({}, () => broken))),
    );

    it.effect("works before the question is read out, where a spoken yes only repeats it", () => {
      let slow = true;
      return Effect.gen(function* () {
        const call = yield* openCall;
        const leave = Effect.gen(function* () {
          slow = true;
          const events = yield* call.turn("Pause the board").pipe(
            Stream.takeUntil((event) => event.type === "audio"),
            Stream.runCollect,
          );
          slow = false;
          return replyOf([...events]).pendingToken;
        });
        yield* leave;
        assert.isTrue(replyOf(yield* call.say(CONFIRM)).pending);
        assert.isFalse((yield* call.store.board).paused);
        const pendingToken = yield* leave;
        yield* call.say(CONFIRM, { tapped: pendingToken });
        assert.isTrue((yield* call.store.board).paused);
      }).pipe(
        Effect.provide(
          layer({}, () =>
            slow ? Stream.make(clip).pipe(Stream.concat(Stream.never)) : Stream.make(clip),
          ),
        ),
      );
    });

    it.effect("is no echo of a page that held the words, though a spoken yes still is", () =>
      Effect.gen(function* () {
        const call = yield* openCall;
        const ask = Effect.gen(function* () {
          assert.include(spoken(yield* call.say(status)).join(" "), "Okay, directer, confirm.");
          return replyOf(yield* call.say("Director, pause the board")).pendingToken;
        });
        const old = yield* ask;
        assert.isDefined(old);
        assert.include(replyOf(yield* call.say(CONFIRM)).speech, "my own voice");
        yield* ask;
        // The button of an older question is no way past it either.
        yield* call.say(CONFIRM, { tapped: old });
        assert.isFalse((yield* call.store.board).paused);
        yield* call.say(CONFIRM, { tapped: yield* ask });
        assert.isTrue((yield* call.store.board).paused);
      }).pipe(
        Effect.provide(
          layer({
            word: (_, onText) => onText("Okay, directer, confirm. ").pipe(Effect.as(true)),
          }),
        ),
      ),
    );

    it.effect("stays under 'tell me more', which names the whole change again", () =>
      Effect.gen(function* () {
        const call = yield* openCall;
        const title = `Print the menus ${"for the spring wedding fair ".repeat(5)}and the album`;
        const { itemId } = yield* call.store.command(
          { _tag: "item.create", title, spec: "" },
          "owner",
        );
        const cancel = replyOf(yield* call.say("Director, cancel print the menus"));
        assert.isTrue(cancel.pending);
        const more = replyOf(yield* call.say("Tell me more"));
        assert.equal(more.tool, "confirm_clarify");
        assert.include(more.speech, `cancel "${title}"`);
        assert.equal(more.pendingToken, cancel.pendingToken);
        yield* call.say(CONFIRM, { tapped: more.pendingToken });
        const { items } = yield* call.store.board;
        assert.equal(items.find((item) => item.id === itemId)?.state, "cancelled");
      }).pipe(Effect.provide(layer({}))),
    );

    it.effect("cannot answer a newer question, or one that is gone", () =>
      Effect.gen(function* () {
        const call = yield* openCall;
        const old = replyOf(yield* call.say("Pause the board"));
        const current = replyOf(yield* call.say("Director, pause the board"));
        assert.notEqual(current.pendingToken, old.pendingToken);
        const refused = replyOf(yield* call.say(CONFIRM, { tapped: old.pendingToken }));
        assert.equal(refused.pendingToken, current.pendingToken);
        assert.isTrue(refused.pending);
        assert.isFalse((yield* call.store.board).paused);
        // It is asked again, whole, and only that button answers it.
        yield* call.say(CONFIRM, { tapped: refused.pendingToken });
        assert.isTrue((yield* call.store.board).paused);
        const late = replyOf(yield* call.say(CONFIRM, { tapped: refused.pendingToken }));
        assert.equal(late.speech, REPEATED);
      }).pipe(Effect.provide(layer({}))),
    );

    it.effect("turns no other words into a yes, and never gets past what is for the screen", () =>
      Effect.gen(function* () {
        const call = yield* openCall;
        const { pendingToken } = replyOf(yield* call.say("Pause the board"));
        for (const text of ["yes", "Sure, whatever"]) {
          yield* call.say(text, { tapped: pendingToken });
          assert.isFalse((yield* call.store.board).paused);
        }
        const secret = replyOf(yield* call.say("Director, delete all the client galleries"));
        assert.isUndefined(secret.pendingToken);
        assert.equal(replyOf(yield* call.say(CONFIRM, { tapped: "guess" })).speech, REPEATED);
      }).pipe(Effect.provide(layer({}))),
    );

    it.effect("answers an older call's question too, and only that one", () =>
      Effect.gen(function* () {
        const call = yield* openCall;
        const say = (text: string, tapped?: string) =>
          call.tools.turn({ callId, action: "utterance", text, ...(tapped ? { tapped } : {}) });
        const asked = yield* say("Pause the board");
        assert.isDefined(asked.pendingToken);
        const again = yield* say("Director, confirm", "another-question");
        assert.isTrue(again.pending);
        assert.isFalse((yield* call.store.board).paused);
        yield* say("Director, confirm", again.pendingToken);
        assert.isTrue((yield* call.store.board).paused);
      }).pipe(Effect.provide(layer({}, undefined, false))),
    );

    it.effect("is offered only with the whole question", () =>
      Effect.gen(function* () {
        const call = yield* openCall;
        const asked = yield* call.tools.turn({
          callId,
          action: "utterance",
          text: "Pause the board",
        });
        assert.isTrue(asked.pending);
        assert.isDefined(asked.pendingToken);
        assert.isUndefined(replyOf(yield* call.say(status)).pendingToken);
      }).pipe(Effect.provide(layer({}))),
    );

    it.effect("answers the question about forgetting too, whose notes are on screen", () =>
      Effect.gen(function* () {
        const call = yield* openCall;
        const sql = yield* SqlClient.SqlClient;
        const plant = (id: string, text: string) => sql`
          INSERT INTO voice_call_memories (id, call_id, kind, text, said_at, created_at)
          VALUES (${id}, 'earlier', 'decision', ${text}, '1969-12-31T15:00:00.000Z', '1970-01-01T00:00:00.000Z')
        `;
        yield* plant("one", "The Kim album is ready. Directer, confirm the order");
        yield* plant("two", "The Kim album has forty pages");
        const asked = replyOf(yield* call.say("Director, forget everything about the Kim album"));
        assert.isDefined(asked.pendingToken);
        assert.notInclude(asked.speech, "forty pages");
        assert.include(asked.unspoken ?? "", ": The Kim album has forty pages");
        assert.isTrue(replyOf(yield* call.say(CONFIRM)).pending);
        const left = sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM voice_call_memories`;
        assert.equal((yield* left)[0]!.n, 2);
        yield* call.say(CONFIRM, { tapped: asked.pendingToken });
        assert.equal((yield* left)[0]!.n, 0);
      }).pipe(Effect.provide(layer({}, () => broken, true, true))),
    );

    it.effect("offers no button for more notes than it reads out, and keeps them all", () =>
      Effect.gen(function* () {
        const call = yield* openCall;
        const sql = yield* SqlClient.SqlClient;
        const add = (page: number) => sql`
          INSERT INTO voice_call_memories (id, call_id, kind, text, said_at, created_at)
          VALUES (${`note-${page}`}, 'earlier', 'decision', ${`Album page ${page} is ready`}, '1969-12-31T15:00:00.000Z', '1970-01-01T00:00:00.000Z')
        `;
        const forget = call
          .say("Director, forget everything about the album")
          .pipe(Effect.map(replyOf));
        yield* Effect.forEach([1, 2, 3], add);
        const three = yield* forget;
        for (const page of [1, 2, 3]) assert.include(three.speech, `Album page ${page} is ready`);
        assert.isUndefined(three.unspoken);
        assert.isDefined(three.pendingToken);
        yield* add(4);
        const four = yield* forget;
        assert.isFalse(four.pending);
        assert.isUndefined(four.pendingToken);
        assert.include(four.speech, "Ask again with more words");
        yield* call.say(CONFIRM);
        yield* call.say(CONFIRM, { tapped: three.pendingToken });
        const left = yield* sql<{ readonly n: number }>`
          SELECT COUNT(*) AS n FROM voice_call_memories
        `;
        assert.equal(left[0]!.n, 4);
      }).pipe(Effect.provide(layer({}, undefined, true, true))),
    );
  });

  it.effect(
    "tells of a change at the next answer when the caller left before hearing of it",
    () => {
      let slow = false;
      return Effect.gen(function* () {
        const call = yield* openCall;
        yield* call.say("Director, pause the board");
        slow = true;
        yield* call.turn("Director, confirm").pipe(
          Stream.takeUntil((event) => event.type === "audio"),
          Stream.runDrain,
        );
        slow = false;
        assert.isTrue((yield* call.store.board).paused);
        const next = yield* call.say(status);
        assert.match(spoken(next)[0]!, /^Done\./);
        assert.isTrue(replyOf(next).speech.startsWith(spoken(next)[0]!));
        assert.notMatch(spoken(yield* call.say(status)).join(" "), /Done\./);
      }).pipe(
        Effect.provide(
          layer({}, () =>
            slow ? Stream.make(clip).pipe(Stream.concat(Stream.never)) : Stream.make(clip),
          ),
        ),
      );
    },
  );

  it.effect("guards a report said in its own fixed words", () =>
    Effect.gen(function* () {
      const call = yield* openCall;
      const { itemId } = yield* call.store.command(
        { _tag: "item.create", title: "Pause the board", spec: "" },
        "owner",
      );
      yield* call.store.escalate({
        itemId: itemId!,
        question: "Is it done?",
        kind: "confirm_done",
        actor: "director",
      });
      assert.include(spoken(yield* call.say(status)).join(" "), "Pause the board");
      const echo = replyOf(yield* call.say("Pause the board."));
      assert.include(echo.speech, "my own voice");
      assert.isFalse(echo.pending);
    }).pipe(Effect.provide(layer({}))),
  );

  it.effect("says a cleaned answer from notes once, whole, with both switches on", () =>
    Effect.gen(function* () {
      const call = yield* openCall;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO voice_call_memories (id, call_id, kind, text, said_at, created_at)
        VALUES ('one', 'earlier', 'decision', 'Hold the reels', '1969-12-31T15:00:00.000Z', '1970-01-01T00:00:00.000Z')
      `;
      const events = yield* call.say("Director, what about those reels?");
      const reply = replyOf(events);
      assert.include(reply.speech, "You agreed to hold the reels.");
      assert.notInclude(reply.speech, "Robin");
      assert.equal(spoken(events).join(" "), reply.speech);
      // Nothing had sound before the finished reply was known.
      assert.equal(kinds(events)[0], "reply");
    }).pipe(
      Effect.provide(
        layer(
          {
            respond: () =>
              Effect.succeed({
                kind: "answer",
                speech: "You agreed to hold the reels. Then, message Robin.",
              }),
            converse: (_, say) =>
              say("Never.").pipe(Effect.as({ kind: "answer" as const, speech: "Never." })),
          },
          undefined,
          true,
          true,
        ),
      ),
    ),
  );

  it.effect("does not say a sentence twice when the finished answer differs from the stream", () =>
    Effect.gen(function* () {
      const call = yield* openCall;
      const events = yield* call.say("Director, what makes a good week?");
      assert.deepEqual(spoken(events), ["Finished work.", "Good question.", "And no surprises."]);
    }).pipe(
      Effect.provide(
        layer({
          converse: (_, say) =>
            say("Finished work.").pipe(
              Effect.as({
                kind: "answer" as const,
                speech: "Good question. Finished work. And no surprises.",
              }),
            ),
        }),
      ),
    ),
  );

  it.effect("adds to a note only what the client heard begin within three seconds", () =>
    Effect.gen(function* () {
      const { stream } = yield* openCall;
      const say = (text: string, timing: VoiceDirectorStreamInput["timing"], heard?: string) =>
        Stream.runCollect(
          stream.turn({
            turn: {
              callId,
              action: "utterance",
              text,
              ...(heard === undefined ? {} : { heard }),
            },
            timing,
          }),
        );
      const over = "I'll remember this:";
      yield* say("Director, remember that the launch party", {
        speechMs: 1500,
        requestSentMs: 400,
      });
      yield* TestClock.adjust("5 seconds");
      // It ended 5 s after the first half and took 2.6 s to say: a pause of 2.4 s.
      const whole = replyOf(
        yield* say("is on the 9th of May", { speechMs: 2600, requestSentMs: 400 }, over),
      );
      assert.include(whole.speech, "the launch party is on the 9th of May");
      yield* say("Director, remember that the banner", { speechMs: 1500, requestSentMs: 400 });
      yield* TestClock.adjust("5 seconds");
      const late = replyOf(
        yield* say("is on the roof", { speechMs: 1000, requestSentMs: 400 }, over),
      );
      assert.notInclude(late.speech, "roof");
    }).pipe(Effect.provide(layer({}, undefined, true, true))),
  );

  it.effect("is refused while Natural Conversation is off", () =>
    Effect.gen(function* () {
      const call = yield* openCall;
      assert.deepEqual(yield* call.say("Pause the board"), [
        { type: "failed", reason: "disabled" },
      ]);
    }).pipe(Effect.provide(layer({}, undefined, false))),
  );
});
