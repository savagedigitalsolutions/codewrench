import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type VoiceDirectorTurn,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as DirectorStore from "../director/DirectorStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { CUT_OFF, CUT_OFF_COMMAND, LOST_QUESTION, MAYBE_DONE } from "./voiceCallBack.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";

const callId = "call-0001";
/** The board outlives the server; what the server knew about its calls does not. */
const board = DirectorStore.layer.pipe(
  Layer.provideMerge(AgentWorkspace.layer),
  Layer.provideMerge(
    ServerSettingsService.layerTest({
      autoPilotFailover: false,
      director2: { voiceDirectorCall: true, enabled: true },
      providerInstances: {
        [ProviderInstanceId.make("local")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Local",
          environment: [
            { name: "ANTHROPIC_BASE_URL", value: "http://127.0.0.1:4017", sensitive: false },
          ],
          enabled: true,
          config: { customModels: [{ slug: "local-model", name: "Local Model" }] },
        },
      },
    }),
  ),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(SqlitePersistenceMemory),
);
const boot = Effect.gen(function* () {
  const context = yield* Layer.build(Layer.fresh(VoiceDirectorTools.layer));
  const { turn } = Context.get(context, VoiceDirectorTools.VoiceDirectorTools);
  return {
    turn,
    say: (text: string, extra?: Partial<VoiceDirectorTurn>) =>
      turn({ callId, action: "utterance", text, ...extra }),
  };
});

const order = "Spin up a session to look into the slow start";
/** The same server with a model that starts work at once, and what it started. */
const bootWithWork = Effect.gen(function* () {
  const launched: Array<string> = [];
  const work = Layer.mergeAll(
    Layer.mock(ProjectService.ProjectService)({
      listShells: () =>
        Effect.succeed([
          { id: ProjectId.make("proj-main"), title: "Main", workspaceRoot: "/tmp/main" },
        ] as never),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({}),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      launch: (input) =>
        Effect.sync(() => {
          launched.push(input.title ?? "");
          return {
            threadId: input.threadId ?? ThreadId.make("thread-launched"),
            projectId: input.projectId,
            created: true,
            initialMessageSent: true,
          } as never;
        }),
    }),
    Layer.mock(VoiceDirectorLlm.VoiceDirectorLlm)({
      respond: () => Effect.succeed(null),
      converse: () =>
        Effect.succeed({
          kind: "execute",
          speech: "Starting that now.",
          execution: {
            action: "launch_session",
            title: "Slow start",
            message: "Find out why the start is slow.",
            projectId: "proj-main",
          },
        } as never),
    }),
  );
  const context = yield* Layer.build(
    Layer.fresh(VoiceDirectorTools.layer.pipe(Layer.provide(work))),
  );
  const tools = Context.get(context, VoiceDirectorTools.VoiceDirectorTools);
  const { turn } = tools;
  const live = {
    say: () => Effect.void,
    said: () => "",
    gone: Effect.never,
    isGone: () => false,
    expectReply: Effect.void,
    acknowledged: () => false,
  };
  return {
    turn,
    launched,
    say: (text: string, extra?: Partial<VoiceDirectorTurn>) =>
      turn({ callId, action: "utterance", text, ...extra }, live),
    /** Plays the words out loud. */
    play: (speech: string) =>
      Effect.gen(function* () {
        const until = (yield* Clock.currentTimeMillis) + speech.split(" ").length * WORD_MS;
        yield* tools.noteSaying!(callId, speech);
        tools.notePlayed!(callId, until, null);
        tools.noteSpoken!(callId, speech, false, until);
        yield* TestClock.setTime(until);
      }),
    /** What the microphone hears, starting this long after the last sound. */
    hear: (text: string, after: number) =>
      Effect.gen(function* () {
        const from = (yield* Clock.currentTimeMillis) + after;
        const to = from + text.split(" ").length * WORD_MS;
        yield* TestClock.setTime(Math.max(to, from - after) + 500);
        return yield* turn(
          { callId, action: "utterance", text },
          { ...live, spoken: { from, to } },
        );
      }),
  };
});
const WORD_MS = 350;

describe("a restart in the middle of a call", () => {
  it.effect("answers the next question, and says once that the call was cut off", () =>
    Effect.gen(function* () {
      yield* (yield* boot).turn({ callId, action: "start" });
      const after = yield* boot;
      const first = yield* after.say("what's blocked?");
      assert.equal(first.tool, "whats_blocked");
      assert.isTrue(first.speech.startsWith(CUT_OFF));
      const second = yield* after.say("what's blocked?");
      assert.equal(first.speech, `${CUT_OFF} ${second.speech}`);
      assert.notInclude(second.speech, "cut off");
    }).pipe(Effect.scoped, Effect.provide(board)),
  );

  it.effect.each(["Director, confirm", "yes", "Yes, go ahead"])(
    "lets %s from before it change nothing, and asks for the request again",
    (words) =>
      Effect.gen(function* () {
        const store = yield* DirectorStore.DirectorStore;
        const before = yield* boot;
        yield* before.turn({ callId, action: "start" });
        assert.isTrue((yield* before.say("Pause the board")).pending);

        const after = yield* boot;
        const reply = yield* after.say(words);
        assert.equal(reply.speech, LOST_QUESTION);
        assert.isFalse(reply.pending);
        yield* after.say("Director, confirm");
        assert.isFalse((yield* store.board).paused);

        // Asked for again, it takes a new confirmation.
        assert.isTrue((yield* after.say("Pause the board")).pending);
        assert.isFalse((yield* store.board).paused);
        yield* after.say("Director, confirm");
        assert.isTrue((yield* store.board).paused);
      }).pipe(Effect.scoped, Effect.provide(board)),
  );

  it.effect("does not take a tap on a question from before it", () =>
    Effect.gen(function* () {
      const after = yield* boot;
      const reply = yield* after.say("Pause the board", { tapped: "Pause the board" });
      assert.equal(reply.speech, LOST_QUESTION);
    }).pipe(Effect.scoped, Effect.provide(board)),
  );

  it.effect("does not carry out an order by itself, whether or not it was sent before", () =>
    Effect.gen(function* () {
      for (const extra of [{}, { againAfterMs: 20_000 }]) {
        const { say, launched } = yield* bootWithWork;
        const reply = yield* say(order, extra);
        assert.deepEqual(launched, []);
        assert.isTrue(reply.speech.startsWith(CUT_OFF));
        assert.equal(reply.speech.includes("may already have done that"), "againAfterMs" in extra);
        assert.include(reply.speech, "look into the slow start");

        // A yes to what was read back runs it, once, and the cut is not told again.
        assert.notInclude((yield* say("yes")).speech, "cut off");
        assert.deepEqual(launched, ["Slow start"]);
      }
    }).pipe(Effect.scoped, Effect.provide(board)),
  );

  it.effect("carries out an order at once on a call that was not cut off", () =>
    Effect.gen(function* () {
      const { turn, say, launched } = yield* bootWithWork;
      yield* turn({ callId, action: "start" });
      assert.equal((yield* say(order)).speech, "Starting that now.");
      assert.deepEqual(launched, ["Slow start"]);
    }).pipe(Effect.scoped, Effect.provide(board)),
  );

  it.effect("tells of the cut before an order, also when the client checked in first", () =>
    Effect.gen(function* () {
      const { turn, say, launched } = yield* bootWithWork;
      yield* turn({ callId, action: "check_in" });
      assert.isTrue((yield* say(order)).speech.startsWith(CUT_OFF));
      assert.deepEqual(launched, []);
    }).pipe(Effect.scoped, Effect.provide(board)),
  );

  it.effect("announces nothing when the client only checks in", () =>
    Effect.gen(function* () {
      const store = yield* DirectorStore.DirectorStore;
      const before = yield* boot;
      yield* before.turn({ callId, action: "start" });
      const { itemId } = yield* store.command(
        { _tag: "item.create", title: "Album", spec: "Review proofs", priority: "urgent" },
        "owner",
      );
      yield* store.escalate({
        itemId: itemId!,
        question: "Are the proofs ready?",
        kind: "confirm_done",
        actor: "director",
      });
      // The server that has the call announces it; the one that lost the call can't tell it is new.
      const checkIn = { callId, action: "check_in" } as const;
      const after = yield* boot;
      assert.equal((yield* after.turn(checkIn)).speech, "");
      assert.include((yield* before.turn(checkIn)).speech, "Album");
    }).pipe(Effect.scoped, Effect.provide(board)),
  );

  it.effect("does not keep a note from the first words on a call opened again", () =>
    Effect.gen(function* () {
      const reply = yield* (yield* boot).say("Director, remember that the cake is at four");
      assert.equal(reply.speech, `${CUT_OFF} Say that again if you want it done.`);
    }).pipe(Effect.scoped, Effect.provide(board)),
  );

  it.effect("does not open a call that was hung up while the server was away", () =>
    Effect.gen(function* () {
      yield* (yield* boot).turn({ callId, action: "start" });
      const after = yield* boot;
      yield* after.turn({ callId, action: "end" });
      assert.include((yield* after.say("what's blocked?")).speech, "lost track of this call");
    }).pipe(Effect.scoped, Effect.provide(board)),
  );

  it.effect("does not open a call again that was hung up", () =>
    Effect.gen(function* () {
      const { turn, say } = yield* boot;
      yield* turn({ callId, action: "start" });
      yield* turn({ callId, action: "end" });
      assert.include((yield* say("what's blocked?")).speech, "lost track of this call");
    }).pipe(Effect.scoped, Effect.provide(board)),
  );
});

describe("an order said again after it was read back", () => {
  const unclear = "Look into the slow start";
  const readBack = `Do you want me to act on "${order}"?`;

  it.effect.each([order, `Director, ${order}`])(
    "is asked again after a dropout and runs only on a yes: %s",
    (again) =>
      Effect.gen(function* () {
        for (const extra of [{}, { againAfterMs: 20_000 }]) {
          const { say, play, hear, launched } = yield* bootWithWork;
          yield* play((yield* say(order, extra)).speech);
          // However often it is said, it is no yes.
          for (const after of [400, 6_000]) {
            const { speech } = yield* hear(again, after);
            assert.equal(speech, readBack);
            yield* play(speech);
          }
          assert.deepEqual(launched, []);
          assert.equal((yield* hear("Yes", 400)).speech, "Starting that now.");
          assert.deepEqual(launched, ["Slow start"]);
        }
      }).pipe(Effect.scoped, Effect.provide(board)),
  );

  it.effect("is asked again after a dropout, also when it was unclear to begin with", () =>
    Effect.gen(function* () {
      const { say, play, hear, launched } = yield* bootWithWork;
      yield* play((yield* say(unclear)).speech);
      const { speech } = yield* hear(`Director, ${unclear}`, 400);
      assert.equal(speech, `Do you want me to act on "${unclear}"?`);
      assert.deepEqual(launched, []);
    }).pipe(Effect.scoped, Effect.provide(board)),
  );

  it.effect("runs at once with the name in front on a call without a dropout", () =>
    Effect.gen(function* () {
      const { turn, say, play, hear, launched } = yield* bootWithWork;
      yield* turn({ callId, action: "start" });
      yield* play((yield* say(unclear)).speech);
      assert.equal((yield* hear(`Director, ${unclear}`, 400)).speech, "Starting that now.");
      assert.deepEqual(launched, ["Slow start"]);
    }).pipe(Effect.scoped, Effect.provide(board)),
  );

  it.effect.each(["Do you want me to act on", "want me to act on"])(
    "is not given by the question coming back with the name in front: %s",
    (question) =>
      Effect.gen(function* () {
        const { turn, say, play, hear, launched } = yield* bootWithWork;
        yield* turn({ callId, action: "start" });
        yield* play((yield* say(unclear)).speech);
        for (const after of [-3_000, 3_000])
          assert.equal((yield* hear(`Director, ${question} ${unclear}?`, after)).speech, "");
        assert.deepEqual(launched, []);
        yield* hear("Yes", 1_000);
        assert.deepEqual(launched, ["Slow start"]);
      }).pipe(Effect.scoped, Effect.provide(board)),
  );

  it.effect("is asked again without the name on a call without a dropout", () =>
    Effect.gen(function* () {
      const { turn, say, play, hear, launched } = yield* bootWithWork;
      yield* turn({ callId, action: "start" });
      const asked = `Do you want me to act on "${unclear}"?`;
      assert.equal((yield* say(unclear)).speech, asked);
      yield* play(asked);
      assert.equal((yield* hear(unclear, 400)).speech, asked);
      assert.deepEqual(launched, []);
      yield* play(asked);
      yield* hear("Yes", 400);
      assert.deepEqual(launched, ["Slow start"]);
    }).pipe(Effect.scoped, Effect.provide(board)),
  );

  it.effect("gets an answer from a device that cannot tell when it was said", () =>
    Effect.gen(function* () {
      const { say, play, launched } = yield* bootWithWork;
      yield* play((yield* say(order)).speech);
      // It may be the sound of the question, sent late.
      yield* TestClock.adjust("2 seconds");
      assert.equal((yield* say(order)).speech, "");
      yield* TestClock.adjust("10 seconds");
      assert.equal((yield* say(order)).speech, readBack);
      assert.deepEqual(launched, []);
    }).pipe(Effect.scoped, Effect.provide(board)),
  );

  it.effect("is not heard in the Director's own voice, and the question still waits", () =>
    Effect.gen(function* () {
      for (const [echo, after] of [
        [order, -5_000],
        [readBack, -6_000],
        // A slow device can bring the whole question back later than its sound should last.
        [readBack, 400],
        [`act on ${order}`, 3_000],
      ] as const) {
        const { say, play, hear, launched } = yield* bootWithWork;
        yield* play((yield* say(order)).speech);
        assert.equal((yield* hear(echo, after)).speech, "", `${echo} at ${after}`);
        assert.deepEqual(launched, []);
        assert.equal((yield* hear("Yes", 1_000)).speech, "Starting that now.");
      }
    }).pipe(Effect.scoped, Effect.provide(board)),
  );

  it.effect.each(["Pause the board", "Director, pause the board"])(
    "changes the board only after the confirmation: %s",
    (again) =>
      Effect.gen(function* () {
        const store = yield* DirectorStore.DirectorStore;
        const { say, play, hear } = yield* bootWithWork;
        yield* play((yield* say("Pause the board")).speech);
        const asked = yield* hear(again, 400);
        assert.isTrue(asked.pending);
        assert.include(asked.speech, "Director, confirm");
        assert.isFalse((yield* store.board).paused);
        yield* play(asked.speech);
        yield* hear("Director, confirm", 400);
        assert.isTrue((yield* store.board).paused);
      }).pipe(Effect.scoped, Effect.provide(board)),
  );

  it.effect.each([MAYBE_DONE, CUT_OFF_COMMAND, "Say that again if you want it done."])(
    "is taken from the person when nothing was offered: %s",
    (told) =>
      Effect.gen(function* () {
        for (const name of ["", "Director, "]) {
          const { turn, play, hear, launched } = yield* bootWithWork;
          yield* turn({ callId, action: "start" });
          yield* play(told);
          assert.equal((yield* hear(`${name}${order}`, 400)).speech, "Starting that now.");
          assert.deepEqual(launched, ["Slow start"]);
        }
      }).pipe(Effect.scoped, Effect.provide(board)),
  );
});
