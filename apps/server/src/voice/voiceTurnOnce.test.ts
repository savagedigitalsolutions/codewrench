import { assert, describe, it } from "@effect/vitest";
import {
  VoiceConversationError,
  type VoiceDirectorReply,
  type VoiceDirectorTurn,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as VoiceTurnOnce from "./voiceTurnOnce.ts";

const answer = (speech: string): VoiceDirectorReply => ({
  handled: true,
  speech,
  tool: null,
  screen: null,
  pending: false,
  directorThreadId: null,
  directorName: "Director",
});
const turnOf = (patch: Partial<VoiceDirectorTurn> = {}): VoiceDirectorTurn => ({
  callId: "call-0001",
  action: "utterance",
  text: "Start the report",
  turnId: "turn-0001",
  ...patch,
});

describe("voiceTurnOnce", () => {
  it.effect("gives the same turn sent twice at once one run and one answer", () =>
    Effect.gen(function* () {
      const once = yield* VoiceTurnOnce.make;
      const release = yield* Deferred.make<void>();
      let runs = 0;
      const work = Effect.suspend(() => {
        const run = ++runs;
        return Deferred.await(release).pipe(Effect.as(answer(`Run ${run}`)));
      });
      const send = (againAfterMs?: number) =>
        once
          .claim("owner", turnOf(againAfterMs === undefined ? {} : { againAfterMs }))
          .pipe(Effect.flatMap((claim) => claim.reply(work)));
      const first = yield* send().pipe(Effect.forkChild({ startImmediately: true }));
      const second = yield* send(500).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      assert.deepEqual(
        [(yield* Fiber.join(first)).speech, (yield* Fiber.join(second)).speech],
        ["Run 1", "Run 1"],
      );
      // And once more, long after it was answered.
      yield* TestClock.adjust("20 seconds");
      assert.equal((yield* send(20_500)).speech, "Run 1");
      assert.equal(runs, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("finishes a turn whose connection dropped, for the retry to pick up", () =>
    Effect.gen(function* () {
      const once = yield* VoiceTurnOnce.make;
      const [began, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      let runs = 0;
      const work = Effect.suspend(() => {
        runs++;
        return Deferred.succeed(began, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(answer("Started.")),
        );
      });
      const send = once.claim("owner", turnOf()).pipe(Effect.flatMap((claim) => claim.reply(work)));
      const dropped = yield* send.pipe(Effect.forkChild);
      yield* Deferred.await(began);
      yield* Fiber.interrupt(dropped);
      const again = yield* send.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      assert.equal((yield* Fiber.join(again)).speech, "Started.");
      assert.equal(runs, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("asks a computer command once too", () =>
    Effect.gen(function* () {
      const once = yield* VoiceTurnOnce.make;
      let [heard, opened] = [0, 0];
      const send = Effect.gen(function* () {
        const claim = yield* once.claim("owner", turnOf({ text: "open Notes" }));
        const command = yield* claim.hear(
          Effect.sync(() => {
            heard++;
            return Effect.sync(() => {
              opened++;
              return answer("Opening Notes.");
            });
          }),
        );
        return yield* claim.reply(command!);
      });
      yield* send;
      yield* send;
      assert.deepEqual([heard, opened], [1, 1]);
    }).pipe(Effect.scoped),
  );

  /** Sends one turn of its own, and says how long ago it may have run without this server knowing. */
  const markIn =
    (once: Effect.Success<typeof VoiceTurnOnce.make>) => (turnId: string, againAfterMs?: number) =>
      once
        .claim("owner", turnOf({ turnId, ...(againAfterMs === undefined ? {} : { againAfterMs }) }))
        .pipe(Effect.map((claim) => claim.turn.againAfterMs));

  it.effect("marks a retry from before this server came up, and one it would have known not", () =>
    Effect.gen(function* () {
      yield* TestClock.adjust("1 hour");
      const mark = markIn(yield* VoiceTurnOnce.make);
      yield* TestClock.adjust("20 seconds");
      assert.isUndefined(yield* mark("turn-new"));
      assert.equal(yield* mark("turn-old", 25_000), 25_000);
      yield* TestClock.adjust("3 minutes");
      assert.isUndefined(yield* mark("turn-lost", 5_000));
      assert.equal(yield* mark("turn-long-ago", 240_000), 240_000);
    }).pipe(Effect.scoped),
  );

  it.effect.each([30, 60, 300])(
    "marks a retry that was held for %i seconds before this server could take turns",
    (held) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("1 hour");
        // Said four seconds before the restart, and sent again as soon as something listened.
        const mark = markIn(yield* VoiceTurnOnce.make);
        yield* TestClock.adjust(`${held} seconds`);
        assert.equal(yield* mark("turn-held", 4_000), 4_000);
        // The same when another request was let through before it.
        assert.equal(yield* mark("turn-behind", 4_000), 4_000);
      }).pipe(Effect.scoped),
  );

  it.effect("marks a retry held by a server that stalled after it came up", () =>
    Effect.gen(function* () {
      yield* TestClock.adjust("1 hour");
      const mark = markIn(yield* VoiceTurnOnce.make);
      yield* mark("turn-first");
      yield* TestClock.adjust("1 minute");
      assert.equal(yield* mark("turn-held", 4_000), 4_000);
    }).pipe(Effect.scoped),
  );

  it.effect("marks a retry of a turn it had to forget, for room or for age", () =>
    Effect.gen(function* () {
      yield* TestClock.adjust("1 hour");
      const mark = markIn(yield* VoiceTurnOnce.make);
      yield* mark("turn-first");
      yield* TestClock.adjust("5 minutes");
      yield* mark("turn-room");
      yield* TestClock.adjust("30 seconds");
      // The 500 after it leave no room, though only half a minute went by.
      for (let index = 0; index < 500; index++) yield* mark(`turn-many-${index}`);
      yield* TestClock.adjust("1 second");
      assert.equal(yield* mark("turn-room", 31_000), 31_000);
      // One from after the last it forgot would still be known, so it is new.
      yield* TestClock.adjust("1 minute");
      assert.isUndefined(yield* mark("turn-lost", 5_000));

      // Alone and within the limit, one is still forgotten when it is old.
      yield* TestClock.adjust("16 minutes");
      yield* mark("turn-later");
      assert.equal(yield* mark("turn-lost", 16 * 60_000 + 5_000), 16 * 60_000 + 5_000);
    }).pipe(Effect.scoped),
  );

  it.effect("runs a turn again that crashed in the middle, but says it may have run", () =>
    Effect.gen(function* () {
      const once = yield* VoiceTurnOnce.make;
      yield* once.claim("owner", turnOf({ turnId: "turn-first" }));
      yield* TestClock.adjust("5 minutes");
      const first = yield* once.claim("owner", turnOf());
      assert.isUndefined(first.turn.againAfterMs);
      const crash = yield* first.reply(Effect.die("broken")).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(crash));
      const again = yield* once.claim("owner", turnOf({ againAfterMs: 1_000 }));
      assert.equal(again.turn.againAfterMs, 1_000);
      assert.equal((yield* again.reply(Effect.succeed(answer("Ready.")))).speech, "Ready.");

      const command = yield* once.claim("owner", turnOf({ turnId: "turn-command" }));
      yield* command.hear(Effect.die("broken")).pipe(Effect.exit);
      const retried = yield* once.claim(
        "owner",
        turnOf({ turnId: "turn-command", againAfterMs: 1_000 }),
      );
      assert.equal(retried.turn.againAfterMs, 1_000);
      assert.isNull(yield* retried.hear(Effect.succeed(null)));
    }).pipe(Effect.scoped),
  );

  it.effect("runs a turn again that did nothing because nobody was left to answer", () =>
    Effect.gen(function* () {
      const once = yield* VoiceTurnOnce.make;
      const release = yield* Deferred.make<void>();
      const answers = [answer(""), answer("Started.")];
      let runs = 0;
      const work = Effect.suspend(() => {
        const reply = answers[runs++]!;
        return Deferred.await(release).pipe(Effect.as(reply));
      });
      const send = once.claim("owner", turnOf()).pipe(Effect.flatMap((claim) => claim.reply(work)));
      const first = yield* send.pipe(Effect.forkChild({ startImmediately: true }));
      const [second, third] = [
        yield* send.pipe(Effect.forkChild({ startImmediately: true })),
        yield* send.pipe(Effect.forkChild({ startImmediately: true })),
      ];
      yield* Deferred.succeed(release, undefined);
      assert.equal((yield* Fiber.join(first)).speech, "");
      // Both that waited get the one run that did something.
      assert.equal((yield* Fiber.join(second)).speech, "Started.");
      assert.equal((yield* Fiber.join(third)).speech, "Started.");
      assert.equal(runs, 2);
    }).pipe(Effect.scoped),
  );

  it.effect("gives a computer command sent twice at once one run", () =>
    Effect.gen(function* () {
      const once = yield* VoiceTurnOnce.make;
      const release = yield* Deferred.make<void>();
      let [heard, opened] = [0, 0];
      const send = Effect.gen(function* () {
        const claim = yield* once.claim("owner", turnOf({ text: "open Notes" }));
        const command = yield* claim.hear(
          Effect.suspend(() => {
            heard++;
            return Deferred.await(release).pipe(
              Effect.as(
                Effect.sync(() => {
                  opened++;
                  return answer("Opening Notes.");
                }),
              ),
            );
          }),
        );
        return (yield* claim.reply(command!)).speech;
      }).pipe(Effect.forkChild({ startImmediately: true }));
      const [first, second] = [yield* send, yield* send];
      yield* Deferred.succeed(release, undefined);
      assert.deepEqual(
        [yield* Fiber.join(first), yield* Fiber.join(second)],
        ["Opening Notes.", "Opening Notes."],
      );
      assert.deepEqual([heard, opened], [1, 1]);
    }).pipe(Effect.scoped),
  );

  it.effect("remembers who opened a call until 200 newer ones were used", () =>
    Effect.gen(function* () {
      const once = yield* VoiceTurnOnce.make;
      const open = (callId: string, caller = "owner") =>
        once.claim(caller, turnOf({ callId, turnId: "turn-0001" })).pipe(Effect.exit);
      yield* open("call-old");
      yield* open("call-used");
      for (let index = 0; index < 199; index++) yield* open(`call-many-${index}`);
      // Now 201 were opened, and the oldest one is out.
      assert.isTrue(Exit.isFailure(yield* open("call-used", "other:guest")));
      yield* open("call-used");
      yield* open("call-one-more");
      assert.isTrue(Exit.isFailure(yield* open("call-used", "other:guest")));
      assert.isTrue(Exit.isSuccess(yield* open("call-old", "other:guest")));
    }).pipe(Effect.scoped),
  );

  it.effect("does not take a failed run for one that did nothing", () =>
    Effect.gen(function* () {
      yield* TestClock.adjust("1 hour");
      const once = yield* VoiceTurnOnce.make;
      yield* TestClock.adjust("1 minute");
      const first = yield* once.claim("owner", turnOf());
      yield* first
        .reply(Effect.fail(new VoiceConversationError({ reason: "storage" })))
        .pipe(Effect.flip);
      const again = yield* once.claim("owner", turnOf({ againAfterMs: 1_000 }));
      assert.equal(again.turn.againAfterMs, 1_000);
      assert.equal((yield* again.reply(Effect.succeed(answer("Ready.")))).speech, "Ready.");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps one person's call and answers from another", () =>
    Effect.gen(function* () {
      const once = yield* VoiceTurnOnce.make;
      const mine = yield* once.claim("owner", turnOf());
      yield* mine.reply(Effect.succeed(answer("Private.")));
      const error = yield* once.claim("other:guest", turnOf()).pipe(Effect.flip);
      assert.equal(error.reason, "invalid_input");
    }).pipe(Effect.scoped),
  );
});
