import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import type { VoiceDirectorStreamEvent, VoiceDirectorStreamInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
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
import { parseBusinessAsk } from "./voiceBusinessAsk.ts";
import * as VoiceBusinessFacts from "./voiceBusinessFacts.ts";

const json = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

// Tuesday, March 9, 2027, 10:00 in the morning Eastern. Every figure and name is made up.
const now = Date.parse("2027-03-09T15:00:00.000Z");
const timeZone = "America/New_York";
const checkedAt = "2027-03-09T14:50:00Z";
const facts: VoiceBusinessFacts.BusinessFacts = {
  version: 1,
  month: {
    checkedAt,
    month: "2027-03",
    bookings: { value: 9, target: 20, withheld: false },
    inquiries: { value: 4_711, target: 9_000, withheld: false },
    cash: { value: 12_345, target: 50_000, withheld: false },
    conversion: { value: 22.5, target: 25, withheld: false },
  },
  proposals: null,
  calendar: {
    checkedAt,
    through: "2027-03-24T04:00:00Z",
    events: [
      {
        start: "2027-03-09T19:00:00Z",
        end: "2027-03-09T20:00:00Z",
        allDay: false,
        title: "Zephyr planning call",
        location: null,
      },
    ],
  },
};
const PRIVATE = /12,?345|Zephyr|4,?711/;

/** A call with a model that writes down everything it is given. */
const withCall = <A, E>(
  use: (call: {
    readonly say: (
      text: string,
      extra?: Partial<VoiceDirectorStreamInput["turn"]>,
    ) => Effect.Effect<string>;
    readonly end: Effect.Effect<unknown>;
    readonly store: DirectorStore.DirectorStore["Service"];
    readonly sql: SqlClient.SqlClient;
    readonly given: ReadonlyArray<string>;
  }) => Effect.Effect<A, E>,
  { on = true, known = facts as VoiceBusinessFacts.BusinessFacts | null } = {},
) =>
  Effect.suspend(() => {
    const given: string[] = [];
    const note = (value: unknown) => Effect.sync(() => void given.push(json(value)));
    const answer = { kind: "answer" as const, speech: "Here to help." };
    return Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const stream = yield* VoiceDirectorStream.VoiceDirectorStream;
      const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
      const callId = "call-business";
      yield* tools.turn({ callId, action: "start", timeZone });
      return yield* use({
        given,
        store: yield* DirectorStore.DirectorStore,
        sql: yield* SqlClient.SqlClient,
        end: tools.turn({ callId, action: "end" }).pipe(Effect.orDie),
        say: (text, extra = {}) =>
          Stream.runCollect(
            stream.turn({
              turn: { callId, action: "utterance", text, timeZone, ...extra },
              speech: { format: "pcm" },
            }),
          ).pipe(
            Effect.map((events) =>
              [...events]
                .flatMap((event: VoiceDirectorStreamEvent) =>
                  event.type === "sentence" ? [event.text] : [],
                )
                .join(" "),
            ),
            Effect.orDie,
          ),
      });
    }).pipe(
      Effect.provide(
        VoiceDirectorStream.layer.pipe(
          Layer.provideMerge(VoiceDirectorTools.layer),
          Layer.provideMerge(
            Layer.succeed(VoiceBusinessFacts.VoiceBusinessFacts, { read: Effect.succeed(known) }),
          ),
          Layer.provideMerge(
            Layer.succeed(VoiceDirectorLlm.VoiceDirectorLlm, {
              respond: (input) => note(input).pipe(Effect.as(answer)),
              converse: (input, say) =>
                note(input).pipe(Effect.andThen(say(answer.speech)), Effect.as(answer)),
              word: (input) => note(input).pipe(Effect.as(false)),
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
                voiceDirectorMemory: true,
                voiceDirectorNaturalVoice: true,
                voiceDirectorBusinessFacts: on,
              },
            }),
          ),
          Layer.provideMerge(NodeCrypto.layer),
          Layer.provideMerge(SqlitePersistenceMemory),
        ),
      ),
    );
  });

describe("business questions on a call", () => {
  it.effect("are answered by the names in the file, and no model is given them", () =>
    withCall(
      (call) =>
        Effect.gen(function* () {
          const said = yield* call.say("Director, how many workshop seats are sold?");
          assert.include(said, "Workshop Seats: 4,711.");
          assert.include(yield* call.say("Say that again"), "Workshop Seats: 4,711.");
          yield* call.say("Director, tell me a joke about spring.");
          assert.isAbove(call.given.length, 0);
          assert.isFalse(call.given.some((text) => PRIVATE.test(text)));
        }),
      {
        known: {
          version: 2,
          figures: [
            {
              id: "seats",
              name: "Workshop Seats",
              unit: "count",
              value: 4_711,
              period: null,
              checkedAt,
              withheld: false,
            },
          ],
          proposals: null,
          calendar: null,
        },
      },
    ),
  );

  it.effect("are answered from the file with its age, and no model is asked", () =>
    withCall((call) =>
      Effect.gen(function* () {
        const cash = yield* call.say("Director, how much cash did we collect this month?");
        assert.include(cash, "$12,345");
        assert.include(cash, "as of 10 minutes ago");
        // After the first, the next needs no name, and a follow-up keeps its subject.
        assert.match(yield* call.say("What's on my calendar today?"), /Zephyr planning call/);
        assert.match(yield* call.say("And tomorrow?"), /nothing|clear|don't see/i);
        assert.isEmpty(call.given);
      }),
    ),
  );

  it.effect("go the usual way while the switch is off", () =>
    withCall(
      (call) =>
        Effect.gen(function* () {
          const answers = [
            yield* call.say("Director, how much cash did we collect this month?"),
            yield* call.say("Director, what's on my calendar today?"),
          ].join(" ");
          assert.notMatch(answers, PRIVATE);
          assert.include(answers, "I can't see your calendar yet.");
          assert.isNotEmpty(call.given);
        }),
      { on: false },
    ),
  );

  it.effect("leave no figure or title in what a model, the log or the call notes get", () =>
    withCall((call) =>
      Effect.gen(function* () {
        yield* call.say("Director, how many inquiries did we get this month?");
        yield* call.say("Director, what's on my calendar today?");
        // Cut off part of the way, then the device reports having read all of it.
        yield* call.say("Director, what's a good way to start the week?", {
          heard: "Today you have Zephyr",
        });
        const again = yield* call.say("Director, how much cash did we collect this month?");
        yield* call.say("Director, what's a good way to end the week?", { heard: again });
        assert.isAtLeast(call.given.length, 2);
        yield* call.end;
        const kept: string[] = [...call.given];
        const tables = yield* call.sql<{ name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table'`;
        for (const { name } of tables)
          kept.push(json(yield* call.sql`SELECT * FROM ${call.sql(name)}`));
        assert.include(kept.join("\n"), "how many inquiries did we get this month");
        assert.include(kept.join("\n"), "I answered that from the business figures");
        assert.notMatch(kept.join("\n"), PRIVATE);
      }),
    ),
  );

  it.effect("say it again from the file, not from memory", () =>
    withCall((call) =>
      Effect.gen(function* () {
        const first = yield* call.say("Director, how much cash did we collect this month?");
        assert.equal(yield* call.say("Director, say that again"), first);
      }),
    ),
  );

  it.effect("need the Director's name first, so nobody else in the room gets them", () =>
    withCall((call) =>
      Effect.gen(function* () {
        for (const question of [
          "How much cash did we collect this month?",
          "What's on my calendar today?",
        ])
          assert.equal(yield* call.say(question), "Did you want me to read that out?");
        assert.isEmpty(call.given);
        assert.include(yield* call.say("Director, how's business?"), "$12,345");
        assert.include(yield* call.say("How many bookings this month?"), "9 bookings");
      }),
    ),
  );

  it.effect("are read out after a yes to that", () =>
    withCall((call) =>
      Effect.gen(function* () {
        yield* call.say("How much cash did we collect this month?");
        const told = yield* call.say("Yes please");
        assert.equal(
          told,
          VoiceBusinessFacts.businessAnswer(
            parseBusinessAsk("How much cash did we collect this month?", now, null, timeZone)!,
            facts,
            now,
            timeZone,
          ),
        );
        assert.isEmpty(call.given);
      }),
    ),
  );

  it.effect.each([
    "give me the numbers for this month",
    "could you give me this month's numbers",
    "tell me about open proposals",
    "How much cash did we collect this month?",
    "What's on my calendar today?",
    "Any proposals expiring this week?",
    "what did we collect last year",
    "how much did the Smiths pay",
    "how much is the Miller proposal for",
    "what are we at for the month",
    "where do we stand against goal",
    "run me through the month",
    "What's the payroll this month?",
    "Put lunch on my calendar",
  ])("never reach a model as the first words of a call: %s", (question) =>
    Effect.gen(function* () {
      assert.isNotNull(parseBusinessAsk(question, now, null, timeZone));
      const expected = VoiceBusinessFacts.businessAnswer(
        parseBusinessAsk(question, now, null, timeZone)!,
        facts,
        now,
        timeZone,
      );
      yield* withCall((call) =>
        Effect.gen(function* () {
          assert.include(
            [
              expected,
              "Did you want me to read that out?",
              "Do you want me to do that now?",
              "What would you like me to do?",
            ],
            yield* call.say(question),
          );
          assert.isEmpty(call.given);
        }),
      );
      yield* withCall((call) =>
        Effect.gen(function* () {
          assert.equal(yield* call.say(`Director, ${question}`), expected);
          assert.isEmpty(call.given);
        }),
      );
    }),
  );

  it.effect("are answered without the name when they are already a request", () =>
    withCall((call) =>
      Effect.gen(function* () {
        assert.include(yield* call.say("give me the numbers for this month"), "$12,345");
        assert.isEmpty(call.given);
      }),
    ),
  );

  it.effect("neither confirm nor drop a change that is waiting", () =>
    withCall((call) =>
      Effect.gen(function* () {
        assert.match(yield* call.say("Pause the board"), /confirm/i);
        assert.include(yield* call.say("Director, how many bookings this month?"), "9 bookings");
        assert.isFalse((yield* call.store.board).paused);
        assert.notInclude(yield* call.say("Director, say that again"), "9 bookings");
        yield* call.say("Director, confirm");
        assert.isTrue((yield* call.store.board).paused);
      }),
    ),
  );

  it.effect("are never guessed: the rest gets one fixed sentence, and a model is told", () =>
    withCall((call) =>
      Effect.gen(function* () {
        yield* call.say("Director, how much cash did we collect this month?");
        assert.match(yield* call.say("Is that net?"), /^I can't answer that on a call/);
        assert.isEmpty(call.given);
        yield* call.say("Director, what's a good way to start the week?");
        assert.isNotEmpty(call.given);
        assert.isTrue(call.given.every((given) => given.includes('"withoutBusiness":true')));
      }),
    ),
  );

  it.effect("get a plain no when there is nothing to read", () =>
    withCall(
      (call) =>
        Effect.gen(function* () {
          for (const question of [
            "Director, how much cash did we collect this month?",
            "Director, what's on my calendar today?",
          ])
            assert.match(yield* call.say(question), /can't see/);
          assert.isEmpty(call.given);
        }),
      { known: null },
    ),
  );
});
