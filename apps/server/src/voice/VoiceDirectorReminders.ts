/**
 * Reminders the owner asks for on a Director call: set, listed and cancelled by voice, and sent to
 * their own phone as one alert at the set time. Nobody else ever gets one.
 *
 * Call `handle` with what the person said before anything else reads it: null means the words were
 * not about reminders. Setting one needs no confirmation, because the time and the words are said
 * back. Cancelling one is read back first and needs the person's own "Director, confirm".
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as DevicePush from "../push/DevicePush.ts";
import { forkParked } from "../serverActivation.ts";
import { isAreaZone, spokenWhen } from "./voiceCivilTime.ts";
import { CONFIRM_PROMPT } from "./voiceDirectorChanges.ts";
import { containsSecret, contentWords, isAbout } from "./voiceMemoryText.ts";
import {
  asksToRemind,
  continueReminder,
  isDueWhen,
  readReminder,
  spokenDue,
  type PendingReminder,
  type ReadReminder,
  type ReminderRequest,
  type SaidHow,
} from "./voiceReminderText.ts";
import { plainWithoutOrders } from "./voiceSpokenOrders.ts";

export interface ReminderTurn extends SaidHow {
  readonly callId: string;
  /** What the person said, never what a page, an app or another agent wrote. */
  readonly text: string;
  readonly now: number;
  /** As the person's device reports it. Without one, only "in 20 minutes" can be understood. */
  readonly timeZone: string | undefined;
}

/** `confirm`: nothing was cancelled yet. These go once the person confirms what was read back. */
export interface ReminderReply {
  readonly speech: string;
  readonly confirm?: ReadonlyArray<string>;
  /** A reminder was set or cancelled just now. */
  readonly did?: true;
}

/** Ends every reply to a request that failed. */
export const REMINDERS_OUT = "I couldn't reach your reminders just now.";

export class VoiceDirectorReminders extends Context.Service<
  VoiceDirectorReminders,
  {
    /** Sends reminders when they are due, for as long as the scope lives. */
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    /** Sends everything due right now. `start` does this by itself. */
    readonly check: Effect.Effect<void>;
    /** The words to say back, or null when this was not about reminders. */
    readonly handle: (turn: ReminderTurn) => Effect.Effect<ReminderReply | null>;
    /** Cancels what `handle` read back, after the person's own "Director, confirm". */
    readonly cancelConfirmed: (ids: ReadonlyArray<string>) => Effect.Effect<ReminderReply>;
    /**
     * Reminders that could not be given to any phone, or null when there are none. They are kept
     * until `told`, so a call that drops before they are heard does not lose them.
     */
    readonly missed: (
      at: Pick<ReminderTurn, "now" | "timeZone">,
    ) => Effect.Effect<{ readonly speech: string; readonly ids: ReadonlyArray<string> } | null>;
    /** The person heard what `missed` said. */
    readonly told: (ids: ReadonlyArray<string>) => Effect.Effect<void>;
    /**
     * Whether these words answer a question about a reminder that this call just asked, such as
     * "at 3". They count as said to the Director even without its name. Changes nothing.
     */
    readonly answers: (turn: ReminderTurn) => boolean;
    /** Forgets a question the call left open. Reminders already set stay. */
    readonly end: (callId: string) => Effect.Effect<void>;
  }
>()("t3/voice/VoiceDirectorReminders") {}

interface Row {
  readonly id: string;
  readonly text: string;
  readonly due_at: string;
  readonly time_zone: string | null;
}
type Open =
  | { readonly kind: "set"; readonly pending: PendingReminder; readonly at: number }
  | { readonly kind: "cancel"; readonly rows: ReadonlyArray<Row>; readonly at: number };

const RECHECK_MS = 60_000;
/** After this, a claimed reminder was not delivered: the server stopped, or no phone took it. */
const CLAIM_MS = 5 * 60_000;
/** Half an hour of trying. After that it would only be a surprise, so the next call says it. */
const MAX_ATTEMPTS = 6;
const LATE_MS = 2 * 60_000;
const ANSWER_MS = 2 * 60_000;
const MAX_TEXT = 300;
const MAX_LISTED = 5;
const MAX_KEPT = 100;

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const msOf = (text: string) => DateTime.makeUnsafe(text).epochMilliseconds;
const capital = (text: string) => text.slice(0, 1).toUpperCase() + text.slice(1);
/**
 * The reminder's words as they may be spoken. A line that sounds like an order is left out: the
 * microphone can hear the speaker, and a reminder must never confirm anything.
 */
const aloud = (text: string) => {
  const said = plainWithoutOrders(text, 160);
  return contentWords(said).length > 0 || !/\w/.test(text) ? said : "";
};

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* Crypto.Crypto;
  const push = yield* DevicePush.DevicePush;
  const wake = yield* Queue.sliding<void>(1);
  const open = new Map<string, Open>();

  const send = Effect.fn("VoiceDirectorReminders.send")(function* (id: string, now: number) {
    const [row] = yield* sql<Row>`
      UPDATE director_reminders SET claimed_at = ${iso(now)}, attempts = attempts + 1
      WHERE id = ${id} AND gave_up_at IS NULL AND attempts < ${MAX_ATTEMPTS} AND (claimed_at IS NULL OR claimed_at <= ${iso(now - CLAIM_MS)})
      RETURNING id, text, due_at, time_zone`;
    if (!row) return;
    const dueAt = msOf(row.due_at);
    const late = now - dueAt > LATE_MS;
    const zone = row.time_zone ?? undefined;
    const delivery = yield* push.sendSummary({
      title: late ? "Late Reminder" : "Reminder",
      ...(late && isAreaZone(zone) ? { subtitle: `Was due ${spokenWhen(dueAt, now, zone)}` } : {}),
      body: row.text,
      collapseId: `reminder-${row.id}`,
    });
    // Right after Apple took it, and before anything else: a crash between the two is the only way
    // one reminder is sent twice, and then it replaces the first one on the phone.
    if (delivery === "sent") yield* sql`DELETE FROM director_reminders WHERE id = ${row.id}`;
  }, Effect.uninterruptible);

  const check = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      UPDATE director_reminders SET gave_up_at = ${iso(now)}
      WHERE gave_up_at IS NULL AND attempts >= ${MAX_ATTEMPTS}
        AND claimed_at <= ${iso(now - CLAIM_MS)}`;
    const due = yield* sql<{ readonly id: string }>`
      SELECT id FROM director_reminders
      WHERE due_at <= ${iso(now)} AND gave_up_at IS NULL AND attempts < ${MAX_ATTEMPTS}
        AND (claimed_at IS NULL OR claimed_at <= ${iso(now - CLAIM_MS)})
      ORDER BY due_at`;
    yield* Effect.forEach(due, ({ id }) => send(id, now), { discard: true });
  }).pipe(
    // One failure must not end the loop. The cause could hold what the person said, so only the fact is logged.
    Effect.catchCause(() => Effect.logWarning("Director reminders could not be checked")),
  );

  const untilNext = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const [next] = yield* sql<{ readonly due_at: string }>`
      SELECT due_at FROM director_reminders WHERE due_at > ${iso(now)} ORDER BY due_at LIMIT 1`;
    return next ? Math.min(RECHECK_MS, msOf(next.due_at) - now) : RECHECK_MS;
  }).pipe(Effect.orElseSucceed(() => RECHECK_MS));

  const start = forkParked(
    check.pipe(
      Effect.andThen(untilNext),
      Effect.flatMap((ms) => Effect.raceFirst(Queue.take(wake), Effect.sleep(ms))),
      Effect.forever,
    ),
  );

  const all = sql<Row>`
    SELECT id, text, due_at, time_zone FROM director_reminders ORDER BY due_at, created_at`;
  const say = (speech: string): ReminderReply => ({ speech });
  const done = (speech: string): ReminderReply => ({ speech, did: true });
  const described = (row: Row, turn: Pick<ReminderTurn, "now" | "timeZone">) => {
    const dueAt = msOf(row.due_at);
    const words = aloud(row.text);
    const when = spokenDue(dueAt, turn.now, turn.timeZone);
    return `${dueAt < turn.now ? `overdue, ${when}` : when}${words ? `: ${words}` : ""}`;
  };
  const listed = (rows: ReadonlyArray<Row>, turn: Pick<ReminderTurn, "now" | "timeZone">) =>
    [
      ...rows.slice(0, MAX_LISTED).map((row) => `${capital(described(row, turn))}.`),
      ...(rows.length > MAX_LISTED ? [`And ${rows.length - MAX_LISTED} more.`] : []),
    ].join(" ");
  const counted = (count: number) => `${count === 1 ? "one reminder" : `${count} reminders`}`;

  const set = Effect.fn("VoiceDirectorReminders.set")(function* (
    read: ReadReminder,
    turn: ReminderTurn,
  ) {
    if (read.kind === "question") {
      open.set(turn.callId, { kind: "set", pending: read.pending, at: turn.now });
      return say(read.question);
    }
    open.delete(turn.callId);
    if (containsSecret(read.text))
      return say("That sounds like a password or a key, so I won't keep it. Say it without that.");
    if (read.text.length > MAX_TEXT)
      return say("That's too long for a reminder. Say it again in one sentence.");
    const dueAt = iso(read.dueAt);
    // Said twice, or sent twice by the phone: still one reminder.
    const same = sql`
      SELECT 1 FROM director_reminders WHERE text = ${read.text} AND due_at = ${dueAt}`;
    const added = yield* sql`
      INSERT INTO director_reminders (id, text, due_at, time_zone, created_at)
      SELECT ${yield* crypto.randomUUIDv4}, ${read.text}, ${dueAt},
        ${isAreaZone(turn.timeZone) ? turn.timeZone : null}, ${iso(turn.now)}
      WHERE NOT EXISTS (${same}) AND (SELECT COUNT(*) FROM director_reminders) < ${MAX_KEPT}
      RETURNING id`;
    if (added.length === 0 && (yield* same).length === 0)
      return say(
        `You already have ${MAX_KEPT} reminders, which is as many as I can keep. Cancel one first.`,
      );
    yield* Queue.offer(wake, undefined);
    const words = aloud(read.text);
    const when = spokenDue(read.dueAt, turn.now, turn.timeZone);
    const kept = `${when}${words ? `: ${words}` : ""}.`;
    return done(
      (yield* push.canSendSummary)
        ? `Okay. I'll remind you ${kept}`
        : `Okay, I've kept it for ${kept} No phone can get alerts from me right now, so I can't alert you then. I'll tell you on your first call after that.`,
    );
  });

  const forget = (ids: ReadonlyArray<string>) =>
    sql<{ readonly id: string }>`
      DELETE FROM director_reminders WHERE ${sql.in("id", ids)} RETURNING id`;
  /** Nothing is cancelled here: it says what would be, for the person to confirm. */
  const readBack = (rows: ReadonlyArray<Row>, turn: ReminderTurn): ReminderReply => ({
    speech: `I'm ready to cancel ${
      rows.length === 1
        ? `the reminder for ${described(rows[0]!, turn)}.`
        : `${counted(rows.length)}. ${listed(rows, turn)}`
    } ${CONFIRM_PROMPT}`,
    confirm: rows.map(({ id }) => id),
  });

  const matching = (
    rows: ReadonlyArray<Row>,
    { about, when }: Extract<ReminderRequest, { kind: "cancel" }>,
    turn: ReminderTurn,
  ) => {
    const words = contentWords(about);
    return rows.filter(
      (row) =>
        (words.length === 0 || isAbout(words, row.text)) &&
        isDueWhen(when, msOf(row.due_at), turn.now, turn.timeZone),
    );
  };

  const cancel = (
    request: Extract<ReminderRequest, { kind: "cancel" }>,
    rows: ReadonlyArray<Row>,
    turn: ReminderTurn,
  ) => {
    // Anyone in the room can say these words, so only the ones said to the Director count.
    if (!turn.addressed) return null;
    const words = contentWords(request.about);
    const found = request.all ? rows : matching(rows, request, turn);
    // It may be something on the board that is called that.
    if (found.length === 0 && words.length > 0) return null;
    if (rows.length === 0) return say("You have no reminders.");
    if (request.all) return readBack(rows, turn);
    if (found.length === 1) return readBack(found, turn);
    if (found.length === 0)
      return say(
        `I don't have a reminder like that. You have ${counted(rows.length)}. ${listed(rows, turn)}`,
      );
    open.set(turn.callId, { kind: "cancel", rows: found, at: turn.now });
    return say(`Which one? ${listed(found, turn)}`);
  };

  /** "The second one", "the florist one", "the one at 3", said to "Which one?". */
  const chosen = (rows: ReadonlyArray<Row>, turn: ReminderTurn): ReadonlyArray<Row> | null => {
    const said = turn.text
      .toLowerCase()
      .replace(/[^\w\s:']/g, " ")
      .trim();
    if (/^(?:no|none|neither|never ?mind|forget it|leave (?:it|them))$/.test(said)) return [];
    if (/^(?:both|all|every one)(?: of (?:them|those))?$/.test(said)) return rows;
    const place = /^(?:the )?(first|second|third|fourth|fifth|last)(?: one)?$/.exec(said)?.[1];
    if (place) {
      const row = rows.at(["first", "second", "third", "fourth", "fifth"].indexOf(place));
      return row ? [row] : null;
    }
    const request = readReminder(
      `cancel the ${said.replace(/\b(?:the|one|cancel|please)\b/g, " ")} reminder`,
      turn.now,
      turn.timeZone,
    );
    if (request?.kind !== "cancel" || request.all) return null;
    const found = matching(rows, request, turn);
    return found.length === 1 ? found : null;
  };

  const answered = (question: Open, turn: ReminderTurn) =>
    question.kind === "set"
      ? continueReminder(question.pending, turn.text, turn.now, turn.timeZone, turn) !== null ||
        // "What should I remind you about?" "Remind me to call the florist."
        (question.pending.text === null && asksToRemind(turn.text, turn.now, turn.timeZone))
      : chosen(question.rows, turn) !== null;

  const asked = (turn: ReminderTurn) => {
    const held = open.get(turn.callId);
    return held && turn.now - held.at <= ANSWER_MS ? held : undefined;
  };

  const handle = Effect.fn("VoiceDirectorReminders.handle")(
    function* (turn: ReminderTurn) {
      const question = asked(turn);
      // Talk in the room does not close a question, and one that is answered below is closed there.
      if (turn.addressed || (question && answered(question, turn))) open.delete(turn.callId);
      const request = readReminder(turn.text, turn.now, turn.timeZone);
      if (request?.kind === "list") {
        const rows = yield* all;
        return say(
          rows.length === 0
            ? "You have no reminders."
            : `You have ${counted(rows.length)}. ${listed(rows, turn)}`,
        );
      }
      if (request?.kind === "cancel") return cancel(request, yield* all, turn);
      if (question?.kind === "set") {
        // "Remind me at 3." "What about?" "Remind me to call the florist.": the 3 still counts.
        const words =
          question.pending.text === null &&
          request?.kind === "question" &&
          Object.keys(request.pending.when).length === 0
            ? request.pending.text
            : null;
        const next =
          request === null || words !== null
            ? continueReminder(question.pending, words ?? turn.text, turn.now, turn.timeZone, {
                addressed: turn.addressed || words !== null,
                claimed: turn.claimed && words === null,
              })
            : null;
        if (next === "dropped") return say("Okay, no reminder.");
        if (next) return yield* set(next, turn);
      }
      if (request) return yield* set(request, turn);
      const rows = question?.kind === "cancel" ? chosen(question.rows, turn) : null;
      if (rows === null) return null;
      if (rows.length === 0) return say("Okay, I kept them.");
      return readBack(rows, turn);
    },
    Effect.catch(() =>
      Effect.logWarning("A Director reminder could not be saved or read").pipe(
        Effect.as(say(REMINDERS_OUT)),
      ),
    ),
  );

  const cancelConfirmed = (ids: ReadonlyArray<string>) =>
    forget(ids).pipe(
      Effect.map(({ length }) =>
        length === 0
          ? say("Those reminders are already gone.")
          : done(`Okay, I cancelled ${counted(length)}.`),
      ),
      Effect.catch(() =>
        Effect.logWarning("Director reminders could not be cancelled").pipe(
          Effect.as(say(`They are all still set. ${REMINDERS_OUT}`)),
        ),
      ),
    );

  const missed = Effect.fn("VoiceDirectorReminders.missed")(
    function* (at: Pick<ReminderTurn, "now" | "timeZone">) {
      // With no phone to send to, there is nothing to wait for: the first call after it is due.
      const due = (yield* push.canSendSummary) ? null : iso(at.now);
      const rows = yield* sql<Row>`
        SELECT id, text, due_at, time_zone FROM director_reminders
        WHERE gave_up_at IS NOT NULL OR due_at <= ${due} ORDER BY due_at`;
      if (rows.length === 0) return null;
      return {
        speech: `I couldn't get ${rows.length === 1 ? "a reminder" : counted(rows.length)} to your phone. ${listed(rows, at)}`,
        ids: rows.map(({ id }) => id),
      };
    },
    Effect.catch(() =>
      Effect.logWarning("Missed Director reminders could not be read").pipe(Effect.as(null)),
    ),
  );

  return VoiceDirectorReminders.of({
    start,
    check,
    handle,
    cancelConfirmed,
    missed,
    told: (ids) =>
      forget(ids).pipe(
        Effect.catch(() => Effect.logWarning("A told Director reminder could not be removed")),
        Effect.asVoid,
      ),
    answers: (turn) => {
      const question = asked(turn);
      return question !== undefined && answered(question, turn);
    },
    end: (callId) => Effect.sync(() => void open.delete(callId)),
  });
});

export const layer = Layer.effect(VoiceDirectorReminders, make);
