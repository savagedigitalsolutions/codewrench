import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { VoiceConversationError, type VoiceDirectorReply } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { ServerConfig, layerTest as configLayer } from "../config.ts";
import * as DirectorHealthPush from "../director/DirectorHealthPush.ts";
import * as DirectorStore from "../director/DirectorStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as VoiceConversation from "./VoiceConversation.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";
import * as VoiceDirectorStream from "./VoiceDirectorStream.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";
import * as VoiceBusinessFacts from "./voiceBusinessFacts.ts";
import * as VoiceCallQuality from "./voiceCallQuality.ts";

const now = Date.parse("2027-03-09T15:00:00.000Z");
const HOUR = 60 * 60_000;
const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const record = (
  callId: string,
  endedAt: number,
  times: { readonly sound?: ReadonlyArray<number>; readonly reply?: ReadonlyArray<number> } = {},
  missed = 0,
) => {
  const tally = VoiceCallQuality.openTally();
  for (const ms of times.sound ?? []) VoiceCallQuality.noteTime(tally, "firstSound", ms);
  for (const ms of times.reply ?? []) VoiceCallQuality.noteTime(tally, "replyStart", ms);
  tally.replies = times.reply?.length ?? 0;
  for (let index = 0; index < missed; index++)
    VoiceCallQuality.noteMissed(tally, "What did the florist say?", true);
  return VoiceCallQuality.finishTally(tally, {
    callId,
    startedAt: endedAt - 60_000,
    endedAt,
    closed: "hang_up",
    keepWords: true,
  });
};

describe("a call's tally", () => {
  it("keeps cleaned questions, at most ten, and none while call memory is off", () => {
    const tally = VoiceCallQuality.openTally();
    VoiceCallQuality.noteMissed(
      tally,
      "Did we pass $40,500 or forty-one thousand five hundred last month?",
      true,
    );
    VoiceCallQuality.noteMissed(tally, "Is the password hunter22 still right?", true);
    VoiceCallQuality.noteMissed(tally, "Not kept", false);
    VoiceCallQuality.noteMissed(tally, `Why ${"so very ".repeat(60)}long?`, true);
    assert.strictEqual(tally.missed, 4);
    assert.strictEqual(tally.missedQuestions.length, 2);
    assert.strictEqual(tally.missedQuestions[0], "Did we pass # or # last month?");
    assert.isAtMost(tally.missedQuestions[1]!.length, 200);
    for (let index = 0; index < 12; index++)
      VoiceCallQuality.noteMissed(tally, "What did the florist say?", true);
    assert.strictEqual(tally.missedQuestions.length, 10);
    const off = VoiceCallQuality.finishTally(tally, {
      callId: "call",
      startedAt: now,
      endedAt: now,
      closed: "idle",
      keepWords: false,
    });
    assert.strictEqual(off.missed, 16);
    assert.isEmpty(off.missedQuestions);
  });
});

describe("the weekly summary", () => {
  it("measures every reply of the last 7 days against the targets", () => {
    const summary = VoiceCallQuality.summarizeWeek(
      [
        record("old", now - 8 * 24 * HOUR, { sound: [9_000], reply: [9_000] }, 1),
        record("one", now - 24 * HOUR, { sound: [300, 400], reply: [900, 1_000] }, 1),
        record("two", now - HOUR, { sound: [500, 800], reply: [1_300, 2_600] }, 2),
      ],
      now,
    );
    assert.strictEqual(summary.calls, 2);
    assert.strictEqual(summary.replies, 4);
    assert.strictEqual(summary.missedQuestions, 3);
    assert.deepStrictEqual(summary.firstSound, {
      middleMs: 400,
      p95Ms: 800,
      targetMiddleMs: 500,
      middleMet: true,
    });
    assert.deepStrictEqual(summary.replyStart, {
      middleMs: 1_000,
      p95Ms: 2_600,
      targetMiddleMs: 1_200,
      targetP95Ms: 2_000,
      middleMet: true,
      p95Met: false,
    });
    assert.isNull(VoiceCallQuality.summarizeWeek([], now).replyStart.middleMet);
  });
});

const alerting = (raised: DirectorHealthPush.VoiceCondition[] = []) =>
  Layer.mock(DirectorHealthPush.DirectorHealthPush)({
    raise: (condition) => Effect.sync(() => void raised.push(condition)),
  });
const files = VoiceCallQuality.layer.pipe(
  Layer.provide(alerting()),
  Layer.provideMerge(configLayer(process.cwd(), { prefix: "voice-call-quality-" })),
  Layer.provideMerge(NodeServices.layer),
);
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encode = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const place = Effect.gen(function* () {
  yield* TestClock.setTime(now);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig;
  const folder = path.join(stateDir, "voice-call-quality");
  const quality = yield* VoiceCallQuality.VoiceCallQuality;
  return { fs, folder, quality, file: (name: string) => path.join(folder, name) };
});

describe("the private files", () => {
  it.effect("hold one line per call and a summary without any question's words", () =>
    Effect.gen(function* () {
      const { fs, folder, quality, file } = yield* place;
      yield* fs.makeDirectory(folder, { recursive: true });
      for (const month of ["2026-08", "2026-09"])
        yield* fs.writeFileString(file(`${month}.jsonl`), "");
      const first = record("one", now - HOUR, { sound: [300], reply: [900] }, 1);
      yield* quality.save(() => first);
      // What a crash left of a line costs that line only.
      yield* fs.writeFileString(file("2027-03.jsonl"), '{"callId":"cut\n', { flag: "a" });
      yield* quality.save(() => record("two", now, { reply: [1_100] }));

      const lines = (yield* fs.readFileString(file("2027-03.jsonl"))).trim().split("\n");
      assert.strictEqual(lines.length, 3);
      assert.deepStrictEqual(decode(lines[0]), first);
      const summary = yield* fs.readFileString(file("summary.json"));
      assert.notInclude(summary, "florist");
      assert.include(decode(summary) as object, { calls: 2, replies: 2, missedQuestions: 1 });
      const mode = (path: string) => Effect.map(fs.stat(path), (info) => info.mode & 0o777);
      assert.strictEqual(yield* mode(folder), 0o700);
      assert.strictEqual(yield* mode(file("2027-03.jsonl")), 0o600);
      assert.strictEqual(yield* mode(file("summary.json")), 0o600);
      // Six months back is kept, the one before it is not.
      assert.sameMembers(yield* fs.readDirectory(folder), [
        "2026-09.jsonl",
        "2027-03.jsonl",
        "summary.json",
      ]);
    }).pipe(Effect.provide(files)),
  );

  it.effect("still count the calls saved before turns were told apart", () =>
    Effect.gen(function* () {
      const { fs, folder, quality, file } = yield* place;
      yield* fs.makeDirectory(folder, { recursive: true });
      const {
        turns: _turns,
        soundStarted: _sound,
        ...old
      } = record("old", now - HOUR, {
        reply: [900],
      });
      yield* fs.writeFileString(file("2027-03.jsonl"), `${encode(old)}\n`);
      yield* quality.save(() => record("new", now, { reply: [1_100] }));
      const summary = decode(yield* fs.readFileString(file("summary.json")));
      assert.include(summary as object, { calls: 2, replies: 2 });
      assert.isTrue(yield* quality.erase(() => true));
      const [first] = (yield* fs.readFileString(file("2027-03.jsonl"))).split("\n");
      assert.deepStrictEqual(decode(first), old);
    }).pipe(Effect.provide(files)),
  );

  it.effect("stop growing at their limit", () =>
    Effect.gen(function* () {
      const { fs, folder, quality, file } = yield* place;
      yield* fs.makeDirectory(folder, { recursive: true });
      const full = "x".repeat(2 * 1024 * 1024);
      yield* fs.writeFileString(file("2027-03.jsonl"), full);
      yield* quality.save(() => record("one", now));
      assert.strictEqual(Number((yield* fs.stat(file("2027-03.jsonl"))).size), full.length);
    }).pipe(Effect.provide(files)),
  );

  it.effect("are read once, and a later call only adds to what is known of the week", () =>
    Effect.gen(function* () {
      const { fs, quality, file } = yield* place;
      yield* quality.save(() => record("one", now - HOUR, { reply: [900] }));
      yield* fs.remove(file("2027-03.jsonl"));
      yield* quality.save(() => record("two", now, { reply: [1_100] }));
      const summary = decode(yield* fs.readFileString(file("summary.json")));
      assert.include(summary as object, { calls: 2, replies: 2 });
    }).pipe(Effect.provide(files)),
  );

  it.effect("lose the words that are to be forgotten, in every month, and nothing else", () =>
    Effect.gen(function* () {
      const { fs, folder, quality, file } = yield* place;
      const old = record("old", now - 40 * 24 * HOUR, { reply: [900] }, 2);
      const kept = record("kept", now - HOUR, {}, 1);
      const last = record("last", now, {}, 1);
      for (const entry of [old, kept, last]) yield* quality.save(() => entry);
      yield* fs.writeFileString(file("2027-03.jsonl.tmp"), "florist");
      yield* fs.writeFileString(file("2027-03.jsonl"), '{"callId":"torn","missedQ\n', {
        flag: "a",
      });
      const seen: string[] = [];
      const erased = yield* quality.erase((call) => {
        if (call.newest) seen.push(call.callId);
        return call.callId !== "kept";
      });
      assert.isTrue(erased);
      assert.deepStrictEqual(seen, ["last"]);
      const read = (month: string) =>
        Effect.map(fs.readFileString(file(`${month}.jsonl`)), (text) =>
          text
            .trim()
            .split("\n")
            .map((line) => decode(line)),
        );
      assert.deepStrictEqual(yield* read("2027-01"), [{ ...old, missedQuestions: [] }]);
      assert.deepStrictEqual(yield* read("2027-03"), [kept, { ...last, missedQuestions: [] }]);
      assert.strictEqual((yield* fs.stat(file("2027-03.jsonl"))).mode & 0o777, 0o600);
      assert.sameMembers(yield* fs.readDirectory(folder), [
        "2027-01.jsonl",
        "2027-03.jsonl",
        "summary.json",
      ]);
    }).pipe(Effect.provide(files)),
  );

  it.effect("admit it when words could not be removed", () =>
    Effect.gen(function* () {
      const { fs, folder, quality } = yield* place;
      yield* fs.writeFileString(folder, "in the way");
      assert.isFalse(yield* quality.erase(() => true));
    }).pipe(Effect.provide(files)),
  );

  it.effect("may be impossible to write without anyone noticing", () =>
    Effect.gen(function* () {
      const { fs, folder, quality } = yield* place;
      yield* fs.writeFileString(folder, "in the way");
      yield* quality.save(() => record("one", now));
      assert.strictEqual(yield* fs.readFileString(folder), "in the way");
    }).pipe(Effect.provide(files)),
  );
});

describe("who is told about a call", () => {
  const ended = (
    turns: Partial<VoiceCallQuality.Turns>,
    closed: VoiceCallQuality.CallRecord["closed"] = "hang_up",
  ) => VoiceCallQuality.letDown({ ...VoiceCallQuality.openTally().turns, ...turns }, closed);

  it("nobody, when the person only heard the greeting, talked to others or was answered", () => {
    assert.isNull(ended({}));
    assert.isNull(ended({ ignored: 2, worded: 2 }));
    assert.isNull(ended({ heardNothing: 4, noReplyDue: 5, ignored: 2, worded: 2 }));
    assert.isNull(ended({ answered: 1, ignored: 9, worded: 10 }));
    assert.isNull(ended({ answered: 3 }));
    // One slip in a call that otherwise worked, and as many answers as failures.
    assert.isNull(ended({ answered: 1, lost: 1 }));
    assert.isNull(ended({ answered: 2, lost: 1, unheard: 1 }));
  });

  it("the person, when nothing or less than half was answered, with the main reason", () => {
    assert.include(ended({ unheard: 1 })!.body, "It could not hear you");
    assert.include(ended({ refused: 2, lost: 1, ignored: 9 })!.body, "busy or not running");
    assert.include(ended({ unheard: 2, lost: 1, ignored: 3 })!.body, "It could not hear you");
    const mostly = ended({ answered: 1, timedOut: 2, lost: 1 })!.body;
    assert.include(mostly, "3 of the 4 things you said");
    assert.include(mostly, "It took too long.");
  });

  it("does not call a call that went quiet the last one, which it may not be", () => {
    for (const turns of [{ worded: 4 }, { lost: 1 }, { answered: 1, lost: 3 }]) {
      assert.include(ended(turns)!.body, "on your last call");
      assert.include(ended(turns, "idle")!.body, "on a recent call");
      assert.notInclude(ended(turns, "idle")!.body, "last call");
    }
  });
});

/** Two calls' worth of counting, over the real service. */
const counted = <A, E, R>(
  use: (
    quality: VoiceCallQuality.VoiceCallQuality["Service"],
    raised: ReadonlyArray<DirectorHealthPush.VoiceCondition>,
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.suspend(() => {
    const raised: DirectorHealthPush.VoiceCondition[] = [];
    return Effect.gen(function* () {
      yield* TestClock.setTime(now);
      return yield* use(yield* VoiceCallQuality.VoiceCallQuality, raised);
    }).pipe(
      Effect.provide(
        VoiceCallQuality.layer.pipe(
          Layer.provide(alerting(raised)),
          Layer.provideMerge(configLayer(process.cwd(), { prefix: "voice-call-counting-" })),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );
  });
const words = (text: string, speaker?: string) => Effect.succeed({ text, speaker });
const down = Effect.fail(new VoiceConversationError({ reason: "provider" }));

describe("speech sent to be heard", () => {
  it.effect("counts for a hung service that the caller gave up on, and alerts once", () =>
    counted((quality, raised) =>
      Effect.gen(function* () {
        const tally = yield* quality.open("call-hung");
        // The pause and the whole sentence are the same speech, and neither ever comes back.
        const pause = yield* Effect.forkChild(quality.hearing("call-hung")(Effect.never, false), {
          startImmediately: true,
        });
        yield* TestClock.adjust("1 second");
        yield* Effect.forkChild(quality.hearing("call-hung")(Effect.never, true), {
          startImmediately: true,
        });
        yield* TestClock.adjust("8800 millis");
        yield* quality.close("call-hung");
        yield* Fiber.interrupt(pause);
        assert.deepInclude(tally.turns, { unheard: 1, answered: 0 });
        const saved = () =>
          VoiceCallQuality.finishTally(tally, {
            callId: "call-hung",
            startedAt: now,
            endedAt: now + 9_800,
            closed: "hang_up",
            keepWords: false,
          });
        yield* quality.save(saved);
        assert.deepStrictEqual(
          raised.map(({ key, over }) => [key, over]),
          [["voice-call:call-hung", true]],
        );
      }),
    ),
  );

  it.effect("does not count a guess that was dropped, failed or repeated while words came", () =>
    counted((quality) =>
      Effect.gen(function* () {
        const { turns } = yield* quality.open("call-fine");
        const hear = quality.hearing("call-fine");
        // The person talked on, so the guess at the pause was dropped.
        const guess = yield* Effect.forkChild(hear(Effect.never, false), {
          startImmediately: true,
        });
        yield* TestClock.adjust("1 second");
        yield* Fiber.interrupt(guess);
        assert.strictEqual(turns.unheard, 0);
        // The guess failed and the whole sentence was heard right after.
        yield* Effect.exit(hear(down, false));
        assert.strictEqual(turns.unheard, 1);
        yield* hear(words("What is waiting?"), true);
        assert.strictEqual(turns.unheard, 0);
        // An answer that cannot be used, such as a clip that is too long, is no outage.
        yield* Effect.exit(
          hear(Effect.fail(new VoiceConversationError({ reason: "invalid_input" })), true),
        );
        yield* hear(words(" "), true);
        yield* hear(words("", "other"), true);
        yield* hear(words(""), false);
        assert.deepInclude(turns, { unheard: 0, heardNothing: 1, noReplyDue: 1 });
      }),
    ),
  );

  it.effect("belongs to the one open call when the app is too old to name it", () =>
    counted((quality) =>
      Effect.gen(function* () {
        const first = yield* quality.open("call-first");
        yield* Effect.exit(quality.hearing(undefined)(down, true));
        assert.strictEqual(first.turns.unheard, 1);
        // With two calls open it could be either's, so it counts for neither.
        const second = yield* quality.open("call-second");
        yield* TestClock.adjust("1 minute");
        yield* Effect.exit(quality.hearing(undefined)(down, true));
        yield* Effect.exit(quality.hearing("call-unknown")(down, true));
        assert.deepStrictEqual([first.turns.unheard, second.turns.unheard], [1, 0]);
        yield* Effect.exit(quality.hearing("call-second")(down, true));
        assert.strictEqual(second.turns.unheard, 1);
        // A call that was dropped without hanging up stops being one after a while.
        yield* TestClock.adjust("9 minutes");
        // Typing to the Director sends nothing to be heard, and is still the same call.
        yield* VoiceCallQuality.spokenTurn({
          tally: () => second,
          words: "What is waiting?",
          streamed: true,
          said: () => false,
          gone: () => false,
        }).arriving(Effect.void);
        yield* TestClock.adjust("9 minutes");
        assert.isTrue(yield* quality.inCall);
        assert.strictEqual(yield* quality.openCalls, 1);
        // Speech that may belong elsewhere does not keep it going, nor does any that surely does.
        yield* quality.hearing(undefined)(words("Take this down."), true);
        yield* Effect.exit(quality.hearing(null)(down, true));
        assert.strictEqual(second.turns.unheard, 1);
        yield* TestClock.adjust("1 minute");
        assert.isFalse(yield* quality.inCall);
      }),
    ),
  );
});

describe("lines that arrive with words", () => {
  const silence = { handled: true, speech: "" } as VoiceDirectorReply;
  /** Says each line and gives up on it after 4 seconds, as talking on or hanging up does. */
  const saying = (
    tally: VoiceCallQuality.CallTally,
    lines: ReadonlyArray<string>,
    work: Effect.Effect<VoiceDirectorReply>,
  ) =>
    Effect.forEach(
      lines,
      (line) =>
        Effect.gen(function* () {
          const turn = VoiceCallQuality.spokenTurn({
            tally: () => tally,
            words: line,
            streamed: true,
            said: () => false,
            gone: () => false,
          });
          const running = yield* Effect.forkChild(turn.arriving(turn.answering(work)), {
            startImmediately: true,
          });
          yield* TestClock.adjust("4 seconds");
          yield* Fiber.interrupt(running);
        }),
      { discard: true },
    );
  const hangUp = (
    quality: VoiceCallQuality.VoiceCallQuality["Service"],
    id: string,
    tally: VoiceCallQuality.CallTally,
  ) =>
    Effect.andThen(
      quality.close(id),
      quality.save(() =>
        VoiceCallQuality.finishTally(tally, {
          callId: id,
          startedAt: now,
          endedAt: now,
          closed: "hang_up",
          keepWords: true,
        }),
      ),
    );
  const HELLO = ["Hello?", "Hello?", "Hello?"];

  it.effect.each([
    ["cut off by the next one", 3, Effect.never],
    ["taken for the Director's own voice", 3, Effect.succeed(silence)],
    ["cut off by the next one", 2, Effect.never],
    ["taken for the Director's own voice", 2, Effect.succeed(silence)],
  ] as const)("alert when three were %s (%i)", ([, count, work]) =>
    counted((quality, raised) =>
      Effect.gen(function* () {
        const tally = yield* quality.open("call-hello");
        // Other people's voices have no words for the Director.
        yield* quality.hearing("call-hello")(words("", "other"), true);
        yield* saying(tally, HELLO.slice(0, count), work);
        yield* hangUp(quality, "call-hello", tally);
        assert.deepStrictEqual(
          raised.map(({ body }) => body),
          count === 3
            ? [
                "The Director heard you 3 times on your last call and never answered. Call again to try once more.",
              ]
            : [],
        );
      }),
    ),
  );

  it.effect("on a call that went quiet are saved and told, and the call goes on", () =>
    counted((quality, raised) =>
      Effect.gen(function* () {
        const { fs, file } = yield* place;
        const lines = Effect.map(fs.readFileString(file("2027-03.jsonl")), (text) =>
          text
            .trim()
            .split("\n")
            .map((line) => decode(line) as VoiceCallQuality.CallRecord),
        );
        const summary = Effect.map(
          fs.readFileString(file("summary.json")),
          (text) => decode(text) as { calls: number },
        );
        const before = yield* quality.open("call-before");
        VoiceCallQuality.noteMissed(before, FLORIST, true);
        yield* hangUp(quality, "call-before", before);
        const tally = yield* quality.open("call-lost");
        VoiceCallQuality.noteMissed(tally, FLORIST, true);
        yield* saying(tally, HELLO, Effect.never);
        yield* TestClock.adjust("9 minutes");
        yield* quality.saveQuiet;
        assert.isEmpty(raised);
        yield* TestClock.adjust("1 minute");
        yield* quality.saveQuiet;
        yield* quality.saveQuiet;
        assert.deepStrictEqual(
          raised.map(({ key }) => key),
          ["voice-call:call-lost"],
        );
        assert.include(raised[0]!.body, "3 times on a recent call");
        const quiet = yield* lines;
        assert.deepStrictEqual(
          quiet.map(({ callId, closed }) => [callId, closed]),
          [
            ["call-before", "hang_up"],
            ["call-lost", "idle"],
          ],
        );
        assert.deepInclude(quiet[1], {
          endedAt: at(now + 8_000),
          missed: 1,
          missedQuestions: [],
        });
        // It is still open, so the last call is the one before it.
        const newest: string[] = [];
        yield* quality.erase((call) => {
          if (call.newest) newest.push(call.callId);
          return false;
        });
        assert.deepStrictEqual(newest, ["call-before"]);

        // The person comes back, says as much again and hangs up.
        yield* saying(tally, HELLO, Effect.never);
        assert.isTrue(yield* quality.inCall);
        yield* hangUp(quality, "call-lost", tally);
        assert.lengthOf(raised, 1);
        const last = yield* lines;
        assert.deepStrictEqual(
          last.map(({ callId, closed, turns }) => [callId, closed, turns?.worded]),
          [
            ["call-before", "hang_up", 0],
            ["call-lost", "hang_up", 6],
          ],
        );
        assert.lengthOf(last[1]!.missedQuestions, 1);
        assert.strictEqual((yield* summary).calls, 2);
      }),
    ),
  );

  it.effect("are answered even when they cannot be counted", () =>
    Effect.gen(function* () {
      const turn = VoiceCallQuality.spokenTurn({
        tally: () => {
          throw new Error("broken");
        },
        words: "What is waiting?",
        streamed: true,
        said: () => false,
        gone: () => false,
      });
      assert.strictEqual(yield* turn.arriving(turn.answering(Effect.succeed(silence))), silence);
      const cut = yield* Effect.forkChild(turn.arriving(turn.answering(Effect.never)), {
        startImmediately: true,
      });
      yield* Fiber.interrupt(cut);
    }),
  );
});

describe("a spoken turn", () => {
  const reply = (change: Partial<VoiceDirectorReply> = {}): VoiceDirectorReply => ({
    handled: true,
    speech: "Two are waiting.",
    tool: null,
    screen: null,
    pending: false,
    directorThreadId: null,
    directorName: "Director",
    ...change,
  });
  const LOST = "Sorry, I lost that one. Can you say it again?";
  /** The one outcome a turn was counted as, or null. */
  const outcome = <E>(
    work: Effect.Effect<VoiceDirectorReply, E>,
    { waits = 0, streamed = true } = {},
  ) =>
    Effect.gen(function* () {
      const tally = VoiceCallQuality.openTally();
      const turn = VoiceCallQuality.spokenTurn({
        tally: () => tally,
        words: "What is waiting?",
        streamed,
        failed: VoiceDirectorTools.failedAs,
        said: () => false,
        gone: () => false,
      });
      const running = yield* Effect.forkChild(turn.arriving(turn.answering(work)), {
        startImmediately: true,
      });
      yield* TestClock.adjust(waits);
      yield* Fiber.interrupt(running);
      const { worded, ...outcomes } = tally.turns;
      assert.strictEqual(worded, 1);
      const found = Object.entries(outcomes).filter(([, count]) => count > 0);
      assert.isAtMost(found.length, 1);
      return found[0]?.[0] ?? null;
    });

  it.effect("is counted by how it ended", () =>
    Effect.gen(function* () {
      const answer = (change?: Partial<VoiceDirectorReply>) => Effect.succeed(reply(change));
      assert.strictEqual(yield* outcome(answer()), "answered");
      assert.strictEqual(yield* outcome(answer({ speech: "", ignored: true })), "ignored");
      // Only a streamed reply says that it ignored a line. Its other silences are to an echo.
      const silent = answer({ speech: "" });
      assert.strictEqual(yield* outcome(silent, { streamed: false }), "ignored");
      assert.strictEqual(yield* outcome(silent), "noReplyDue");
      assert.strictEqual(yield* outcome(answer({ speech: "", tool: "stop_voice" })), "answered");
      assert.strictEqual(yield* outcome(answer({ speech: `Wait. ${LOST}` })), "lost");
      // A plain reason is not an answer, or an outage would look like a good call.
      const down = "I can't reach my language model right now, so I can't answer that.";
      const board = " I can still read the board and take simple changes.";
      assert.strictEqual(yield* outcome(answer({ speech: down + board })), "refused");
      const late = "My language model took too long to answer that. Please ask me again.";
      assert.strictEqual(yield* outcome(answer({ speech: `No Miller here. ${late}` })), "timedOut");
      // Asking back is a reply. Listing what it can do instead is not.
      const asks = answer({ speech: "Do you want me to pause it?", tool: "clarify" });
      assert.strictEqual(yield* outcome(asks), "answered");
      const lists = answer({ speech: "I can check any item.", tool: "clarify" });
      assert.strictEqual(yield* outcome(lists), "lost");
      assert.strictEqual(yield* outcome(Effect.fail("broken")), "lost");
      // The reason the model gave, whichever way the turn then ended.
      const busy = VoiceCallQuality.noteTrouble("refused");
      assert.strictEqual(yield* outcome(Effect.andThen(busy, answer({ speech: LOST }))), "refused");
      const slow = VoiceCallQuality.notingTrouble(
        Effect.succeed({ ok: false, reason: "timeout" } as const),
      );
      assert.strictEqual(
        yield* outcome(Effect.andThen(slow, answer({ speech: LOST }))),
        "timedOut",
      );
      // Talking on at once is no failure. Leaving after a long silence is.
      assert.isNull(yield* outcome(Effect.never, { waits: 2_000 }));
      assert.strictEqual(yield* outcome(Effect.never, { waits: 6_000 }), "timedOut");
    }),
  );

  it.effect("sent twice counts once, and said again counts again", () =>
    Effect.gen(function* () {
      const tally = VoiceCallQuality.openTally();
      const send = (words: string, change: Partial<VoiceDirectorReply>) =>
        Effect.suspend(() => {
          const turn = VoiceCallQuality.spokenTurn({
            tally: () => tally,
            words,
            streamed: true,
            said: () => false,
            gone: () => false,
          });
          return turn.arriving(turn.answering(Effect.succeed(reply(change))));
        });
      const ignored = { speech: "", ignored: true };
      yield* send("Are you there?", ignored);
      yield* TestClock.adjust("300 millis");
      yield* send("are you there? ", ignored);
      assert.deepInclude(tally.turns, { ignored: 1, answered: 0 });
      yield* TestClock.adjust("3 seconds");
      yield* send("Are you there?", ignored);
      assert.deepInclude(tally.turns, { ignored: 2, answered: 0 });
      // Whichever of the two is answered, the line was.
      yield* send("Are you there?", {});
      yield* send("Are you there?", ignored);
      assert.deepInclude(tally.turns, { ignored: 1, answered: 1 });
    }),
  );
});

const callId = "call-quality";
const counting: Pick<
  VoiceCallQuality.VoiceCallQuality["Service"],
  "open" | "close" | "hearing" | "answering"
> = {
  open: () => Effect.sync(() => VoiceCallQuality.openTally()),
  close: () => Effect.void,
  hearing: () => (request) => request,
  answering: () => (work) => work,
};
/** A streamed call, and the records it leaves. */
const withCall = <A, E>(
  use: (call: {
    readonly say: (text: string, heard?: string) => Effect.Effect<void>;
    readonly stream: VoiceDirectorStream.VoiceDirectorStream["Service"];
    readonly tools: VoiceDirectorTools.VoiceDirectorTools["Service"];
    readonly saved: Queue.Queue<VoiceCallQuality.CallRecord>;
  }) => Effect.Effect<A, E>,
  options: {
    readonly memory?: boolean;
    readonly quality?: Layer.Layer<VoiceCallQuality.VoiceCallQuality>;
    readonly respond?: VoiceDirectorLlm.VoiceDirectorLlm["Service"]["respond"];
    readonly converse?: VoiceDirectorLlm.VoiceDirectorLlm["Service"]["converse"];
  } = {},
) =>
  Effect.gen(function* () {
    const saved = yield* Queue.unbounded<VoiceCallQuality.CallRecord>();
    return yield* Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const stream = yield* VoiceDirectorStream.VoiceDirectorStream;
      const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
      yield* tools.turn({ callId, action: "start" });
      return yield* use({
        stream,
        tools,
        saved,
        say: (text, heard) =>
          Stream.runDrain(
            stream.turn({
              turn: {
                callId,
                action: "utterance",
                text,
                ...(heard === undefined ? {} : { heard }),
              },
              speech: { format: "pcm" },
              timing: { requestSentMs: 300 },
            }),
          ).pipe(Effect.orDie),
      });
    }).pipe(
      Effect.provide(
        VoiceDirectorStream.layer.pipe(
          Layer.provideMerge(VoiceDirectorTools.layer),
          Layer.provideMerge(
            options.quality ??
              Layer.mock(VoiceCallQuality.VoiceCallQuality)({
                ...counting,
                save: (entry) => Effect.suspend(() => Queue.offer(saved, entry())),
                erase: () => Effect.succeed(true),
              }),
          ),
          Layer.provideMerge(
            Layer.succeed(VoiceBusinessFacts.VoiceBusinessFacts, { read: Effect.succeed(null) }),
          ),
          Layer.provideMerge(
            Layer.succeed(VoiceDirectorLlm.VoiceDirectorLlm, {
              respond: options.respond ?? (() => Effect.succeed(null)),
              ...(options.converse ? { converse: options.converse } : {}),
            }),
          ),
          Layer.provideMerge(
            Layer.succeed(VoiceConversation.VoiceConversation, {
              streamSpeech: () => Stream.make({ pcm: new Uint8Array([1, 0]), sampleRate: 44_100 }),
            } as unknown as VoiceConversation.VoiceConversation["Service"]),
          ),
          Layer.provideMerge(DirectorStore.layer),
          Layer.provideMerge(AgentWorkspace.layer),
          Layer.provideMerge(
            ServerSettingsService.layerTest({
              director2: {
                enabled: true,
                voiceDirectorCall: true,
                voiceDirectorConversation: true,
                voiceDirectorMemory: options.memory ?? true,
                voiceDirectorBusinessFacts: true,
              },
            }),
          ),
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(SqlitePersistenceMemory),
        ),
      ),
    );
  });

const GIRAFFE = "Director, how tall is a giraffe?";
const UNSEEN = "Director, how much cash did we collect this month?";

describe("the record of a call", () => {
  it.effect("is saved once, at the hang-up", () =>
    withCall(({ say, tools, saved }) =>
      Effect.gen(function* () {
        yield* say("Director, what's open?");
        yield* say(UNSEEN, "Nothing is");
        yield* tools.turn({ callId, action: "end" });
        // Closing the tab can repeat a hang-up that was already on its way.
        yield* tools.turn({ callId, action: "end" });
        const entry = yield* Queue.take(saved);
        assert.deepInclude(entry, {
          callId,
          closed: "hang_up",
          replies: 2,
          interruptions: 1,
          missed: 1,
          // Asked about the business, so counted and no more.
          missedQuestions: [],
          replyStart: { middleMs: 300, p95Ms: 300, timesMs: [300, 300] },
        });
        yield* tools.turn({ callId: "call-next", action: "start" });
        yield* tools.turn({ callId: "call-next", action: "end" });
        assert.strictEqual((yield* Queue.take(saved)).callId, "call-next");
      }),
    ),
  );

  it.effect("only counts a missed question while call memory is off", () =>
    withCall(
      ({ say, tools, saved }) =>
        Effect.gen(function* () {
          yield* say(GIRAFFE);
          yield* tools.turn({ callId, action: "end" });
          const entry = yield* Queue.take(saved);
          assert.deepInclude(entry, { missed: 1, missedQuestions: [] });
        }),
      { memory: false },
    ),
  );

  it.effect("counts lookups that found nothing and words nobody could place, not answers", () =>
    withCall(({ say, tools, saved }) =>
      Effect.gen(function* () {
        yield* say("Director, what's open?");
        yield* say("Director, look up zebra crossings in the knowledge base");
        yield* say(GIRAFFE);
        yield* say("Director, tell me about the giraffe gallery");
        yield* say("Director, what's the payroll total?");
        yield* tools.turn({ callId, action: "end" });
        const entry = yield* Queue.take(saved);
        assert.deepStrictEqual(entry.missedQuestions, [
          "Director, look up zebra crossings in the knowledge base",
          GIRAFFE,
          "Director, tell me about the giraffe gallery",
        ]);
        assert.strictEqual(entry.replies, 5);
      }),
    ),
  );

  it.effect("counts a sentence said in two halves once", () =>
    withCall(({ stream, tools, saved }) =>
      Effect.gen(function* () {
        const hear = (text: string, half: { heard?: string; continues?: string } = {}) =>
          Stream.runDrain(
            stream.turn({
              turn: { callId, action: "utterance", text, ...half },
              speech: { format: "pcm" },
            }),
          );
        yield* hear("Director, how tall is a giraffe");
        yield* hear("and an elephant?", {
          heard: "",
          continues: "Director, how tall is a giraffe",
        });
        yield* tools.turn({ callId, action: "end" });
        assert.deepInclude(yield* Queue.take(saved), {
          missed: 1,
          missedQuestions: ["Director, how tall is a giraffe and an elephant?"],
        });
      }),
    ),
  );

  it.effect("ends with the last turn when a call never hung up", () =>
    withCall(({ say, tools, saved }) =>
      Effect.gen(function* () {
        yield* TestClock.adjust("1 minute");
        yield* say("Director, what's open?");
        yield* TestClock.adjust("4 hours");
        yield* tools.turn({ callId: "call-next", action: "start" });
        const entry = yield* Queue.take(saved);
        assert.deepInclude(entry, { callId, closed: "idle", endedAt: at(now + 60_000) });
        yield* tools.turn({ callId, action: "end" });
        yield* tools.turn({ callId: "call-next", action: "end" });
        assert.strictEqual((yield* Queue.take(saved)).callId, "call-next");
      }),
    ),
  );

  it.effect("cannot hold up or fail the hang-up", () =>
    Effect.forEach([Effect.never, Effect.die("the disk is gone")], (save) =>
      withCall(
        ({ tools }) =>
          Effect.gen(function* () {
            const answer = yield* tools.turn({ callId, action: "end" });
            assert.isTrue(answer.handled);
          }),
        {
          quality: Layer.mock(VoiceCallQuality.VoiceCallQuality)({
            ...counting,
            save: () => save,
            erase: () => Effect.succeed(true),
          }),
        },
      ),
    ),
  );
});

/** Every saved question, by call, as the files hold them. */
const savedQuestions = Effect.gen(function* () {
  const { fs, folder, file } = yield* place;
  const questions: Record<string, ReadonlyArray<string>> = {};
  for (const name of yield* fs.readDirectory(folder))
    if (name.endsWith(".jsonl"))
      for (const line of (yield* fs.readFileString(file(name))).trim().split("\n")) {
        const { callId: id, missedQuestions } = decode(line) as VoiceCallQuality.CallRecord;
        questions[id] = missedQuestions;
      }
  return questions;
});
const FLORIST = "What did the florist say?";
type Tools = VoiceDirectorTools.VoiceDirectorTools["Service"];
const asking = (tools: Tools) => (id: string, text: string) =>
  tools.turn({ callId: id, action: "utterance", text });

describe("a call over the real counting", () => {
  it.effect("keeps every outcome, and tells the person once when none was an answer", () =>
    Effect.gen(function* () {
      const raised: DirectorHealthPush.VoiceCondition[] = [];
      const context = yield* Layer.build(
        VoiceCallQuality.layer.pipe(
          Layer.provide(alerting(raised)),
          Layer.provideMerge(configLayer(process.cwd(), { prefix: "voice-call-whole-" })),
          Layer.provideMerge(NodeServices.layer),
        ),
      );
      const quality = Context.get(context, VoiceCallQuality.VoiceCallQuality);
      yield* withCall(
        ({ say, tools }) =>
          Effect.gen(function* () {
            yield* quality.soundStarted({ callId, kind: "greeting", firstAudioMs: 700.4 });
            yield* say(GIRAFFE);
            yield* TestClock.adjust("5 seconds");
            yield* say(GIRAFFE);
            yield* quality.soundStarted({ callId, kind: "reply", firstAudioMs: 1_900 });
            // Someone who only listens to the greeting is let down by nothing.
            yield* tools.turn({ callId: "call-greeting", action: "start" });
            yield* tools.turn({ callId: "call-greeting", action: "end" });
            yield* tools.turn({ callId, action: "end" });
            yield* tools.turn({ callId, action: "end" });
            for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow;
            yield* quality.erase(() => false);
          }),
        {
          quality: Layer.succeed(VoiceCallQuality.VoiceCallQuality, quality),
          respond: () => Effect.as(VoiceCallQuality.noteTrouble("refused"), null),
        },
      );
      assert.deepStrictEqual(
        raised.map(({ key }) => key),
        [`voice-call:${callId}`],
      );
      const { fs, file } = yield* place.pipe(Effect.provide(context));
      const lines = (yield* fs.readFileString(file("2027-03.jsonl"))).trim().split("\n");
      const saved = lines.map((line) => decode(line) as VoiceCallQuality.CallRecord);
      assert.deepInclude(
        saved.find((entry) => entry.callId === callId),
        {
          turns: {
            answered: 0,
            ignored: 0,
            noReplyDue: 0,
            lost: 0,
            refused: 2,
            timedOut: 0,
            unheard: 0,
            heardNothing: 0,
            worded: 2,
          },
          soundStarted: { greetingMs: 700, repliesMs: [1_900] },
        },
      );
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    [5, ["The Director heard you 5 times on your last call and never answered."]],
    [2, []],
  ] as const)("a call of %i lines all taken as talk in the room", ([count, told]) =>
    counted((quality, raised) =>
      withCall(
        ({ say, tools }) =>
          Effect.gen(function* () {
            for (const line of [
              "I think we should start with the first one.",
              "The blue one looks better to me.",
              "We could also move it to the morning.",
              "That sounds like a good plan for tomorrow.",
              "It never says anything back to me.",
            ].slice(0, count)) {
              yield* say(line);
              yield* TestClock.adjust("5 seconds");
            }
            yield* tools.turn({ callId, action: "end" });
            // Saving goes on in the background, and takes the lock that this waits for.
            for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow;
            yield* quality.erase(() => false);
          }),
        {
          quality: Layer.succeed(VoiceCallQuality.VoiceCallQuality, quality),
          converse: (_input, _say, options) =>
            Effect.sync(() => {
              options?.unmet?.("not_for_me");
              return null;
            }),
        },
      ).pipe(
        Effect.andThen(
          Effect.sync(() =>
            assert.deepStrictEqual(
              raised.map(({ body }) => body.split(/(?<=\.) /)[0]),
              [...told],
            ),
          ),
        ),
      ),
    ),
  );
});

describe("asking to forget", () => {
  /** A call from last month, one from today, one that dropped and is still open, and this one. */
  const withPast = (
    use: (call: {
      readonly ask: ReturnType<typeof asking>;
      /** Ends both open calls and gives what the files then hold. */
      readonly hangUp: Effect.Effect<Record<string, ReadonlyArray<string>>>;
    }) => Effect.Effect<void, VoiceConversationError>,
  ) =>
    Effect.gen(function* () {
      const context = yield* Layer.build(files);
      const quality = Context.get(context, VoiceCallQuality.VoiceCallQuality);
      yield* withCall(
        ({ tools }) =>
          Effect.gen(function* () {
            const ask = asking(tools);
            yield* quality.save(() => record("january", now - 40 * 24 * HOUR, {}, 1));
            yield* quality.save(() => record("today", now - HOUR, {}, 1));
            yield* tools.turn({ callId: "call-dropped", action: "start" });
            yield* ask("call-dropped", GIRAFFE);
            yield* ask(callId, GIRAFFE);
            const hangUp = Effect.gen(function* () {
              yield* tools.turn({ callId: "call-dropped", action: "end" });
              yield* tools.turn({ callId, action: "end" });
              // Both records queue up to be written, and this then waits behind them.
              for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow;
              yield* quality.erase(() => false);
              return yield* savedQuestions;
            }).pipe(Effect.provide(context), Effect.orDie);
            yield* use({ ask, hangUp });
          }),
        { quality: Layer.succeed(VoiceCallQuality.VoiceCallQuality, quality) },
      );
    }).pipe(Effect.scoped);

  it.effect("takes the words of every call it covers, also a dropped one", () =>
    withPast(({ ask, hangUp }) =>
      Effect.gen(function* () {
        yield* ask(callId, "Director, forget everything");
        const done = yield* ask(callId, "Director, confirm");
        assert.notInclude(done.speech, "couldn't");
        assert.deepStrictEqual(yield* hangUp, {
          january: [],
          today: [],
          "call-dropped": [],
          [callId]: [],
        });
      }),
    ),
  );

  it.effect("keeps to the day that was named", () =>
    withPast(({ ask, hangUp }) =>
      Effect.gen(function* () {
        yield* ask(callId, "Director, forget everything from today");
        yield* ask(callId, "Director, confirm");
        assert.deepStrictEqual(yield* hangUp, {
          january: [FLORIST],
          today: [],
          "call-dropped": [],
          [callId]: [],
        });
      }),
    ),
  );

  it.effect("takes the words about a topic even when no note is about it", () =>
    withPast(({ ask, hangUp }) =>
      Effect.gen(function* () {
        yield* ask(callId, "Director, forget everything about the florist");
        assert.deepStrictEqual(yield* hangUp, {
          january: [],
          today: [],
          "call-dropped": [GIRAFFE],
          [callId]: [GIRAFFE],
        });
      }),
    ),
  );

  it.effect("takes the words of a call that left no note", () =>
    withPast(({ ask, hangUp }) =>
      Effect.gen(function* () {
        assert.strictEqual(
          (yield* ask(callId, "Director, forget the last call")).speech,
          "I don't have any saved notes from then.",
        );
        assert.deepStrictEqual(yield* hangUp, {
          january: [FLORIST],
          today: [FLORIST],
          "call-dropped": [],
          [callId]: [GIRAFFE],
        });
      }),
    ),
  );

  it.effect("takes nothing when it is called off, or nothing is there to forget", () =>
    withPast(({ ask, hangUp }) =>
      Effect.gen(function* () {
        yield* ask(callId, "Director, forget everything");
        assert.strictEqual((yield* ask(callId, "No")).speech, "Okay, I'll keep them.");
        assert.strictEqual(
          (yield* ask(callId, "Director, forget everything from last month")).speech,
          "I don't have any saved notes from then.",
        );
        assert.deepStrictEqual(yield* hangUp, {
          january: [FLORIST],
          today: [FLORIST],
          "call-dropped": [GIRAFFE],
          [callId]: [GIRAFFE],
        });
      }),
    ),
  );

  it.effect("says so when the saved words could not be removed", () =>
    withCall(
      ({ tools }) =>
        Effect.gen(function* () {
          const ask = asking(tools);
          yield* ask(callId, GIRAFFE);
          yield* ask(callId, "Director, forget everything");
          const done = yield* ask(callId, "Director, confirm");
          assert.strictEqual(done.tool, "forget_notes");
          assert.include(done.speech, "those may still be saved");
        }),
      {
        quality: Layer.mock(VoiceCallQuality.VoiceCallQuality)({
          ...counting,
          save: () => Effect.void,
          erase: () => Effect.succeed(false),
        }),
      },
    ),
  );
});
