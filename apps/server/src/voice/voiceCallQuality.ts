import type {
  VoiceConversationError,
  VoiceDirectorReply,
  VoiceSoundStarted,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { ServerConfig } from "../config.ts";
import * as DirectorHealthPush from "../director/DirectorHealthPush.ts";
import type { LocalCapacityOutcome } from "./LocalInferenceCapacity.ts";
import { asksForPrivate } from "./voiceKnowledgeLookup.ts";
import { containsSecret, plainSpeech } from "./voiceMemoryText.ts";
import { OWN_VOICE } from "./voiceOwnEcho.ts";

const FOLDER = "voice-call-quality";
const SUMMARY_FILE = "summary.json";
const MONTH_FILE = /^(\d{4}-\d{2})\.jsonl$/;
const MONTH_DRAFT = /^\d{4}-\d{2}\.jsonl\.tmp$/;
const KEEP_MONTHS = 6;
/** Thousands of ordinary calls. A month that is somehow full saves no more. */
const MAX_MONTH_BYTES = 2 * 1024 * 1024;
/** Per call, so one very long call cannot fill the file. */
const MAX_TIMES = 200;
const MAX_QUESTIONS = 10;
const MAX_QUESTION_CHARS = 200;
const SUMMARY_DAYS = 7;
const DAY_MS = 24 * 60 * 60_000;

/** Somebody who left sooner than this was talking on, not waiting for an answer. */
const GAVE_UP_MS = 5_000;
/** A hearing request dropped sooner than this was replaced because the person went on talking. */
const HEARING_GAVE_UP_MS = 4_000;
/** The same speech is sent to be heard more than once, and its words can still come another way. */
const SAME_SPEECH_MS = 8_000;
/** A request this soon after a failed one carries the same speech. A later one is a new try. */
const SAME_SPEECH_RETRY_MS = 2_000;
/** The same words arriving again this soon were sent twice. Nobody says them again that fast. */
const SENT_TWICE_MS = 1_000;
/** This many lines with words and no answer to any is trouble, whatever became of each. */
const LINES_NOT_ANSWERED = 3;
/** A call nobody has used for this long is no longer going on, even if it never hung up. */
const CALL_QUIET_MS = 10 * 60_000;

const NUMBER =
  "(?:\\$?\\d[\\d,.:]*\\d|\\$?\\d|\\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|(?:dozen|hundred|thousand|million|billion|trillion)s?|grand)\\b)";
/** "$40,500", "forty thousand five hundred", "two hundred and six" */
const NUMBERS = new RegExp(`${NUMBER}(?:[\\s-]+(?:and\\s+)?${NUMBER})*`, "gi");

const FIRST_SOUND_TARGET_MS = 500;
const REPLY_MIDDLE_TARGET_MS = 1_200;
const REPLY_P95_TARGET_MS = 2_000;

const Timing = Schema.Struct({
  middleMs: Schema.NullOr(Schema.Number),
  p95Ms: Schema.NullOr(Schema.Number),
  /** Each reply's own time, so a week's percentiles can be worked out over all of its replies. */
  timesMs: Schema.Array(Schema.Number),
});

/** How each spoken turn ended. */
const Turns = Schema.Struct({
  answered: Schema.Number,
  /** Its words were judged to be for somebody else. */
  ignored: Schema.Number,
  /** Another person's voice, the Director's own, or a "stop" that quiet is the reply to. */
  noReplyDue: Schema.Number,
  /** It arrived, and what came back was no answer. */
  lost: Schema.Number,
  /** The model that thinks was busy, down or turned the question away. */
  refused: Schema.Number,
  /** The model ran out of time, or the person did. */
  timedOut: Schema.Number,
  /** Speech that no service turned into words, so it never became a turn. */
  unheard: Schema.Number,
  /** Sound that was listened to and held no words. */
  heardNothing: Schema.Number,
  /** Lines that arrived with words, also those cut off too soon to count as any of the above. */
  worded: Schema.Number,
});
export type Turns = typeof Turns.Type;

/** One finished call. Never what the Director said, and never sound. */
export const CallRecord = Schema.Struct({
  callId: Schema.String,
  startedAt: Schema.String,
  endedAt: Schema.String,
  /** "idle" is a call that never hung up; it ended with its last turn. */
  closed: Schema.Literals(["hang_up", "idle"]),
  replies: Schema.Number,
  interruptions: Schema.Number,
  /** From the end of the person's words to the first sound of any answer, "One second." left out. */
  firstSound: Timing,
  /** From the end of the person's words to the sound of the answer itself. */
  replyStart: Timing,
  missed: Schema.Number,
  /** Empty while call memory is off; `missed` still counts them. */
  missedQuestions: Schema.Array(Schema.String),
  /** Missing on calls saved before turns were counted by how they ended. */
  turns: Schema.optional(Turns),
  /** When the caller's own speaker started, from clients that report it. */
  soundStarted: Schema.optional(
    Schema.Struct({
      /** From dialling. */
      greetingMs: Schema.NullOr(Schema.Number),
      /** From the person's last sound. */
      repliesMs: Schema.Array(Schema.Number),
    }),
  ),
});
export type CallRecord = typeof CallRecord.Type;

const CallRecordLine = Schema.fromJsonString(CallRecord);
const encodeLine = Schema.encodeEffect(CallRecordLine);
const decodeLine = Schema.decodeUnknownOption(CallRecordLine);

/** What is counted while a call is open. */
export interface CallTally {
  /** Somebody said something to the call, or sent speech to be heard for it. */
  readonly used: (now: number) => void;
  replies: number;
  interruptions: number;
  readonly firstSound: number[];
  readonly replyStart: number[];
  missed: number;
  readonly missedQuestions: string[];
  readonly turns: { -readonly [outcome in keyof Turns]: Turns[outcome] };
  readonly soundStarted: { greetingMs: number | null; readonly repliesMs: number[] };
  /** The latest turn, so the same line sent twice counts once. Its words are never saved. */
  lastLine: {
    readonly words: string;
    readonly arrivedAt: number;
    readonly endedAt: number;
    readonly outcome: keyof Turns | null;
  } | null;
  readonly hearing: {
    /** When speech last got through. A request from before it can fail without losing anything. */
    heardAt: number;
    /** The latest speech nobody heard, while its words could still arrive another way. */
    lost: { readonly from: number; to: number } | null;
    /** When each request that is still listening began. */
    readonly running: Set<{ readonly startedAt: number }>;
  };
}
export const openTally = (used: CallTally["used"] = () => {}): CallTally => ({
  used,
  replies: 0,
  interruptions: 0,
  firstSound: [],
  replyStart: [],
  missed: 0,
  missedQuestions: [],
  turns: {
    answered: 0,
    ignored: 0,
    noReplyDue: 0,
    lost: 0,
    refused: 0,
    timedOut: 0,
    unheard: 0,
    heardNothing: 0,
    worded: 0,
  },
  soundStarted: { greetingMs: null, repliesMs: [] },
  lastLine: null,
  hearing: { heardAt: Number.NEGATIVE_INFINITY, lost: null, running: new Set() },
});

export const noteTime = (tally: CallTally, kind: "firstSound" | "replyStart", ms: number) => {
  if (tally[kind].length < MAX_TIMES) tally[kind].push(Math.max(0, Math.round(ms)));
};

/** Counts a question that got no answer. Its words are kept only when `keepWords`, and cleaned. */
export const noteMissed = (tally: CallTally, question: string, keepWords: boolean) => {
  tally.missed++;
  if (!keepWords || tally.missedQuestions.length >= MAX_QUESTIONS) return;
  if (containsSecret(question) || asksForPrivate(question)) return;
  // An amount said in the question is still a business figure.
  const words = plainSpeech(question.replace(NUMBERS, "#"), MAX_QUESTION_CHARS);
  if (words) tally.missedQuestions.push(words.slice(0, MAX_QUESTION_CHARS));
};

/** Where the misses stood before a turn, so a turn that turns out to be half a sentence can go. */
export const missedSoFar = (tally: CallTally) => ({
  missed: tally.missed,
  questions: tally.missedQuestions.length,
  turns: { ...tally.turns },
});
export const undoMissed = (tally: CallTally, before: ReturnType<typeof missedSoFar>) => {
  tally.missed = before.missed;
  tally.missedQuestions.splice(before.questions);
  // What was never heard, or not the person's, is no turn of theirs, so it stays counted.
  const { unheard, heardNothing, noReplyDue } = tally.turns;
  Object.assign(tally.turns, before.turns, { unheard, heardNothing, noReplyDue });
};

/** Speech became words at `at`, so a failure of the same speech lost nothing. */
const noteHeard = (tally: CallTally, at: number, within: number) => {
  const { hearing, turns } = tally;
  hearing.heardAt = Math.max(hearing.heardAt, at);
  if (hearing.lost && at - hearing.lost.to <= within) turns.unheard--;
  hearing.lost = null;
};
const noteUnheard = (tally: CallTally, startedAt: number, now: number) => {
  const { hearing, turns } = tally;
  if (startedAt < hearing.heardAt) return;
  if (hearing.lost && startedAt - hearing.lost.from <= SAME_SPEECH_MS) {
    hearing.lost.to = now;
    return;
  }
  turns.unheard++;
  hearing.lost = { from: startedAt, to: now };
};

/** A turn matters more than the count of it, so a mistake in counting is only logged. */
const counting = (work: () => void) =>
  Effect.sync(work).pipe(
    Effect.catchCause((cause) => Effect.logWarning("a voice turn could not be counted", cause)),
  );

/** Why the model had no answer for the turn that is running, for the turn to be counted by. */
/** The ways a turn that was heard can end without its answer. */
export type TurnFailure = "refused" | "timedOut" | "lost";
const TurnTrouble = Context.Reference<{ why: "refused" | "timedOut" | null }>(
  "t3/voice/voiceCallQuality/TurnTrouble",
  { defaultValue: () => ({ why: null }) },
);
export const noteTrouble = (why: "refused" | "timedOut") =>
  Effect.map(TurnTrouble, (trouble) => {
    trouble.why = why;
  });
/** Runs a model call and notes how it failed, if it did. */
export const notingTrouble = <A, E, R>(
  run: Effect.Effect<LocalCapacityOutcome<A>, E, R>,
): Effect.Effect<LocalCapacityOutcome<A>, E, R> =>
  run.pipe(
    Effect.tap((outcome) =>
      outcome.ok ? Effect.void : noteTrouble(outcome.reason === "timeout" ? "timedOut" : "refused"),
    ),
  );

/**
 * Counts one spoken turn by how it ended. `arriving` goes around all of it, the wait for its place
 * included, and `answering` around the work itself, while its call is still open.
 */
export const spokenTurn = (turn: {
  readonly tally: () => CallTally | undefined;
  readonly words: string;
  /** Streamed replies are marked when a line was ignored. Others are only silent. */
  readonly streamed: boolean;
  /** Tells words that only explain why there is no answer from an answer. */
  readonly failed?: (speech: string) => TurnFailure | null;
  readonly said: () => boolean;
  readonly gone: () => boolean;
}) => {
  const trouble: { why: "refused" | "timedOut" | null } = { why: null };
  let arrivedAt = 0;
  let counted = false;
  const count = (outcome: keyof Turns | null, now: number) => {
    const tally = turn.tally();
    if (counted || !tally) return;
    counted = true;
    const words = turn.words.trim().toLowerCase();
    const last = tally.lastLine;
    const twice =
      last?.words === words &&
      (arrivedAt - last.arrivedAt <= SENT_TWICE_MS ||
        // Saying "hello?" again is what cuts the first one off.
        (last.outcome !== null &&
          arrivedAt >= last.endedAt &&
          arrivedAt - last.endedAt <= SENT_TWICE_MS));
    if (words && !twice) tally.turns.worded++;
    // An answer to either is an answer to the line.
    const settled =
      twice && last?.outcome && (last.outcome === "answered" || !outcome) ? last.outcome : outcome;
    if (twice && last?.outcome) tally.turns[last.outcome]--;
    if (settled) tally.turns[settled]++;
    tally.lastLine = { words, arrivedAt, endedAt: now, outcome: settled };
  };
  const gaveUp = (now: number) => (now - arrivedAt >= GAVE_UP_MS ? "timedOut" : null);
  const outcomeOf = (reply: VoiceDirectorReply, now: number): keyof Turns | null => {
    if (reply.speech === OWN_VOICE) return "noReplyDue";
    if (reply.ignored) return "ignored";
    // Asking back is a reply. Only saying what it can do instead is not.
    const failed =
      turn.failed?.(reply.speech) ??
      (reply.tool === "clarify" && !reply.speech.endsWith("?") ? "lost" : null);
    if (failed) return failed === "lost" ? (trouble.why ?? failed) : failed;
    // No words can be an answer too, when something was done or the screen shows it.
    if (reply.speech || turn.said() || (!turn.gone() && (reply.tool || reply.screen)))
      return "answered";
    if (turn.gone()) return gaveUp(now);
    return turn.streamed ? "noReplyDue" : "ignored";
  };
  return {
    arriving: <A, E, R>(work: Effect.Effect<A, E, R>) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          counting(() => {
            arrivedAt = now;
            const tally = turn.tally();
            tally?.used(now);
            if (tally) noteHeard(tally, now, SAME_SPEECH_MS);
          }),
        ),
        Effect.andThen(work),
        Effect.onInterrupt(() =>
          Effect.flatMap(Clock.currentTimeMillis, (now) => counting(() => count(gaveUp(now), now))),
        ),
      ),
    answering: <E, R>(work: Effect.Effect<VoiceDirectorReply, E, R>) =>
      work.pipe(
        Effect.provideService(TurnTrouble, trouble),
        Effect.onExit((exit) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) =>
            counting(() =>
              count(
                Exit.isSuccess(exit)
                  ? outcomeOf(exit.value, now)
                  : turn.said()
                    ? "answered"
                    : Exit.hasInterrupts(exit)
                      ? gaveUp(now)
                      : (trouble.why ?? "lost"),
                now,
              ),
            ),
          ),
        ),
      ),
  };
};

const unanswered = (turns: Turns) => turns.lost + turns.refused + turns.timedOut + turns.unheard;

/**
 * What to tell the person about a call that let them down, or null. When nothing was answered, one
 * failure is enough, and so are a few lines with words, whether they were cut off or judged to be
 * for somebody else or the Director's own voice: that many are more likely the person. Once
 * something was answered it takes two failures, and more of them than answers. Hanging up after
 * the greeting, sound without words and other people's voices never count against a call.
 */
export const letDown = (
  turns: Turns,
  closed: CallRecord["closed"],
): { readonly title: string; readonly body: string } | null => {
  const failed = unanswered(turns);
  if (
    turns.answered > 0
      ? failed < 2 || failed <= turns.answered
      : failed === 0 && turns.worded < LINES_NOT_ANSWERED
  )
    return null;
  // One that never hung up may still be open, or not be the last.
  const call = closed === "idle" ? "a recent call" : "your last call";
  const reasons = [
    { count: turns.unheard, why: "It could not hear you, because listening was not working." },
    { count: turns.refused, why: "The part that thinks was busy or not running." },
    { count: turns.timedOut, why: "It took too long." },
    { count: turns.lost, why: "It heard you but could not work out an answer." },
  ];
  const why =
    failed > 0
      ? reasons.reduce((most, next) => (next.count > most.count ? next : most)).why
      : turns.ignored > 0
        ? "It took what you said as meant for somebody else."
        : null;
  const what =
    turns.answered > 0
      ? `The Director left ${failed} of the ${failed + turns.answered} things you said on ${call} without an answer.`
      : turns.worded >= LINES_NOT_ANSWERED && turns.unheard === 0
        ? `The Director heard you ${turns.worded} times on ${call} and never answered.`
        : `The Director did not answer what you said on ${call}.`;
  return {
    title: "Your Director Call Went Unanswered",
    body: [what, why, "Call again to try once more."].filter(Boolean).join(" "),
  };
};

/** The smallest time that at least this share of the replies stayed within. */
const percentile = (times: ReadonlyArray<number>, share: number): number | null => {
  const sorted = [...times].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] ?? null;
};
const timing = (times: ReadonlyArray<number>) => ({
  middleMs: percentile(times, 0.5),
  p95Ms: percentile(times, 0.95),
});

export const finishTally = (
  tally: CallTally,
  call: Pick<CallRecord, "callId" | "closed"> & {
    readonly startedAt: number;
    readonly endedAt: number;
    readonly keepWords: boolean;
  },
): CallRecord => ({
  callId: call.callId,
  startedAt: DateTime.formatIso(DateTime.makeUnsafe(call.startedAt)),
  endedAt: DateTime.formatIso(DateTime.makeUnsafe(call.endedAt)),
  closed: call.closed,
  replies: tally.replies,
  interruptions: tally.interruptions,
  firstSound: { ...timing(tally.firstSound), timesMs: [...tally.firstSound] },
  replyStart: { ...timing(tally.replyStart), timesMs: [...tally.replyStart] },
  missed: tally.missed,
  missedQuestions: call.keepWords ? [...tally.missedQuestions] : [],
  turns: { ...tally.turns },
  soundStarted: {
    greetingMs: tally.soundStarted.greetingMs,
    repliesMs: [...tally.soundStarted.repliesMs],
  },
});

const within = (value: number | null, target: number) => (value === null ? null : value <= target);

/** The last 7 days in numbers alone. A target is `null` until some reply was timed. */
export const summarizeWeek = (records: ReadonlyArray<CallRecord>, now: number) => {
  const from = now - SUMMARY_DAYS * DAY_MS;
  const calls = records.filter((record) => {
    const endedAt = Date.parse(record.endedAt);
    return endedAt > from && endedAt <= now;
  });
  const total = (count: (record: CallRecord) => number) =>
    calls.reduce((sum, record) => sum + count(record), 0);
  const firstSound = timing(calls.flatMap((record) => record.firstSound.timesMs));
  const replyStart = timing(calls.flatMap((record) => record.replyStart.timesMs));
  return {
    version: 1,
    updatedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    from: DateTime.formatIso(DateTime.makeUnsafe(from)),
    days: SUMMARY_DAYS,
    calls: calls.length,
    replies: total((record) => record.replies),
    timedReplies: total((record) => record.replyStart.timesMs.length),
    interruptions: total((record) => record.interruptions),
    firstSound: {
      ...firstSound,
      targetMiddleMs: FIRST_SOUND_TARGET_MS,
      middleMet: within(firstSound.middleMs, FIRST_SOUND_TARGET_MS),
    },
    replyStart: {
      ...replyStart,
      targetMiddleMs: REPLY_MIDDLE_TARGET_MS,
      targetP95Ms: REPLY_P95_TARGET_MS,
      middleMet: within(replyStart.middleMs, REPLY_MIDDLE_TARGET_MS),
      p95Met: within(replyStart.p95Ms, REPLY_P95_TARGET_MS),
    },
    missedQuestions: total((record) => record.missed),
    turns: {
      answered: total((record) => record.turns?.answered ?? 0),
      ignored: total((record) => record.turns?.ignored ?? 0),
      noReplyDue: total((record) => record.turns?.noReplyDue ?? 0),
      lost: total((record) => record.turns?.lost ?? 0),
      refused: total((record) => record.turns?.refused ?? 0),
      timedOut: total((record) => record.turns?.timedOut ?? 0),
      unheard: total((record) => record.turns?.unheard ?? 0),
      heardNothing: total((record) => record.turns?.heardNothing ?? 0),
    },
  };
};

const encodeSummary = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** A saved call, as a request to forget sees it. */
export interface SavedCall {
  readonly callId: string;
  readonly startedAt: number;
  readonly endedAt: number;
  /** No saved call ended later. */
  readonly newest: boolean;
}

/** Private notes on how calls performed: one line per call, and a summary of the last week. */
export class VoiceCallQuality extends Context.Service<
  VoiceCallQuality,
  {
    /** What is counted for a call from its start, where its hearing requests can find it. */
    readonly open: (callId: string) => Effect.Effect<CallTally>;
    /** The call hung up. Whatever was still listening by then was never heard. */
    readonly close: (callId: string) => Effect.Effect<void>;
    /**
     * Counts speech that a request sends to be heard, by whether it was. Clients that do not name
     * their call count for the one open call, and for none while there are several. Null is speech
     * that belongs to no call.
     */
    readonly hearing: (callId: string | null | undefined) => <
      A extends { readonly text: string; readonly speaker?: string | undefined },
      R,
    >(
      request: Effect.Effect<A, VoiceConversationError, R>,
      /** Whether this is all of what was said, and not a guess at it during a pause. */
      whole: boolean,
    ) => Effect.Effect<A, VoiceConversationError, R>;
    /** Counts a turn that something other than the Director answered. */
    readonly answering: (
      callId: string,
      words: string,
    ) => <E, R>(
      work: Effect.Effect<VoiceDirectorReply, E, R>,
    ) => Effect.Effect<VoiceDirectorReply, E, R>;
    readonly soundStarted: (sound: VoiceSoundStarted) => Effect.Effect<void>;
    /** How many calls are going on now. One nobody has used for ten minutes does not count. */
    readonly openCalls: Effect.Effect<number>;
    /** A call is going on now. */
    readonly inCall: Effect.Effect<boolean>;
    /** Completes as soon as somebody starts or uses a call. */
    readonly callUsed: Effect.Effect<void>;
    /**
     * Saves calls that went quiet without hanging up, and tells the person when one let them down.
     * They stay open for whoever comes back: the call is then saved again in place of this, and
     * nobody is told about it twice.
     */
    readonly saveQuiet: Effect.Effect<void>;
    /**
     * Never fails: a call matters more than the record of it. Asks for it once it can be written,
     * and tells the person when the call let them down.
     */
    readonly save: (record: () => CallRecord) => Effect.Effect<void>;
    /**
     * Removes the words of the saved questions that `forgets` picks; they stay counted. False when
     * some may still be there.
     */
    readonly erase: (
      forgets: (call: SavedCall, question: string) => boolean,
    ) => Effect.Effect<boolean>;
  }
>()("t3/voice/voiceCallQuality") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const alerts = yield* DirectorHealthPush.DirectorHealthPush;
  const folder = path.join((yield* ServerConfig).stateDir, FOLDER);
  // Two calls can end together, or one while another asks to forget, and all rewrite a file.
  const writing = yield* Semaphore.make(1);
  /** The last days' calls without any words, read from the files once. */
  let recent: ReadonlyArray<CallRecord> | null = null;

  const calls = new Map<
    string,
    { readonly tally: CallTally; readonly startedAt: number; seenAt: number; saved: boolean }
  >();
  const waiting = new Set<() => void>();
  /** Calls whose person was told while they were still open. */
  const told = new Set<string>();
  /** The month that holds the record of a call saved while it was still open. */
  const early = new Map<string, string>();
  const goingOn = (now: number) =>
    [...calls.values()].filter(({ seenAt }) => now - seenAt < CALL_QUIET_MS);
  const tallyFor = (callId: string | null | undefined, now: number) => {
    if (callId === null) return undefined;
    if (callId !== undefined) {
      const tally = calls.get(callId)?.tally;
      tally?.used(now);
      return tally;
    }
    // It may not be this call's at all, so it does not keep the call going.
    const open = goingOn(now);
    return open.length === 1 ? open[0]!.tally : undefined;
  };

  const open = (callId: string) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const tally = openTally((at) => {
        call.seenAt = at;
        call.saved = false;
        for (const noticed of waiting) noticed();
      });
      const call = { tally, startedAt: now, seenAt: now, saved: false };
      calls.set(callId, call);
      tally.used(now);
      return tally;
    });
  const close = (callId: string) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      const tally = calls.get(callId)?.tally;
      calls.delete(callId);
      if (!tally) return;
      for (const { startedAt } of tally.hearing.running)
        if (now - startedAt >= HEARING_GAVE_UP_MS) noteUnheard(tally, startedAt, now);
      tally.hearing.running.clear();
    });

  const hearing: VoiceCallQuality["Service"]["hearing"] = (callId) => (request, whole) =>
    Effect.flatMap(Clock.currentTimeMillis, (startedAt) => {
      const tally = tallyFor(callId, startedAt);
      if (!tally) return request;
      const running = { startedAt };
      tally.hearing.running.add(running);
      return request.pipe(
        Effect.onExit((exit) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) =>
            counting(() => {
              // The call hung up first, and counted this then.
              if (!tally.hearing.running.delete(running)) return;
              if (Exit.isSuccess(exit)) {
                noteHeard(tally, startedAt, SAME_SPEECH_RETRY_MS);
                if (!whole || exit.value.text.trim()) return;
                tally.turns[exit.value.speaker === "other" ? "noReplyDue" : "heardNothing"]++;
                return;
              }
              const failed = Option.getOrUndefined(Exit.findErrorOption(exit));
              if (failed ? failed.reason === "provider" : now - startedAt >= HEARING_GAVE_UP_MS)
                noteUnheard(tally, startedAt, now);
            }),
          ),
        ),
      );
    });

  const answering: VoiceCallQuality["Service"]["answering"] = (callId, words) => (work) => {
    const turn = spokenTurn({
      tally: () => calls.get(callId)?.tally,
      words,
      streamed: false,
      said: () => false,
      gone: () => false,
    });
    return turn.arriving(turn.answering(work));
  };

  const soundStarted = ({ callId, kind, firstAudioMs }: VoiceSoundStarted) =>
    Effect.suspend(() => {
      const sound = calls.get(callId)?.tally.soundStarted;
      if (!sound) return Effect.void;
      const ms = Math.round(firstAudioMs);
      if (kind === "greeting") sound.greetingMs ??= ms;
      else if (sound.repliesMs.length < MAX_TIMES) sound.repliesMs.push(ms);
      return Effect.logInfo("Voice Director sound started", { callId, kind, firstAudioMs: ms });
    });

  const openCalls = Effect.map(Clock.currentTimeMillis, (now) => goingOn(now).length);
  const inCall = Effect.map(openCalls, (open) => open > 0);
  const callUsed = Effect.callback<void>((resume) => {
    const noticed = () => resume(Effect.void);
    waiting.add(noticed);
    return Effect.sync(() => waiting.delete(noticed));
  });

  const tell = ({ callId, turns, closed }: CallRecord) =>
    Effect.suspend(() => {
      const alert = turns && !told.has(callId) && letDown(turns, closed);
      if (calls.has(callId)) {
        if (alert) told.add(callId);
      } else told.delete(callId);
      if (!alert) return Effect.void;
      return alerts.raise({
        key: `voice-call:${callId}`,
        source: "voice",
        over: true,
        // Whoever knows that calls do not work needs no alert for each of them.
        unless: "voice-check",
        ...alert,
      });
    });

  const monthOf = (at: DateTime.DateTime) => DateTime.formatIso(at).slice(0, 7);
  const monthFile = (month: string) => path.join(folder, `${month}.jsonl`);

  /** Private from its first byte, and never half written. */
  const replaceFile = Effect.fnUntraced(function* (file: string, contents: string) {
    const draft = `${file}.tmp`;
    yield* fs.remove(draft, { force: true });
    yield* fs.writeFileString(draft, contents, { flag: "wx", mode: 0o600 });
    yield* fs.rename(draft, file);
  });

  const readMonth = Effect.fnUntraced(function* (month: string) {
    const file = monthFile(month);
    if (!(yield* fs.exists(file))) return [];
    // A line cut short by a crash is skipped, not the month.
    return (yield* fs.readFileString(file))
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => ({ line, record: Option.getOrNull(decodeLine(line)) }));
  });

  const append = Effect.fnUntraced(function* (record: CallRecord) {
    const file = monthFile(record.endedAt.slice(0, 7));
    const line = `${yield* encodeLine(record)}\n`;
    const size = (yield* fs.exists(file)) ? Number((yield* fs.stat(file)).size) : 0;
    if (size + Buffer.byteLength(line) > MAX_MONTH_BYTES)
      return yield* Effect.logWarning("this month's voice call records are full");
    yield* fs.writeFileString(file, line, { flag: "a", mode: 0o600 });
    yield* fs.chmod(file, 0o600);
    if (recent) recent = [...recent, { ...record, missedQuestions: [] }];
  });

  /** Takes back what was saved of a call before it was used again. */
  const dropEarly = Effect.fnUntraced(function* (callId: string) {
    const month = early.get(callId);
    if (month === undefined) return;
    const kept = (yield* readMonth(month)).filter(({ record }) => record?.callId !== callId);
    yield* replaceFile(monthFile(month), kept.map(({ line }) => `${line}\n`).join(""));
    early.delete(callId);
    recent = recent && recent.filter((call) => call.callId !== callId);
  });

  const prune = Effect.fnUntraced(function* (now: DateTime.DateTime) {
    const oldest = monthOf(DateTime.subtract(now, { months: KEEP_MONTHS }));
    for (const name of yield* fs.readDirectory(folder)) {
      const month = MONTH_FILE.exec(name)?.[1];
      // Only one write runs at a time, so a draft seen here was left behind by a crash.
      if ((month !== undefined && month < oldest) || MONTH_DRAFT.test(name))
        yield* fs.remove(path.join(folder, name));
    }
  });

  const rewriteSummary = Effect.fnUntraced(function* (now: DateTime.DateTime) {
    const start = DateTime.subtract(now, { days: SUMMARY_DAYS });
    const known =
      recent ??
      (yield* Effect.forEach(new Set([monthOf(start), monthOf(now)]), readMonth))
        .flat()
        .flatMap(({ record }) => (record ? [{ ...record, missedQuestions: [] }] : []));
    recent = known.filter((call) => Date.parse(call.endedAt) > DateTime.toEpochMillis(start));
    const summary = summarizeWeek(recent, DateTime.toEpochMillis(now));
    yield* replaceFile(path.join(folder, SUMMARY_FILE), yield* encodeSummary(summary));
  });

  const erase = (forgets: (call: SavedCall, question: string) => boolean) =>
    writing
      .withPermit(
        Effect.gen(function* () {
          if (!(yield* fs.exists(folder))) return;
          const names = yield* fs.readDirectory(folder);
          // A draft that a crash left behind holds words as well.
          for (const name of names)
            if (name.endsWith(".jsonl.tmp")) yield* fs.remove(path.join(folder, name));
          const months = yield* Effect.forEach(
            names.flatMap((name) => MONTH_FILE.exec(name)?.[1] ?? []),
            (month) => Effect.map(readMonth(month), (lines) => ({ month, lines })),
          );
          const newest = months
            .flatMap(({ lines }) =>
              // One that is still open has not ended, and holds no words here yet.
              lines.flatMap(({ record }) =>
                record && !calls.has(record.callId) ? record.endedAt : [],
              ),
            )
            .reduce((latest, endedAt) => (endedAt > latest ? endedAt : latest), "");
          for (const { month, lines } of months) {
            let changed = false;
            const kept: string[] = [];
            for (const { line, record } of lines) {
              const call = record && {
                callId: record.callId,
                startedAt: Date.parse(record.startedAt),
                endedAt: Date.parse(record.endedAt),
                newest: record.endedAt === newest,
              };
              const missedQuestions = record?.missedQuestions.filter(
                (text) => !forgets(call!, text),
              );
              if (record && missedQuestions?.length === record.missedQuestions.length) {
                kept.push(line);
                continue;
              }
              changed = true;
              // A line that cannot be read may hold any words, so it goes as a whole.
              if (record)
                kept.push(yield* encodeLine({ ...record, missedQuestions: missedQuestions ?? [] }));
            }
            // Whoever stops waiting must not leave a rename behind that undoes the next save.
            if (changed)
              yield* Effect.uninterruptible(
                replaceFile(monthFile(month), kept.map((line) => `${line}\n`).join("")),
              );
          }
        }),
      )
      .pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("words of missed questions could not be erased", cause).pipe(
            Effect.as(false),
          ),
        ),
      );

  /** Null when there is nothing to save after all. */
  const store = (finished: () => CallRecord | null) => {
    let record: CallRecord | null | undefined;
    return writing
      .withPermit(
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 });
          yield* fs.chmod(folder, 0o700);
          // Only now, so what was forgotten while this waited is not in it.
          record = finished();
          if (record === null) return;
          const { callId, endedAt } = record;
          yield* Effect.uninterruptible(dropEarly(callId).pipe(Effect.andThen(append(record))));
          if (calls.has(callId)) early.set(callId, endedAt.slice(0, 7));
          yield* rewriteSummary(now);
          yield* prune(now);
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("a voice call's record could not be saved", cause),
        ),
        // A call that went wrong is told even when the disk is full.
        Effect.andThen(
          Effect.suspend(() => {
            const call = record === undefined ? finished() : record;
            return call ? tell(call) : Effect.void;
          }),
        ),
      );
  };

  const saveQuiet = Effect.flatMap(Clock.currentTimeMillis, (now) =>
    Effect.forEach(
      [...calls].filter(([, { seenAt, saved }]) => !saved && now - seenAt >= CALL_QUIET_MS),
      ([callId, call]) =>
        store(() => {
          // It hung up while this waited, and is saved for that.
          if (calls.get(callId) !== call) return null;
          call.saved = true;
          return finishTally(call.tally, {
            callId,
            startedAt: call.startedAt,
            endedAt: call.seenAt,
            closed: "idle",
            // They wait for the end of the call, where a request to forget still finds them.
            keepWords: false,
          });
        }),
      { discard: true },
    ),
  );

  return VoiceCallQuality.of({
    open,
    close,
    hearing,
    answering,
    soundStarted,
    openCalls,
    inCall,
    callUsed,
    saveQuiet,
    save: store,
    erase,
  });
});

export const layer = Layer.effect(VoiceCallQuality, make);
