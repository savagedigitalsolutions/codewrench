import {
  VoiceConversationError,
  type VoiceDirectorReply,
  type VoiceDirectorStreamEvent,
  type VoiceDirectorStreamInput,
} from "@t3tools/contracts";
import { heardText, splitSentences, takeSentences } from "@t3tools/shared/spokenTurn";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as DirectorStore from "../director/DirectorStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  isReport,
  reportAndQuestion,
  sentenceKeepsFacts,
  unsaidSentences,
} from "./directorWording.ts";
import { createLeadingSilenceTrim } from "./leadingSilence.ts";
import { encodePcm16ToWav } from "./localVoice.ts";
import * as VoiceConversation from "./VoiceConversation.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";
import { asSpokenTurn } from "./voiceTurnDeadline.ts";

/** How long a reworded reply may keep the person waiting before the fixed sentence is said. */
const WORDING_START = "900 millis";
/**
 * How long after the person's last sound a phrase that holds their attention is asked for. With the
 * time a voice needs to make it, they hear it after about one and a half seconds.
 */
const HOLD_AFTER_MS = 1_300;
/** An answer that is nearly there comes without it, however late the words arrived. */
const HOLD_AFTER_ARRIVAL_MS = 400;
/** How long a new turn waits for the one it interrupted to put its own record right. */
const SETTLE_WAIT = "2 seconds";
/** A voice that has not made a sound by now is treated as down for the rest of the reply. */
const FIRST_AUDIO_WAIT = "4 seconds";
/** Over a minute of 48 kHz sound for one sentence is a fault, not speech. */
const MAX_SENTENCE_BYTES = 6 * 1024 * 1024;
const MAX_WAITING_EVENTS = 256;
/** A listener that takes nothing for this long is gone, whatever its connection says. */
const STALLED_LISTENER = "20 seconds";
const ACKNOWLEDGEMENTS = [
  "Let me look.",
  "One second.",
  "Checking now.",
  "Let me see.",
  "Give me a moment.",
] as const;

type Event = VoiceDirectorStreamEvent;
interface ActiveTurn {
  readonly gone: Deferred.Deferred<void>;
  readonly settled: Deferred.Deferred<void>;
  /** Tells the call what was heard of this turn. Does something the first time only. */
  report?: Effect.Effect<void>;
}
interface Line {
  readonly text: string;
  readonly filler: boolean;
}

export class VoiceDirectorStream extends Context.Service<
  VoiceDirectorStream,
  {
    /**
     * One Director turn, said as it is produced. Closing the stream, or starting another turn on
     * the same call, stops the talking but never a board change that was already being made.
     * `answered` is a reply the Director had no part in, said in its place. `once` gets the work of
     * answering, and may give the answer that the same turn got before instead of doing it. The
     * time a spoken turn has counts from `arrivedAt`, or from now.
     */
    readonly turn: (
      input: VoiceDirectorStreamInput,
      answered?: Effect.Effect<VoiceDirectorReply, VoiceConversationError>,
      once?: (
        work: Effect.Effect<VoiceDirectorReply, VoiceConversationError>,
      ) => Effect.Effect<VoiceDirectorReply, VoiceConversationError>,
      arrivedAt?: number,
    ) => Stream.Stream<Event>;
  }
>()("t3/voice/VoiceDirectorStream") {}

const make = Effect.gen(function* () {
  const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
  const voice = yield* VoiceConversation.VoiceConversation;
  const settings = yield* ServerSettingsService;
  const store = yield* DirectorStore.DirectorStore;
  const llm = Option.getOrUndefined(yield* Effect.serviceOption(VoiceDirectorLlm.VoiceDirectorLlm));
  const crypto = yield* Crypto.Crypto;
  const scope = yield* Effect.scope;
  const active = new Map<string, ActiveTurn>();
  let lastAcknowledgement = -1;

  const nextAcknowledgement = (now: number) => {
    // Any other phrase than the last one, so the same words never come twice running.
    const step = 1 + (now % (ACKNOWLEDGEMENTS.length - 1));
    lastAcknowledgement =
      (lastAcknowledgement + step + ACKNOWLEDGEMENTS.length) % ACKNOWLEDGEMENTS.length;
    return ACKNOWLEDGEMENTS[lastAcknowledgement]!;
  };

  const knownNames = store.board.pipe(
    Effect.map((board) => board.items.map((item) => item.title)),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );

  const run = (
    input: VoiceDirectorStreamInput,
    turn: ActiveTurn,
    events: Queue.Queue<Event, Cause.Done>,
    startedAt: number,
    /** What is about to be said, in order. Anything in it is the start of the answer. */
    queued: string[],
    /** Set while the natural voice is on: the name this whole reply is spoken under. */
    natural: string | undefined,
    answered: Effect.Effect<VoiceDirectorReply, VoiceConversationError> | undefined,
    once: NonNullable<Parameters<VoiceDirectorStream["Service"]["turn"]>[2]>,
  ) =>
    Effect.gen(function* () {
      const lines = yield* Queue.make<Line, "end">();
      const send = (event: Event) =>
        Queue.offer(events, event).pipe(
          Effect.raceFirst(gone),
          Effect.timeoutOrElse({
            duration: STALLED_LISTENER,
            orElse: () => Deferred.succeed(turn.gone, undefined),
          }),
          Effect.asVoid,
        );
      const isGone = () => Deferred.isDoneUnsafe(turn.gone);
      const gone = Deferred.await(turn.gone);
      const sent: string[] = [];
      /** The part of `sent` that had sound, or all of it when the turn has none. */
      const voiced: string[] = [];
      let voiceFailed = false;
      let playedUntil = 0;
      let acknowledged = false;
      /** The answer has begun, or there will be none, so a phrase leading up to it is too late. */
      const tooLateToHold = yield* Deferred.make<void>();
      let worded = false;
      let firstTextAt: number | undefined;
      let firstAudioAt: number | undefined;
      const beforeRequest = input.timing?.requestSentMs;
      const timed = new Set<"firstSound" | "replyStart">();
      /** Told as it happens: whoever hangs up during the reply still waited this long for it. */
      const noteTime = (kind: "firstSound" | "replyStart", now: number) => {
        // Without the client's part nobody knows when the person stopped speaking.
        if (timed.has(kind) || beforeRequest === undefined || input.turn.action !== "utterance")
          return;
        timed.add(kind);
        tools.noteTime?.(input.turn.callId, kind, beforeRequest + now - startedAt);
      };

      /** Whatever it says, fixed words too, the microphone may bring back. */
      const mayComeBack = (text: string) =>
        tools.noteSaying?.(input.turn.callId, text) ?? Effect.void;
      let lineCount = 0;
      const speakLine = (line: Line) =>
        Effect.gen(function* () {
          if (isGone() || (line.filler && Deferred.isDoneUnsafe(tooLateToHold))) return;
          let index = -1;
          const announce = Effect.suspend(() => {
            if (index >= 0) return Effect.void;
            index = lineCount++;
            const sentence = send({
              type: "sentence",
              index,
              text: line.text,
              filler: line.filler,
            });
            if (!line.filler) return sentence;
            acknowledged = true;
            return mayComeBack(line.text).pipe(Effect.andThen(sentence));
          });
          if (!line.filler) {
            sent.push(line.text);
            firstTextAt ??= yield* Clock.currentTimeMillis;
          }
          const speech = input.speech;
          // A phrase that only fills a wait is worth nothing without its sound, so it is told when
          // that is there.
          if (!line.filler || !speech) yield* announce;
          if (!speech) {
            if (!line.filler) voiced.push(line.text);
            return;
          }
          let pieces = 0;
          let audioMs = 0;
          let received = 0;
          let late = false;
          let refused = false;
          const held: Uint8Array[] = [];
          let heldRate = 0;
          // Between sentences the silence is a breath; before the first sound it is only a wait.
          const trim =
            (yield* Clock.currentTimeMillis) >= playedUntil ? createLeadingSilenceTrim() : null;
          const forward = (
            pcm: Uint8Array,
            sampleRate: number,
            mimeType: "audio/pcm" | "audio/wav",
          ) =>
            Effect.gen(function* () {
              if (line.filler && index < 0) {
                if (pcm.length === 0 || Deferred.isDoneUnsafe(tooLateToHold)) return;
                yield* announce;
              }
              const now = yield* Clock.currentTimeMillis;
              if (!line.filler) {
                if (pcm.length > 0) {
                  noteTime("firstSound", now);
                  noteTime("replyStart", now);
                }
                firstAudioAt ??= now;
                if (!pieces) voiced.push(line.text);
              }
              pieces++;
              const pieceMs = (pcm.length / 2 / sampleRate) * 1000;
              audioMs += pieceMs;
              playedUntil = Math.max(playedUntil, now) + pieceMs;
              const bytes = mimeType === "audio/wav" ? encodePcm16ToWav(pcm, sampleRate) : pcm;
              yield* send({
                type: "audio",
                index,
                audioBase64: Buffer.from(bytes).toString("base64"),
                sampleRate,
                mimeType,
              });
            });
          /** The answer came before this phrase made a sound. One that has begun is said whole. */
          const overtaken = Deferred.await(tooLateToHold).pipe(
            Effect.andThen(
              Effect.suspend(() => (index < 0 ? Effect.succeed(false) : Effect.never)),
            ),
          );
          const synthesize = Effect.suspend(() => {
            held.length = 0;
            received = 0;
            const silence = Effect.sleep(
              natural ? VoiceConversation.NATURAL_SPEECH_WAIT : FIRST_AUDIO_WAIT,
            ).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  if (received) return Effect.never;
                  late = true;
                  return Effect.succeed(false);
                }),
              ),
            );
            return voice
              .streamSpeech({
                text: line.text,
                voice: speech.voice,
                speed: speech.speed,
                reply: natural,
              })
              .pipe(
                Stream.runForEach(({ pcm, sampleRate }) => {
                  received += pcm.length;
                  if (received > MAX_SENTENCE_BYTES) return Effect.fail("too_long" as const);
                  const sound = trim ? trim(pcm, sampleRate) : pcm;
                  if (speech.format === "pcm") return forward(sound, sampleRate, "audio/pcm");
                  held.push(sound);
                  heldRate = sampleRate;
                  return Effect.void;
                }),
                Effect.timeout("25 seconds"),
                Effect.map(() => received > 0),
                Effect.catch((error) => {
                  refused =
                    natural !== undefined &&
                    typeof error === "object" &&
                    error._tag === "VoiceConversationError" &&
                    error.reason !== "provider";
                  return Effect.succeed(false);
                }),
                Effect.raceFirst(silence),
                line.filler ? Effect.raceFirst(overtaken) : (made) => made,
              );
          });
          // One voice per reply: once a sentence is lost the rest is on screen, or the device's.
          let ok = !voiceFailed && (yield* synthesize);
          if (line.filler && index < 0 && Deferred.isDoneUnsafe(tooLateToHold)) return;
          // Repeating a sentence that already started would be heard as a stutter.
          // The natural voice has already tried its own second voice by the time it fails.
          if (!ok && !natural && !voiceFailed && !late && received === 0) ok = yield* synthesize;
          if (ok && held.length) yield* forward(Buffer.concat(held), heldRate, "audio/wav");
          if (!ok && (!line.filler || natural)) {
            voiceFailed = true;
            if (pieces && !line.filler) {
              const part = [{ text: line.text, playedMs: audioMs, audioMs, complete: false }];
              voiced.splice(-1, 1, heardText(part));
            }
          }
          if (index >= 0)
            yield* send({ type: "spoken", index, spoken: ok, ...(refused ? { refused } : {}) });
        }).pipe(Effect.raceFirst(gone), Effect.asVoid);

      const speaker = yield* Effect.gen(function* () {
        for (;;) yield* speakLine(yield* Queue.take(lines));
      }).pipe(
        Effect.catch(() => Effect.void),
        Effect.forkChild,
      );

      const say = (text: string) =>
        Effect.suspend(() => {
          if (isGone()) return Effect.void;
          queued.push(text);
          return Deferred.succeed(tooLateToHold, undefined).pipe(
            Effect.andThen(mayComeBack(text)),
            Effect.andThen(Queue.offer(lines, { text, filler: false })),
            Effect.asVoid,
          );
        });
      const said = () => queued.join(" ");

      const { speechMs, requestSentMs } = input.timing ?? {};
      const endedAt = requestSentMs === undefined ? undefined : startedAt - requestSentMs;
      let expected = false;
      const turnScope = yield* Effect.scope;
      const live: VoiceDirectorTools.LiveReply = {
        spoken:
          endedAt === undefined
            ? undefined
            : { from: speechMs === undefined ? undefined : endedAt - speechMs, to: endedAt },
        say,
        said: () => voiced.join(" "),
        gone,
        isGone,
        acknowledged: () => acknowledged,
        expectReply: Effect.suspend(() => {
          if (expected) return Effect.void;
          expected = true;
          return Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const at = Math.max(
              now + HOLD_AFTER_ARRIVAL_MS,
              (endedAt ?? startedAt) + HOLD_AFTER_MS,
            );
            yield* Effect.sleep(at - now);
            if (Deferred.isDoneUnsafe(tooLateToHold) || isGone()) return;
            yield* Queue.offer(lines, { text: nextAcknowledgement(at), filler: true });
          }).pipe(Effect.forkIn(turnScope), Effect.asVoid);
        }),
      };

      /** Says a report in fresh words, or in its own when those are late or say something else. */
      const sayReport = (speech: string) =>
        Effect.gen(function* () {
          const { report, question } = reportAndQuestion(speech);
          if (report && llm?.word) {
            const names = yield* knownNames;
            const started = yield* Deferred.make<void>();
            let waiting = "";
            let words = 0;
            const release = (sentence: string): Effect.Effect<void, "unfaithful"> =>
              Effect.suspend(() => {
                words += sentence.length;
                if (
                  words > report.length * 1.6 + 60 ||
                  !sentenceKeepsFacts(sentence, report, names)
                )
                  return Effect.fail("unfaithful" as const);
                worded = true;
                return say(sentence).pipe(Effect.andThen(Deferred.succeed(started, undefined)));
              });
            const stopped = yield* Deferred.make<void>();
            const wording = llm
              .word({ said: input.turn.text ?? "", report }, (piece) => {
                const taken = takeSentences(waiting + piece);
                waiting = taken.rest;
                return Effect.forEach(taken.sentences, release, { discard: true }).pipe(
                  Effect.catch(() =>
                    Deferred.succeed(stopped, undefined).pipe(Effect.andThen(Effect.never)),
                  ),
                );
              })
              .pipe(
                Effect.flatMap((complete) =>
                  complete
                    ? Effect.forEach(splitSentences(waiting), release, { discard: true })
                    : Effect.void,
                ),
                Effect.ignore,
              );
            const late = Effect.sleep(WORDING_START).pipe(
              Effect.andThen(Effect.suspend(() => (queued.length ? Effect.never : Effect.void))),
            );
            yield* wording.pipe(
              Effect.raceFirst(Deferred.await(stopped)),
              Effect.raceFirst(late),
              Effect.raceFirst(gone),
            );
            yield* Effect.forEach(unsaidSentences(said(), report, names), say, { discard: true });
          } else {
            yield* Effect.forEach(splitSentences(report), say, { discard: true });
          }
          yield* Effect.forEach(splitSentences(question), say, { discard: true });
        });

      const sayRest = (reply: VoiceDirectorReply) => {
        if (!reply.speech) return Effect.void;
        const already = said();
        if (already && reply.speech.startsWith(already))
          return Effect.forEach(splitSentences(reply.speech.slice(already.length)), say, {
            discard: true,
          });
        // What was said already is not said again, but a question to confirm is always asked whole.
        if (already && !reply.pending)
          return Effect.forEach(
            splitSentences(reply.speech).filter((sentence) => !queued.includes(sentence)),
            say,
            { discard: true },
          );
        const greeting = input.turn.action === "start" && reply.tool === null;
        return isReport(greeting ? { ...reply, tool: "call_greeting" } : reply)
          ? sayReport(reply.speech)
          : Effect.forEach(splitSentences(reply.speech), say, { discard: true });
      };

      const reply = yield* answered ?? once(tools.turn(input.turn, live));
      const decidedAt = yield* Clock.currentTimeMillis;
      if (!reply.speech) yield* Deferred.succeed(tooLateToHold, undefined);
      let reported = false;
      turn.report = Effect.gen(function* () {
        if (reported) return;
        reported = true;
        const now = yield* Clock.currentTimeMillis;
        // Without sound from here the device may be reading, and only the estimate covers that.
        tools.notePlayed?.(
          input.turn.callId,
          playedUntil > 0 && !voiceFailed ? Math.max(now, playedUntil) : null,
          isGone() ? now : null,
        );
        // What the call remembers as the Director's last reply is still the one before.
        if (!reply.speech || answered) return;
        tools.noteSpoken?.(
          input.turn.callId,
          voiced.filter(Boolean).join(" "),
          isGone() || voiceFailed,
          isGone() ? now : Math.max(now, playedUntil),
          sent.join(" "),
        );
      });
      yield* send({ type: "reply", reply });
      yield* sayRest(reply);
      yield* Queue.fail(lines, "end");
      yield* Fiber.await(speaker);
      const cutOff = isGone();
      yield* turn.report;
      yield* send({ type: "done" });

      const before = input.timing?.requestSentMs ?? 0;
      const since = (at: number | undefined) =>
        at === undefined ? null : Math.round(before + at - startedAt);
      yield* Effect.logInfo("Voice Director turn timing", {
        action: input.turn.action,
        tool: reply.tool,
        fromSpeechEnd: input.timing !== undefined,
        transcriptReadyMs: input.timing?.transcriptReadyMs ?? null,
        requestSentMs: input.timing?.requestSentMs ?? null,
        decidedMs: since(decidedAt),
        firstTextMs: since(firstTextAt),
        firstAudioMs: since(firstAudioAt),
        acknowledged,
        worded,
        cutOff,
        voiceFailed,
      });
    }).pipe(Effect.scoped);

  const turn: VoiceDirectorStream["Service"]["turn"] = (
    input,
    answered,
    once = (work) => work,
    arrivedAt,
  ) =>
    Stream.callback<Event>(
      (queue) =>
        Effect.gen(function* () {
          const { callId } = input.turn;
          const startedAt = yield* Clock.currentTimeMillis;
          const mine: ActiveTurn = {
            gone: yield* Deferred.make<void>(),
            settled: yield* Deferred.make<void>(),
          };
          const previous = active.get(callId);
          active.set(callId, mine);
          yield* Effect.addFinalizer(() => Deferred.succeed(mine.gone, undefined));
          // The turn outlives its listener: hanging up must not leave a board change half made.
          yield* Effect.gen(function* () {
            if (previous) {
              // A proxy can hide that the last request was dropped, so a new turn also ends it.
              yield* Deferred.succeed(previous.gone, undefined);
              yield* Deferred.await(previous.settled).pipe(Effect.timeoutOption(SETTLE_WAIT));
              // One that is still winding down is recorded now, so it can't change this turn later.
              if (previous.report) yield* previous.report;
            }
            const { director2 } = yield* settings.getSettings.pipe(
              Effect.mapError(() => new VoiceConversationError({ reason: "storage" })),
            );
            if (!director2.voiceDirectorConversation)
              return yield* new VoiceConversationError({ reason: "disabled" });
            const natural = director2.voiceDirectorNaturalVoice
              ? yield* crypto.randomUUIDv4.pipe(Effect.orDie)
              : undefined;
            const queued: string[] = [];
            const work = run(input, mine, queue, startedAt, queued, natural, answered, once);
            yield* input.turn.action === "utterance"
              ? work.pipe(asSpokenTurn(arrivedAt ?? startedAt, () => queued.length > 0))
              : work;
          }).pipe(
            Effect.catchTag("VoiceConversationError", (error) =>
              Queue.offer(queue, { type: "failed", reason: error.reason }).pipe(
                Effect.raceFirst(Deferred.await(mine.gone)),
              ),
            ),
            Effect.ensuring(
              Effect.suspend(() => {
                if (active.get(callId) === mine) active.delete(callId);
                return Deferred.succeed(mine.settled, undefined).pipe(
                  Effect.andThen(Queue.end(queue)),
                );
              }),
            ),
            Effect.forkIn(scope),
          );
        }),
      { bufferSize: MAX_WAITING_EVENTS },
    );

  return VoiceDirectorStream.of({ turn });
});

export const layer = Layer.effect(VoiceDirectorStream, make);
