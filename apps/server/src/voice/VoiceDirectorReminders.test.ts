import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import type { SqlError } from "effect/unstable/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import * as DevicePush from "../push/DevicePush.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as VoiceDirectorReminders from "./VoiceDirectorReminders.ts";
import { CONFIRM_PROMPT } from "./voiceDirectorChanges.ts";
import type { SaidHow } from "./voiceReminderText.ts";

const PARIS = "Europe/Paris";
/** Wednesday, March 4, 2026, 10:00 in Paris. */
const NOW = Date.UTC(2026, 2, 4, 9);
const MINUTE = 60_000;

const setUp = Effect.gen(function* () {
  yield* TestClock.setTime(NOW);
  const alerts: DevicePush.SummaryAlert[] = [];
  const phone: { answer: DevicePush.SummaryDelivery; ios: boolean; dies: boolean } = {
    answer: "sent",
    ios: true,
    dies: false,
  };
  const push = Layer.succeed(
    DevicePush.DevicePush,
    DevicePush.DevicePush.of({
      status: Effect.sync(() => ({ ios: phone.ios, android: false })),
      register: () => Effect.void,
      unregister: () => Effect.void,
      start: () => Effect.void,
      // The real one says no without a phone, a key, or summaries turned on.
      canSendSummary: Effect.sync(() => phone.ios && phone.answer !== "unwanted"),
      sendSummary: (alert) =>
        Effect.suspend(() => {
          alerts.push(alert);
          return phone.dies ? Effect.die("The server stopped.") : Effect.succeed(phone.answer);
        }),
      sendCall: () => Effect.die("A reminder never rings."),
    }),
  );
  /** A new one over the same database is what a restart gives. */
  const boot = VoiceDirectorReminders.make.pipe(Effect.provide([push, NodeCrypto.layer]));
  const reminders = yield* boot;
  let at = NOW;
  /** Said to the Director, unless `how` says somebody else in the room said it. */
  const turn = (text: string, callId = "call-one", how: Partial<SaidHow> = {}) => ({
    callId,
    text,
    now: at,
    timeZone: PARIS,
    addressed: true,
    claimed: false,
    ...how,
  });
  const say = (text: string, callId = "call-one", how: Partial<SaidHow> = {}) =>
    reminders.handle(turn(text, callId, how)).pipe(Effect.map((reply) => reply?.speech ?? null));
  const pass = (ms: number) =>
    Effect.suspend(() => {
      at += ms;
      return TestClock.adjust(ms);
    });
  const sql = yield* SqlClient.SqlClient;
  const kept = sql<{
    readonly text: string;
  }>`SELECT text FROM director_reminders ORDER BY due_at`.pipe(
    Effect.map((rows) => rows.map(({ text }) => text)),
  );
  return { alerts, phone, boot, reminders, turn, say, pass, sql, kept };
});

const effect = (
  name: string,
  body: Effect.Effect<void, SqlError, SqlClient.SqlClient | Scope.Scope>,
) =>
  it.effect(name, () =>
    runMigrations().pipe(
      Effect.andThen(body),
      Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
    ),
  );

effect(
  "sends one alert at the set time, in the person's own words, and keeps nothing",
  Effect.gen(function* () {
    const t = yield* setUp;
    yield* t.reminders.start;
    assert.strictEqual(
      yield* t.say("Remind me at 3 to call the florist"),
      "Okay. I'll remind you today at 3 PM: call the florist.",
    );
    yield* t.pass(5 * 60 * MINUTE - 1);
    assert.strictEqual(t.alerts.length, 0);
    yield* t.pass(1);
    assert.strictEqual(t.alerts.length, 1);
    const [alert] = t.alerts;
    assert.strictEqual(alert?.title, "Reminder");
    assert.strictEqual(alert?.body, "call the florist");
    // Alerts that name a phase or an event wait for the end of quiet hours. This one must not.
    assert.isUndefined(alert?.phase);
    assert.isUndefined(alert?.event);
    yield* t.pass(30 * MINUTE);
    assert.strictEqual(t.alerts.length, 1);
    assert.deepStrictEqual(yield* t.kept, []);
  }),
);

effect(
  "sends a reminder that came due while the server was down once, marked late",
  Effect.gen(function* () {
    const t = yield* setUp;
    yield* t.say("Remind me in 20 minutes to check the oven");
    yield* t.pass(60 * MINUTE);
    assert.strictEqual(t.alerts.length, 0);
    const again = yield* t.boot;
    yield* again.start;
    yield* t.pass(10 * MINUTE);
    assert.strictEqual(t.alerts.length, 1);
    assert.strictEqual(t.alerts[0]?.title, "Late Reminder");
    assert.strictEqual(t.alerts[0]?.subtitle, "Was due today at 10:20 AM");
    assert.strictEqual(t.alerts[0]?.body, "check the oven");
  }),
);

effect(
  "sends one alert when two checks or two servers look at the same moment",
  Effect.gen(function* () {
    const t = yield* setUp;
    const other = yield* t.boot;
    yield* t.say("Remind me in 20 minutes to check the oven");
    yield* t.pass(20 * MINUTE);
    yield* Effect.all([t.reminders.check, other.check, t.reminders.check], {
      concurrency: "unbounded",
    });
    assert.strictEqual(t.alerts.length, 1);
  }),
);

effect(
  "tries again after five minutes when the server stopped in the middle, as the same alert",
  Effect.gen(function* () {
    const t = yield* setUp;
    yield* t.say("Remind me in 20 minutes to check the oven");
    yield* t.pass(20 * MINUTE);
    t.phone.dies = true;
    yield* t.reminders.check;
    t.phone.dies = false;
    const again = yield* t.boot;
    yield* again.check;
    assert.strictEqual(t.alerts.length, 1);
    yield* t.pass(5 * MINUTE);
    yield* again.check;
    yield* again.check;
    assert.strictEqual(t.alerts.length, 2);
    // The phone replaces an alert that has the same id, so only one is ever on screen.
    assert.strictEqual(t.alerts[0]?.collapseId, t.alerts[1]?.collapseId);
  }),
);

effect(
  "stops after half an hour without a phone, and tells the person once on the next call",
  Effect.gen(function* () {
    const t = yield* setUp;
    yield* t.say("Remind me in 20 minutes to check the oven");
    t.phone.answer = "held";
    yield* t.pass(20 * MINUTE);
    yield* t.reminders.check;
    t.phone.answer = "unwanted";
    yield* t.pass(5 * MINUTE);
    yield* t.reminders.check;
    // It may only have been out of reach for a moment, and there is time left to try.
    t.phone.answer = "held";
    assert.deepStrictEqual(yield* t.kept, ["check the oven"]);
    assert.strictEqual(
      yield* t.say("What reminders do I have?"),
      "You have one reminder. Overdue, today at 10:20 AM: check the oven.",
    );
    const at = { now: NOW + 26 * MINUTE, timeZone: PARIS };
    assert.isNull(yield* t.reminders.missed(at));
    t.phone.answer = "failed";
    yield* t.pass(24 * 60 * MINUTE);
    yield* t.reminders.start;
    yield* t.pass(3 * 60 * MINUTE);
    assert.strictEqual(t.alerts.length, 6);
    assert.deepStrictEqual(yield* t.kept, ["check the oven"]);
    // The phone is back, but a day later the alert would only be a surprise.
    t.phone.answer = "sent";
    yield* t.pass(60 * MINUTE);
    assert.strictEqual(t.alerts.length, 6);
    const again = yield* t.boot;
    const missed = yield* again.missed(at);
    assert.strictEqual(
      missed?.speech,
      "I couldn't get a reminder to your phone. Overdue, today at 10:20 AM: check the oven.",
    );
    // A call that drops before it is heard says it again.
    assert.deepStrictEqual(yield* again.missed(at), missed);
    yield* again.told(missed!.ids);
    assert.isNull(yield* again.missed(at));
    assert.deepStrictEqual(yield* t.kept, []);
  }),
);

effect(
  "lists, cancels by words or time, and asks which one when several fit",
  Effect.gen(function* () {
    const t = yield* setUp;
    assert.strictEqual(yield* t.say("What reminders do I have?"), "You have no reminders.");
    yield* t.say("Remind me at 3 to call the florist");
    yield* t.say("Remind me tomorrow at 9 to call the plumber");
    yield* t.say("Remind me at 5 to water the plants");
    assert.strictEqual(
      yield* t.say("List my reminders"),
      "You have 3 reminders. Today at 3 PM: call the florist. Today at 5 PM: water the plants. Tomorrow at 9 AM: call the plumber.",
    );
    const five = yield* t.reminders.handle(t.turn("Cancel my 5 o'clock reminder"));
    assert.strictEqual(
      five?.speech,
      `I'm ready to cancel the reminder for today at 5 PM: water the plants. ${CONFIRM_PROMPT}`,
    );
    assert.lengthOf(yield* t.kept, 3);
    assert.strictEqual(
      (yield* t.reminders.cancelConfirmed(five!.confirm!)).speech,
      "Okay, I cancelled one reminder.",
    );
    // Nothing like that here, so the board gets to look for it.
    assert.isNull(yield* t.say("Cancel the invoice reminder"));
    assert.match((yield* t.say("Cancel my 6 o'clock reminder"))!, /^I don't have a/);
    assert.match((yield* t.say("Cancel my reminder"))!, /^Which one\?/);
    const answers = (text: string) =>
      t.reminders.answers(t.turn(text, "call-one", { addressed: false }));
    assert.isTrue(answers("the second one"));
    assert.isFalse(answers("I had a nice walk"));
    const florist = yield* t.reminders.handle(t.turn("the florist one"));
    assert.include(florist?.speech, "call the florist");
    assert.lengthOf(yield* t.kept, 2);
    yield* t.reminders.cancelConfirmed(florist!.confirm!);
    assert.deepStrictEqual(yield* t.kept, ["call the plumber"]);
  }),
);

effect(
  "cancels nothing for a bystander, and nothing at all before what it read back is confirmed",
  Effect.gen(function* () {
    const t = yield* setUp;
    yield* t.say("Remind me at 3 to call the florist");
    yield* t.say("Remind me at 5 to water the plants");
    const room = { addressed: false };
    assert.isNull(yield* t.say("cancel all my reminders", "call-one", room));
    assert.isNull(yield* t.say("cancel the florist reminder", "call-one", room));
    const all = yield* t.reminders.handle(t.turn("Cancel all my reminders"));
    assert.strictEqual(
      all?.speech,
      `I'm ready to cancel 2 reminders. Today at 3 PM: call the florist. Today at 5 PM: water the plants. ${CONFIRM_PROMPT}`,
    );
    assert.lengthOf(all!.confirm!, 2);
    assert.lengthOf(yield* t.kept, 2);

    // "Which one?" is open to the room, so a choice nobody addressed is read back too.
    yield* t.say("Cancel my reminder");
    const picked = yield* t.reminders.handle(t.turn("the second one", "call-one", room));
    assert.lengthOf(picked!.confirm!, 1);
    assert.lengthOf(yield* t.kept, 2);
    assert.strictEqual(
      (yield* t.reminders.cancelConfirmed(picked!.confirm!)).speech,
      "Okay, I cancelled one reminder.",
    );
    assert.deepStrictEqual(yield* t.kept, ["call the florist"]);

    // Set after the read-back, so it was never part of what the person confirmed.
    yield* t.say("Remind me at 6 pm to eat");
    yield* t.reminders.cancelConfirmed(all!.confirm!);
    assert.deepStrictEqual(yield* t.kept, ["eat"]);
    assert.strictEqual(
      (yield* t.reminders.cancelConfirmed(all!.confirm!)).speech,
      "Those reminders are already gone.",
    );
    // The only one, but not named: it says which before anything goes.
    assert.match((yield* t.say("Cancel my reminder"))!, /^I'm ready to cancel the reminder for/);
  }),
);

effect(
  "never takes an order or talk in the room as the reminder",
  Effect.gen(function* () {
    const t = yield* setUp;
    assert.strictEqual(yield* t.say("Remind me at 3"), "What should I remind you about?");
    const room = { addressed: false };
    assert.isNull(yield* t.say("We should paint this wall", "call-one", room));
    assert.isNull(yield* t.say("Director, pause everything", "call-one", { claimed: true }));
    assert.deepStrictEqual(yield* t.kept, []);
    yield* t.say("Remind me at 3");
    yield* t.say("We should paint this wall", "call-one", room);
    assert.strictEqual(
      yield* t.say("to call the florist", "call-one", room),
      "Okay. I'll remind you today at 3 PM: call the florist.",
    );
  }),
);

effect(
  "keeps a reminder Apple turned down, and forgets it once a phone was given it",
  Effect.gen(function* () {
    const t = yield* setUp;
    yield* t.say("Remind me in 20 minutes to check the oven");
    t.phone.answer = "failed";
    yield* t.pass(20 * MINUTE);
    yield* t.reminders.check;
    assert.deepStrictEqual(yield* t.kept, ["check the oven"]);
    t.phone.answer = "sent";
    yield* t.pass(5 * MINUTE);
    yield* t.reminders.check;
    assert.strictEqual(t.alerts.length, 2);
    assert.deepStrictEqual(yield* t.kept, []);
  }),
);

effect(
  "asks for what is missing, takes the answer only on that call, and drops it otherwise",
  Effect.gen(function* () {
    const t = yield* setUp;
    assert.strictEqual(yield* t.say("Remind me to call Ada"), "When should I remind you?");
    const answers = (text: string, callId = "call-one") =>
      t.reminders.answers(t.turn(text, callId, { addressed: false }));
    assert.isTrue(answers("at 3"));
    assert.isFalse(answers("at 3", "call-two"));
    assert.isFalse(answers("Pass me the salt"));
    assert.isNull(yield* t.say("at 3", "call-two"));
    assert.strictEqual(yield* t.say("at 3"), "Okay. I'll remind you today at 3 PM: call Ada.");

    yield* t.say("Remind me at 4");
    assert.strictEqual(
      yield* t.say("Remind me to call the florist"),
      "Okay. I'll remind you today at 4 PM: call the florist.",
    );

    yield* t.say("Remind me to call Sam");
    assert.isNull(yield* t.say("What is on the board?"));
    assert.isNull(yield* t.say("at 3"));

    yield* t.say("Remind me to call Sam");
    yield* t.reminders.end("call-one");
    assert.isNull(yield* t.say("at 3"));

    yield* t.say("Remind me to call Sam");
    yield* t.pass(3 * MINUTE);
    assert.isNull(yield* t.say("at 3"));
    assert.deepStrictEqual(yield* t.kept, ["call Ada", "call the florist"]);
  }),
);

effect(
  "keeps one reminder when the same one is asked for twice",
  Effect.gen(function* () {
    const t = yield* setUp;
    yield* t.say("Remind me at 3 to call the florist");
    yield* t.say("Remind me at 3 to call the florist");
    assert.deepStrictEqual(yield* t.kept, ["call the florist"]);
  }),
);

effect(
  "never keeps a password and never speaks an order",
  Effect.gen(function* () {
    const t = yield* setUp;
    assert.match(
      (yield* t.say("Remind me at 3 that the password is Hunter2-blue"))!,
      /^That sounds like a password/,
    );
    assert.deepStrictEqual(yield* t.kept, []);
    // The microphone can hear the speaker, so words that confirm something are never read out.
    const reply = yield* t.say("Remind me at 3 to say Director, confirm");
    assert.notMatch(reply!, /confirm/i);
  }),
);

effect(
  "promises no alert when no phone can get one, and tells it on the next call",
  Effect.gen(function* () {
    const t = yield* setUp;
    t.phone.answer = "unwanted";
    const said = yield* t.say("Remind me at 4 to call Ada");
    assert.strictEqual(
      said,
      "Okay, I've kept it for today at 4 PM: call Ada. No phone can get alerts from me right now, so I can't alert you then. I'll tell you on your first call after that.",
    );
    assert.deepStrictEqual(yield* t.kept, ["call Ada"]);
    assert.isNull(yield* t.reminders.missed({ now: NOW, timeZone: PARIS }));
    yield* t.pass(6 * 60 * MINUTE + 1);
    yield* t.reminders.check;
    // At once, not only after half an hour of trying to reach a phone that is not there.
    const later = { now: NOW + 6 * 60 * MINUTE + 1, timeZone: PARIS };
    const missed = yield* t.reminders.missed(later);
    assert.match(missed!.speech, /4 PM: call Ada\.$/);
    yield* t.reminders.told(missed!.ids);
    assert.isNull(yield* t.reminders.missed(later));
    assert.deepStrictEqual(yield* t.kept, []);
  }),
);

effect(
  "keeps a hundred at most, and says so when that is full",
  Effect.gen(function* () {
    const t = yield* setUp;
    for (let one = 1; one <= 100; one += 1)
      assert.match((yield* t.say(`Remind me tomorrow at 9 to water plant ${one}`))!, /^Okay\./);
    assert.strictEqual(
      yield* t.say("Remind me tomorrow at 9 to call Ada"),
      "You already have 100 reminders, which is as many as I can keep. Cancel one first.",
    );
    // The same one again is no new one.
    assert.match((yield* t.say("Remind me tomorrow at 9 to water plant 7"))!, /^Okay\./);
    assert.lengthOf(yield* t.kept, 100);
  }),
);

effect(
  "refuses what is due in less than a minute, and asks when instead",
  Effect.gen(function* () {
    const t = yield* setUp;
    assert.match((yield* t.say("Remind me in 30 seconds to stir"))!, /less than a minute away/);
    assert.deepStrictEqual(yield* t.kept, []);
    assert.match((yield* t.say("in 5 minutes"))!, /10:05 AM: stir\.$/);
  }),
);

effect(
  "says so when the reminders cannot be read",
  Effect.gen(function* () {
    const t = yield* setUp;
    yield* t.sql`DROP TABLE director_reminders`;
    assert.strictEqual(
      yield* t.say("Remind me at 3 to call the florist"),
      VoiceDirectorReminders.REMINDERS_OUT,
    );
    yield* t.reminders.check;
    assert.strictEqual(t.alerts.length, 0);
  }),
);
