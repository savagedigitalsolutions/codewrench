import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { VoiceDirectorStreamEvent, VoiceDirectorReply } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { ServerConfig, layerTest as configLayer } from "../config.ts";
import * as DirectorHealthPush from "../director/DirectorHealthPush.ts";
import * as DirectorStore from "../director/DirectorStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as DevicePush from "../push/DevicePush.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as VoiceConversation from "./VoiceConversation.ts";
import * as VoiceCallQuality from "./voiceCallQuality.ts";
import * as VoiceBusinessFacts from "./voiceBusinessFacts.ts";
import * as VoiceDirectorApps from "./VoiceDirectorApps.ts";
import { CONFIRM_PROMPT, CONFIRM_TTL_MS } from "./voiceDirectorChanges.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";
import * as VoiceDirectorReminders from "./VoiceDirectorReminders.ts";
import * as VoiceDirectorStream from "./VoiceDirectorStream.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";

const json = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

/** Wednesday, March 4, 2026, 10:00 in Paris. */
const START = Date.UTC(2026, 2, 4, 9);
const PARIS = "Europe/Paris";
const CALL = "wired-call-1";
const ENTRY = `I'll add "Dentist" to Planner for tomorrow at 3 PM. ${CONFIRM_PROMPT}`;

const ASK = { appId: "records", tool: "find_record", args: { query: "Ada" } };

/** What the app that looks people up has, for a question that only names somebody. */
const namedAnswer = (text: string): VoiceDirectorApps.AppAnswer | null =>
  text.includes("Ada Park")
    ? {
        kind: "result",
        appName: "Records",
        notes: "Ada Park owes 512.",
        speech: "Records says: Ada Park, 512 due.",
        ask: ASK,
        noMatch: false,
      }
    : null;

/** Three made-up apps, answering the way the real service does for what it was asked. */
const appAnswer = (text: string, expiresAt: number): VoiceDirectorApps.AppAnswer | null =>
  /my planner|(?:put|add) .+ my calendar/i.test(text)
    ? { kind: "read_back", token: "app-token", speech: ENTRY, expiresAt }
    : /ledger/i.test(text)
      ? {
          kind: "proposal",
          appName: "Ledger",
          speech: "That changes something in Ledger, so I put it on your screen.",
          detail: "Close the account. Open Ledger to do it.",
          tool: "close_account",
          args: {},
        }
      : /archive/i.test(text)
        ? { kind: "nothing", appName: "Archive", speech: "Archive has nothing on that." }
        : /slow/i.test(text)
          ? { kind: "failed", reason: "slow", speech: "Records is taking too long." }
          : /broken/i.test(text)
            ? { kind: "failed", reason: "unreachable", speech: "I can't reach Records." }
            : /unworded/i.test(text)
              ? {
                  kind: "result",
                  appName: "Records",
                  notes: "A record nobody can word.",
                  speech: null,
                  start: "Ada Park, editing.",
                  ask: ASK,
                  noMatch: false,
                }
              : /long/i.test(text)
                ? {
                    kind: "result",
                    appName: "Records",
                    notes: "Ada Park owes 512.",
                    speech: null,
                    ask: ASK,
                    noMatch: false,
                  }
                : /records/i.test(text)
                  ? {
                      kind: "result",
                      appName: "Records",
                      notes: "Ada Park, due Friday.",
                      speech: "Records says: Ada Park, due Friday.",
                      ask: ASK,
                      noMatch: false,
                    }
                  : null;

interface Wired {
  readonly turn: (
    text: string,
    live?: VoiceDirectorTools.LiveReply,
    callId?: string,
  ) => Effect.Effect<VoiceDirectorReply>;
  /** The same through the whole spoken path, as it is heard. */
  readonly hear: (text: string) => Effect.Effect<string>;
  readonly start: (callId?: string) => Effect.Effect<VoiceDirectorReply>;
  readonly end: Effect.Effect<unknown>;
  readonly store: DirectorStore.DirectorStore["Service"];
  readonly sql: SqlClient.SqlClient;
  readonly reminders: VoiceDirectorReminders.VoiceDirectorReminders["Service"];
  readonly kept: Effect.Effect<ReadonlyArray<string>>;
  readonly ran: string[];
  readonly asked: Array<{ text: string; stage: string; timeZone: string | undefined }>;
  readonly pushed: DevicePush.SummaryAlert[];
  readonly given: ReadonlyArray<VoiceDirectorLlm.VoiceDirectorLlmInput>;
  readonly phone: { answer: DevicePush.SummaryDelivery };
  readonly app: {
    run: Effect.Effect<VoiceDirectorApps.AppAnswer>;
    /** Before any app answers. */
    wait: Effect.Effect<void>;
    /** What the same look-up gives for another question, when not the usual. */
    again?: VoiceDirectorApps.AppAnswer;
  };
  /** The look-ups that were made once more, for another question. */
  readonly again: VoiceDirectorApps.AppAsk[];
  /** What a finished call left in its private file, once that is written. */
  readonly saved: Effect.Effect<VoiceCallQuality.CallRecord>;
  readonly logged: string[];
}

const wired = <A, E>(
  use: (call: Wired) => Effect.Effect<A, E>,
  { memory = false, business = false } = {},
) =>
  Effect.suspend(() => {
    const ran: Wired["ran"] = [];
    const asked: Wired["asked"] = [];
    const pushed: Wired["pushed"] = [];
    const given: VoiceDirectorLlm.VoiceDirectorLlmInput[] = [];
    const phone: Wired["phone"] = { answer: "sent" };
    const app: Wired["app"] = {
      run: Effect.succeed({ kind: "done", speech: "Planner has it." }),
      wait: Effect.void,
    };
    const again: Wired["again"] = [];
    const logged: Wired["logged"] = [];
    const logger = Logger.make((entry) => {
      const { message, cause } = entry;
      const annotations = entry.fiber.getRef(References.CurrentLogAnnotations);
      logged.push(NodeUtil.inspect({ message, cause, annotations }, { depth: 12 }));
    });
    const apps = Layer.succeed(VoiceDirectorApps.VoiceDirectorApps, {
      warm: Effect.void,
      answer: ({ text, stage, now, timeZone }: VoiceDirectorApps.AppRequest) =>
        Effect.sync(() => {
          asked.push({ text, stage: stage ?? "", timeZone });
          return stage === "first"
            ? appAnswer(text, now + CONFIRM_TTL_MS)
            : stage === "named"
              ? namedAnswer(text)
              : null;
        }).pipe(Effect.tap(() => app.wait)),
      wants: ({ text, stage }: VoiceDirectorApps.AppRequest) =>
        Effect.succeed(
          (stage === "first" && appAnswer(text, 0) !== null) ||
            // Ada Stone is somebody the app is asked about and then says nothing on.
            (stage === "named" && (namedAnswer(text) !== null || text.includes("Ada Stone"))),
        ),
      again: (ask: VoiceDirectorApps.AppAsk) =>
        Effect.sync(() => {
          again.push(ask);
          return app.again ?? appAnswer("long", 0);
        }),
      runConfirmed: ({ token }: { token: string }) =>
        Effect.suspend(() => {
          ran.push(token);
          return app.run;
        }),
      end: () => Effect.void,
    } as unknown as VoiceDirectorApps.VoiceDirectorApps["Service"]);
    const push = Layer.succeed(DevicePush.DevicePush, {
      status: Effect.succeed({ ios: true, android: false }),
      canSendSummary: Effect.sync(() => phone.answer === "sent"),
      sendSummary: (alert: DevicePush.SummaryAlert) =>
        Effect.sync(() => {
          pushed.push(alert);
          return phone.answer;
        }),
    } as unknown as DevicePush.DevicePush["Service"]);
    const answer = { kind: "answer" as const, speech: "Here to help." };
    const llm = Layer.succeed(VoiceDirectorLlm.VoiceDirectorLlm, {
      respond: (input) => Effect.sync(() => given.push(input)).pipe(Effect.as(answer)),
      converse: (input, say) =>
        Effect.sync(() => given.push(input)).pipe(
          Effect.andThen(say(answer.speech)),
          Effect.as(answer),
        ),
      recollect: (input, say) =>
        input.notes?.includes("Ada Park owes")
          ? say("Ada Park owes 512.").pipe(Effect.as({ speech: "Ada Park owes 512." }))
          : Effect.succeed(null),
    });
    return Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const agents = yield* AgentWorkspace.AgentWorkspace;
      yield* agents
        .save({
          agent: { id: "desk", name: "Studio Desk", status: "active" } as never,
          expectedRevision: 0,
        })
        .pipe(Effect.ignore);
      const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
      const stream = yield* VoiceDirectorStream.VoiceDirectorStream;
      const sql = yield* SqlClient.SqlClient;
      const quality = yield* VoiceCallQuality.VoiceCallQuality;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = path.join((yield* ServerConfig).stateDir, "voice-call-quality");
      const start = (callId = CALL) =>
        tools.turn({ callId, action: "start", timeZone: PARIS }).pipe(Effect.orDie);
      yield* start();
      const said = (text: string, callId = CALL) => ({
        callId,
        action: "utterance" as const,
        text,
        timeZone: PARIS,
      });
      return yield* use({
        turn: (text, live, callId) => tools.turn(said(text, callId), live).pipe(Effect.orDie),
        hear: (text) =>
          Stream.runCollect(stream.turn({ turn: said(text), speech: { format: "pcm" } })).pipe(
            Effect.map((events) =>
              [...events]
                .flatMap((event: VoiceDirectorStreamEvent) =>
                  event.type === "sentence" ? [event.text] : [],
                )
                .join(" "),
            ),
            Effect.orDie,
          ),
        start,
        end: tools.turn({ callId: CALL, action: "end" }).pipe(Effect.orDie),
        store: yield* DirectorStore.DirectorStore,
        sql,
        reminders: yield* VoiceDirectorReminders.VoiceDirectorReminders,
        kept: sql<{ text: string }>`SELECT text FROM director_reminders ORDER BY due_at`.pipe(
          Effect.map((rows) => rows.map((row) => row.text)),
          Effect.orDie,
        ),
        ran,
        asked,
        pushed,
        given,
        phone,
        app,
        again,
        saved: Effect.gen(function* () {
          // Saving goes on in the background, and takes the lock that this waits for.
          for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow;
          yield* quality.erase(() => false);
          const names = yield* fs.readDirectory(folder);
          const lines = yield* fs.readFileString(
            path.join(
              folder,
              names.find((name) => name.endsWith(".jsonl"))!,
            ),
          );
          return decode(lines.trim()) as VoiceCallQuality.CallRecord;
        }).pipe(Effect.orDie),
        logged,
      });
    }).pipe(
      Effect.provide(
        VoiceDirectorStream.layer.pipe(
          Layer.provideMerge(VoiceDirectorTools.layer),
          Layer.provideMerge(
            Layer.succeed(VoiceBusinessFacts.VoiceBusinessFacts, { read: Effect.succeed(null) }),
          ),
          Layer.provideMerge(apps),
          Layer.provideMerge(VoiceDirectorReminders.layer.pipe(Layer.provide(push))),
          Layer.provideMerge(llm),
          Layer.provideMerge(
            Layer.succeed(VoiceConversation.VoiceConversation, {
              streamSpeech: () => Stream.make({ pcm: new Uint8Array([1, 0]), sampleRate: 44_100 }),
            } as unknown as VoiceConversation.VoiceConversation["Service"]),
          ),
          Layer.provideMerge(
            VoiceCallQuality.layer.pipe(
              Layer.provide(
                Layer.mock(DirectorHealthPush.DirectorHealthPush)({ raise: () => Effect.void }),
              ),
              Layer.provideMerge(configLayer(process.cwd(), { prefix: "voice-app-calls-" })),
            ),
          ),
          Layer.provideMerge(DirectorStore.layer),
          Layer.provideMerge(AgentWorkspace.layer),
          Layer.provideMerge(
            ServerSettingsService.layerTest({
              director2: {
                enabled: true,
                voiceDirectorCall: true,
                voiceDirectorConversation: true,
                voiceDirectorNaturalVoice: true,
                voiceDirectorMemory: memory,
                voiceDirectorBusinessFacts: business,
              },
            }),
          ),
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(SqlitePersistenceMemory),
          Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
          Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, "All")),
        ),
      ),
    );
  });

const check = (
  reply: VoiceDirectorReply,
  words: RegExp,
  tool: string,
  { pending = false } = {},
) => {
  assert.match(reply.speech, words);
  assert.strictEqual(reply.tool, tool);
  assert.strictEqual(reply.pending, pending);
};

/** A reply that is spoken while it is made, to somebody who may leave. */
const liveReply = (patch: Partial<VoiceDirectorTools.LiveReply> = {}) => ({
  say: () => Effect.void,
  said: () => "",
  gone: Effect.never,
  isGone: () => false,
  expectReply: Effect.void,
  acknowledged: () => false,
  ...patch,
});

describe("reminders and connected apps on a call", () => {
  it.effect("work from the question to the alert", () =>
    wired((call) =>
      Effect.gen(function* () {
        check(
          yield* call.turn("Director, remind me to call the florist"),
          /When should I remind you/,
          "reminder_answer",
        );
        check(yield* call.turn("At 3"), /3 PM/, "reminder");
        check(
          yield* call.turn("Director, what reminders do I have?"),
          /3 PM.*florist/,
          "reminder_answer",
        );
        check(
          yield* call.turn("Director, look up Ada in the records"),
          /Records says: Ada Park/,
          "app_answer",
        );
        const card = yield* call.turn("Director, close it in the ledger");
        assert.match(card.speech, /on your screen/);
        assert.include(card.screen?.detail, "Open Ledger");
        assert.isFalse(card.pending);
        // Anyone can say yes. Only the directed words send it.
        yield* call.turn("Director, add the dentist to my planner for tomorrow at 3");
        yield* call.turn("yes");
        assert.isEmpty(call.ran);
        check(
          yield* call.turn("Director, add the dentist to my planner for tomorrow at 3"),
          /Dentist/,
          "app_entry",
          { pending: true },
        );
        check(yield* call.turn("Director, confirm"), /Planner has it/, "app_entry");
        assert.deepStrictEqual(call.ran, ["app-token"]);
        yield* call.turn("Director, confirm");
        assert.deepStrictEqual(call.ran, ["app-token"]);
        assert.isEmpty((yield* call.store.board).items);
        assert.isTrue(call.asked.every(({ timeZone }) => timeZone === PARIS));

        yield* TestClock.adjust("6 hours");
        yield* call.reminders.check;
        yield* call.reminders.check;
        assert.lengthOf(call.pushed, 1);
        assert.match(call.pushed[0]!.body, /call the florist/);
      }),
    ),
  );

  it.effect("keep every reminder when somebody else in the room says to cancel them", () =>
    wired((call) =>
      Effect.gen(function* () {
        yield* call.turn("Director, remind me at 3 to call the florist");
        yield* call.turn("Director, remind me at 5 to water the plants");
        const both = ["call the florist", "water the plants"];

        for (const words of ["cancel all my reminders", "yeah, cancel all my reminders"]) {
          const room = yield* call.turn(words);
          assert.isFalse(room.pending, words);
          assert.notMatch(room.speech, /cancelled/i);
          yield* call.turn("Director, confirm");
          assert.deepStrictEqual(yield* call.kept, both);
        }

        // A bare yes is not the directed confirmation.
        yield* call.turn("Director, cancel all my reminders");
        yield* call.turn("yes");
        assert.deepStrictEqual(yield* call.kept, both);
        check(
          yield* call.turn("Director, cancel all my reminders"),
          /2 reminders.*florist.*plants.*Director, confirm/,
          "cancel_reminders",
          { pending: true },
        );
        check(yield* call.turn("Director, confirm"), /cancelled 2 reminders/, "reminder");
        assert.isEmpty(yield* call.kept);
      }),
    ),
  );

  it.effect("ignore a confirmation that comes too late", () =>
    wired((call) =>
      Effect.gen(function* () {
        yield* call.turn("Director, remind me at 3 to call the florist");
        yield* call.turn("Director, remind me at 5 to water the plants");
        yield* call.turn("Director, cancel all my reminders");
        yield* TestClock.adjust(CONFIRM_TTL_MS + 1_000);
        yield* call.turn("Director, confirm");
        assert.lengthOf(yield* call.kept, 2);

        yield* call.turn("Director, add the dentist to my planner for tomorrow at 3");
        yield* TestClock.adjust(CONFIRM_TTL_MS + 1_000);
        yield* call.turn("Director, confirm");
        assert.isEmpty(call.ran);
      }),
    ),
  );

  it.effect("drop what waits once something else is said", () =>
    wired((call) =>
      Effect.gen(function* () {
        const ask = "Director, add the dentist to my planner for tomorrow at 3";
        for (const other of [
          "Director, what is on the board?",
          "Director, tell me something nice",
          "Director, look up Ada in the records",
          "Director, what reminders do I have?",
          "no",
        ]) {
          assert.isTrue((yield* call.turn(ask)).pending);
          const reply = yield* call.turn(other);
          assert.isFalse(reply.pending, other);
          const late = yield* call.turn("Director, confirm");
          assert.isFalse(late.pending, other);
          assert.isEmpty(call.ran, other);
        }
        // Another request to the board takes its place, and only that one is confirmed.
        yield* call.turn(ask);
        const board = yield* call.turn("Director, pause everything");
        assert.isTrue(board.pending);
        yield* call.turn("Director, confirm");
        assert.isEmpty(call.ran);
        assert.isTrue((yield* call.store.board).paused);
      }),
    ),
  );

  it.effect("leave the board its own requests", () =>
    wired((call) =>
      Effect.gen(function* () {
        yield* call.turn("Director, remind me at 3 to call the florist");
        for (const words of [
          "Director, add an outcome to fix the calendar sync",
          "Director, add a reminder to the board to call John",
          "Director, cancel the invoice reminder",
          "Director, pause everything",
        ]) {
          const reply = yield* call.turn(words);
          assert.notInclude(
            ["app_answer", "app_entry", "cancel_reminders", "reminder"],
            reply.tool,
          );
          yield* call.turn("no");
        }
        assert.isEmpty(call.asked);
        assert.deepStrictEqual(yield* call.kept, ["call the florist"]);
      }),
    ),
  );

  it.effect("let the Director's own model answer when an app has nothing", () =>
    wired((call) =>
      Effect.gen(function* () {
        const reply = yield* call.turn("Director, what does the archive say about Ada?");
        assert.strictEqual(reply.speech, "Here to help.");
        assert.lengthOf(call.given, 1);
        assert.strictEqual(call.given[0]!.timeZone, PARIS);
        assert.deepStrictEqual(
          call.asked.map(({ stage }) => stage),
          ["first", "last"],
        );
      }),
    ),
  );

  it.effect("look somebody up when a question only has their name", () =>
    wired((call) =>
      Effect.gen(function* () {
        // The first look at private records takes the Director's name, as for any other look-up.
        // Without it, one is only offered.
        const room = yield* call.turn("Who is Ada Park?", liveReply());
        assert.isNotEmpty(room.speech);
        assert.notMatch(room.speech, /512/);
        assert.isEmpty(call.asked);
        for (const words of ["who is Ada Park?", "has Ada Park signed her contract?"]) {
          const reply = yield* call.turn(`Director, ${words}`);
          assert.match(reply.speech, /Ada Park owes 512/, words);
          assert.strictEqual(reply.tool, "app_answer", words);
        }
        assert.isEmpty(call.given);
        // Nobody by that name: the model answers, and the app is not asked twice for one.
        const other = yield* call.turn("Director, who is Ben Stone?");
        assert.strictEqual(other.speech, "Here to help.");
      }),
    ),
  );

  it.effect("take a reminder for one, whatever it is about", () =>
    wired((call) =>
      Effect.gen(function* () {
        check(
          yield* call.turn("Director, remind me to call the venue tomorrow at 3 PM"),
          /3 PM/,
          "reminder",
        );
        assert.deepStrictEqual(yield* call.kept, ["call the venue"]);
      }),
    ),
  );

  it.effect("tell a question about the calendar from an entry and from a reminder", () =>
    wired(
      (call) =>
        Effect.gen(function* () {
          const add = yield* call.turn("Director, put lunch with Ada Park on my calendar tomorrow");
          assert.strictEqual(add.speech, ENTRY);
          assert.isTrue(add.pending);
          yield* call.turn("Director, never mind");
          for (const words of ["what's on my calendar", "remind me what's on my calendar"])
            assert.strictEqual(
              (yield* call.turn(`Director, ${words} tomorrow?`)).tool,
              "business_facts",
              words,
            );
          // A reminder that still needs its time does not turn the next question into one.
          yield* call.turn("Director, remind me to call the venue about the meeting tomorrow");
          assert.strictEqual(
            (yield* call.turn("Director, what's on my calendar tomorrow?")).tool,
            "business_facts",
          );
          assert.isEmpty(yield* call.kept);
          assert.isEmpty(call.ran);
          assert.isEmpty(call.given);
        }),
      { business: true },
    ),
  );

  it.effect("ask the app about a client before saying the figures don't cover one", () =>
    wired(
      (call) =>
        Effect.gen(function* () {
          for (const words of [
            "has Ada Park paid?",
            "how much does Ada Park owe?",
            "when is Ada Park's wedding?",
            // It opens like an order to somebody.
            "have Ada Park and Ben Stone paid?",
            "have Ada Park and Ben Stone got their photos yet?",
          ])
            check(yield* call.turn(`Director, ${words}`), /in Records.*Ada Park/, "app_answer");
          assert.isEmpty(call.given);
          const asked = call.asked.length;
          for (const words of [
            // A figure of the month and a person's private details stay where they were.
            "how much revenue this month?",
            "what's Ada Park's phone number?",
          ])
            assert.strictEqual(
              (yield* call.turn(`Director, ${words}`)).tool,
              "business_facts",
              words,
            );
          assert.strictEqual(call.asked.length, asked);
          // An app with nothing to say leaves the answer there was before.
          check(
            yield* call.turn("Director, has Ada Stone paid?"),
            /can't answer that on a call/,
            "business_facts",
          );
          assert.isAbove(call.asked.length, asked);
        }),
      { business: true },
    ),
  );

  it.effect("read an entry back after One second was said, and let a correction drop it", () =>
    wired((call) =>
      Effect.gen(function* () {
        const add = "Director, put lunch with Ada Park on my calendar tomorrow";
        const late = yield* call.turn(add, liveReply({ acknowledged: () => true }));
        assert.strictEqual(late.speech, ENTRY);
        assert.isTrue(late.pending);
        const dropped = yield* call.turn("No, I meant the other one", liveReply());
        assert.isNotTrue(dropped.pending);
        yield* call.turn("Director, confirm", liveReply());
        assert.isEmpty(call.ran);
      }),
    ),
  );

  it.effect("work a sum out, and keep what waits for a yes", () =>
    wired((call) =>
      Effect.gen(function* () {
        check(
          yield* call.turn("Director, what's 18 percent of 4200?"),
          /That's 756\./,
          "arithmetic",
        );
        yield* call.turn("Director, add the dentist to my planner for tomorrow at 3");
        check(yield* call.turn("Director, what is 12 times 12?"), /144/, "arithmetic", {
          pending: true,
        });
        assert.isEmpty(call.given);
      }),
    ),
  );

  it.effect("never take a correction for a yes or a plain no", () =>
    wired((call) =>
      Effect.gen(function* () {
        yield* call.turn("Director, add the dentist to my planner for tomorrow at 3");
        const reply = yield* call.turn("No, I meant the other project", liveReply());
        assert.isFalse(reply.pending);
        assert.match(reply.speech, /Here to help/);
        yield* call.turn("Director, confirm");
        assert.isEmpty(call.ran);
      }),
    ),
  );

  it.effect("say plainly when an app fails, and count it as a failure", () =>
    wired((call) =>
      Effect.gen(function* () {
        const slow = yield* call.turn("Director, look up Ada in the slow records");
        assert.strictEqual(VoiceDirectorTools.failedAs(slow.speech), "timedOut");
        const broken = yield* call.turn("Director, look up Ada in the broken records");
        assert.strictEqual(VoiceDirectorTools.failedAs(broken.speech), "refused");
        const answered = yield* call.turn("Director, look up Ada in the records");
        assert.isNull(VoiceDirectorTools.failedAs(answered.speech));
        assert.strictEqual(
          VoiceDirectorTools.failedAs(
            `They are all still set. ${VoiceDirectorReminders.REMINDERS_OUT}`,
          ),
          "refused",
        );
        assert.strictEqual(
          VoiceDirectorTools.failedAs(VoiceDirectorApps.SAME_ENTRY_AGAIN),
          "refused",
        );
      }),
    ),
  );

  it.effect("name the app before a long result is put into words", () =>
    wired((call) =>
      Effect.gen(function* () {
        assert.strictEqual(
          yield* call.hear("Director, give me the long story on Ada"),
          "Here's what I found in Records. Ada Park owes 512.",
        );
      }),
    ),
  );

  it.effect("read out the start of a long result when the model gives no words for it", () =>
    wired((call) =>
      Effect.gen(function* () {
        assert.strictEqual(
          yield* call.hear("Director, look up the unworded story on Ada"),
          "Here's what I found in Records. Ada Park, editing. There's more in Records.",
        );
      }),
    ),
  );

  it.effect("keep what an app said out of the log, the notes and the next question", () =>
    wired(
      (call) =>
        Effect.gen(function* () {
          // With the memory on, the app still comes before the call's own notes.
          assert.match(yield* call.hear("Director, look up Ada in the records"), /due Friday/);
          assert.match(yield* call.hear("Director, give me the long story on Ada"), /512/);
          assert.match(yield* call.hear("Director, tell me something nice"), /Here to help/);
          assert.match(
            yield* call.hear("Director, look up Ada in the slow records"),
            /taking too long/,
          );
          // One that found nothing still named somebody.
          yield* call.hear("Director, look up Ada in the archive");
          yield* call.hear("Director, add the dentist to my planner for tomorrow at 3");
          assert.match(yield* call.hear("Director, tell me something nice"), /Here to help/);
          yield* call.end;
          const record = yield* call.saved;
          // The question that got no answer is counted, without the name in it.
          assert.isAbove(record.missed, 0);
          assert.isEmpty(record.missedQuestions);
          yield* Effect.logDebug("The log is being read.");
          const log = call.logged.join("\n");
          assert.include(log, "The log is being read.");
          assert.notMatch(`${json(record)}\n${log}`, /\bAda\b|due Friday|512|dentist/i);
          assert.notMatch(
            call.given.map((input) => json(input)).join("\n"),
            /due Friday|512|Ada Park|Dentist/,
          );
          const kept: Array<string> = [];
          const tables = yield* call.sql<{ name: string }>`
            SELECT name FROM sqlite_master WHERE type = 'table'`;
          for (const { name } of tables)
            kept.push(json(yield* call.sql`SELECT * FROM ${call.sql(name)}`));
          assert.include(kept.join("\n"), "I answered that from a connected app");
          // Neither what was asked for nor what came back.
          assert.notMatch(kept.join("\n"), /\bAda\b|due Friday|512|dentist/i);
        }),
      { memory: true },
    ),
  );

  it.effect("finish an entry whose person moved on, and tell them what became of it", () =>
    wired((call) =>
      Effect.gen(function* () {
        const saved = yield* Deferred.make<void>();
        call.app.run = Deferred.await(saved).pipe(
          Effect.as({ kind: "done" as const, speech: "Planner has it." }),
        );
        yield* call.turn("Director, add the dentist to my planner for tomorrow at 3");
        const left = yield* call.turn(
          "Director, confirm",
          liveReply({ gone: Effect.void, isGone: () => true }),
        );
        assert.strictEqual(left.speech, "");
        assert.isFalse(left.pending);
        yield* Deferred.succeed(saved, undefined);
        yield* Effect.yieldNow;
        assert.match(
          (yield* call.turn("Director, tell me something nice")).speech,
          /Planner has it/,
        );
      }),
    ),
  );

  it.effect("tell on the next call about a reminder that never reached the phone, once", () =>
    wired((call) =>
      Effect.gen(function* () {
        yield* call.turn("Director, remind me at 3 to call the florist");
        yield* call.end;
        call.phone.answer = "failed";
        yield* TestClock.adjust("4 hours");
        for (let tries = 0; tries < 20; tries++) {
          yield* TestClock.adjust("10 minutes");
          yield* call.reminders.check;
        }
        const next = yield* call.start("wired-call-2");
        assert.match(next.speech, /couldn't get a reminder to your phone.*call the florist/);
        assert.strictEqual(next.tool, "call_results");
        // That call dropped before a word came back, so nobody may have heard it.
        assert.match((yield* call.start("wired-call-3")).speech, /call the florist/);
        yield* call.turn("Director, tell me something nice", undefined, "wired-call-3");
        assert.notMatch((yield* call.start("wired-call-4")).speech, /florist/);
      }),
    ),
  );

  it.effect("look nothing up for words nobody said the Director's name with", () =>
    wired((call) =>
      Effect.gen(function* () {
        for (const live of [undefined, liveReply()])
          for (const words of [
            "look up Ada in the records",
            "what do the records say about Ada?",
            "add the dentist to my planner for tomorrow at 3",
          ]) {
            const reply = yield* call.turn(words, live);
            // Some of it is not even taken for speech to the Director. The rest is asked about.
            if (live || reply.speech) assert.strictEqual(reply.tool, "clarify", words);
            assert.isFalse(reply.pending, words);
            assert.notMatch(reply.speech, /Ada Park|Planner/);
            assert.isEmpty(call.asked, words);
          }
        check(
          yield* call.turn("Director, look up Ada in the records"),
          /Records says/,
          "app_answer",
        );
        // An app has answered on this call, so the name is not needed each time any more.
        check(yield* call.turn("look up Ada in the records"), /Records says/, "app_answer");
        assert.lengthOf(call.asked, 2);
      }),
    ),
  );

  it.effect("set no reminder for words nobody said the Director's name with", () =>
    wired((call) =>
      Effect.gen(function* () {
        for (const live of [undefined, liveReply()]) {
          const room = yield* call.turn("remind me at 3 to call the florist", live);
          if (live) assert.strictEqual(room.tool, "clarify");
          assert.notMatch(room.speech, /I'll remind you|3 PM/);
          assert.isEmpty(yield* call.kept);
          yield* call.turn("no");
        }
        check(
          yield* call.turn("Director, remind me at 3 to call the florist"),
          /3 PM.*call the florist|call the florist.*3 PM/,
          "reminder",
        );
        // What answers the Director's own question needs no name.
        yield* call.turn("Director, remind me to water the plants");
        check(yield* call.turn("At 5"), /5 PM/, "reminder");
        assert.deepStrictEqual(yield* call.kept, ["call the florist", "water the plants"]);
      }),
    ),
  );

  it.effect("set an overheard reminder once the person says it was meant", () =>
    wired((call) =>
      Effect.gen(function* () {
        const asks = yield* call.turn("remind me at 3 to call the florist", liveReply());
        assert.match(asks.speech, /^Do you want me to .*\?$/);
        assert.isEmpty(yield* call.kept);
        const set = yield* call.turn("yes", liveReply());
        assert.strictEqual(set.tool, "reminder");
        assert.deepStrictEqual(yield* call.kept, ["call the florist"]);
      }),
    ),
  );

  it.effect("leave work about reminders to the board, and still take the real ones", () =>
    wired((call) =>
      Effect.gen(function* () {
        for (const words of [
          "Director, add a reminder feature to the portal",
          "Director, add a reminder to the calendar page",
          "Director, set a reminder email for clients",
          "Director, make a reminder system",
          "Director, create a reminder for the team to ship the build",
        ]) {
          assert.notStrictEqual((yield* call.turn(words)).tool, "reminder", words);
          assert.isEmpty(yield* call.kept, words);
          yield* call.turn("no");
        }
        check(yield* call.turn("Director, remind me to call Ada at 2"), /2 PM/, "reminder");
        check(
          yield* call.turn("Director, set a reminder for 3 to call the florist"),
          /3 PM/,
          "reminder",
        );
        assert.deepStrictEqual(yield* call.kept, ["call Ada", "call the florist"]);
      }),
    ),
  );

  it.effect("make the same look-up again for a question that goes on about it", () =>
    wired((call) =>
      Effect.gen(function* () {
        const ask = "Director, look up Ada in the records";
        yield* call.turn(ask);
        check(yield* call.turn("what's on the board?", liveReply()), /Director/, "board_status");
        assert.isEmpty(call.again);

        yield* call.turn(ask);
        check(
          yield* call.turn("is she paid?", liveReply()),
          /^Here's what I found in Records\. Ada Park owes 512\.$/,
          "app_answer",
        );
        const [once] = call.again;
        assert.lengthOf(call.again, 1);
        assert.deepInclude(once, ASK);
        assert.notMatch(json(once), /Ada Park|512|Friday/);

        for (const clock of ["what day is it?", "Director, what time is it right now?"]) {
          yield* call.turn(ask);
          yield* call.turn(clock, liveReply());
          assert.lengthOf(call.again, 1, clock);
        }
        yield* call.turn(ask);
        yield* call.turn("what day is it on?", liveReply());
        assert.lengthOf(call.again, 2);

        yield* TestClock.adjust("1 minute");
        yield* call.turn("is she paid?", liveReply());
        assert.lengthOf(call.again, 2);
      }),
    ),
  );

  it.effect("name the app once when its own words are read out for another question", () =>
    wired((call) =>
      Effect.gen(function* () {
        yield* call.turn("Director, look up Ada in the records");
        call.app.again = {
          kind: "result",
          appName: "Records",
          speech: "Records says: Ada Park has paid.",
          notes: "Ada Park has paid.",
          ask: ASK,
          noMatch: false,
        };
        const answered = yield* call.turn("is she paid?", liveReply());
        assert.strictEqual(answered.speech, "Here's what I found in Records. Ada Park has paid.");
      }),
    ),
  );

  it.effect("cancel one reminder only after the directed words", () =>
    wired((call) =>
      Effect.gen(function* () {
        yield* call.turn("Director, remind me at 3 to call the florist");
        yield* call.turn("Director, remind me at 5 to water the plants");
        const ask = "Director, cancel my reminder to call the florist";
        check(yield* call.turn(ask), /florist.*Director, confirm/, "cancel_reminders", {
          pending: true,
        });
        yield* call.turn("yes");
        assert.lengthOf(yield* call.kept, 2);
        yield* call.turn(ask);
        check(yield* call.turn("Director, confirm"), /cancelled/i, "reminder");
        assert.deepStrictEqual(yield* call.kept, ["water the plants"]);
      }),
    ),
  );

  it.effect("promise no alert when no phone can take one, and tell on the next call", () =>
    wired((call) =>
      Effect.gen(function* () {
        call.phone.answer = "unwanted";
        const set = yield* call.turn("Director, remind me at 3 to call the florist");
        assert.strictEqual(set.tool, "reminder");
        assert.notMatch(set.speech, /I'll remind you/i);
        assert.match(set.speech, /phone/);
        assert.match(set.speech, /your first call after that/);
        yield* call.end;
        yield* TestClock.adjust("6 hours");
        assert.match((yield* call.start("wired-call-2")).speech, /call the florist/);
      }),
    ),
  );

  it.effect("answer one call while an app keeps another waiting", () =>
    wired((call) =>
      Effect.gen(function* () {
        const other = "wired-call-2";
        yield* call.start(other);
        call.app.wait = Effect.never;
        const hangs = yield* Effect.forkChild(call.turn("Director, look up Ada in the records"));
        while (call.asked.length === 0) yield* Effect.yieldNow;
        check(
          yield* call.turn("Director, remind me at 3 to call the florist", undefined, other),
          /3 PM/,
          "reminder",
        );
        const board = yield* call.turn("Director, pause everything", undefined, other);
        assert.isTrue(board.pending);
        yield* call.turn("Director, confirm", undefined, other);
        assert.isTrue((yield* call.store.board).paused);
        assert.isUndefined(hangs.pollUnsafe());
        yield* Fiber.interrupt(hangs);
      }),
    ),
  );
});
