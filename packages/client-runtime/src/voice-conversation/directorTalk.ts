import {
  VoiceConversationError,
  type VoiceDirectorReply,
  type VoiceDirectorStreamEvent,
  type VoiceDirectorStreamInput,
  type VoiceDirectorTurn,
} from "@t3tools/contracts";

import { asksToStop } from "@t3tools/shared/spokenTurn";

import { keepTrying, type Try } from "./keepTrying.ts";
import { refusedForGood } from "./speechFailure.ts";

/** When the person stopped talking, and when their words were known, in epoch milliseconds. */
export interface SpeechTiming {
  /** When they began, where the device knows it. */
  readonly startedAt?: number | undefined;
  readonly endedAt: number;
  readonly transcriptAt: number;
  /** They were said while a reply could be heard. */
  readonly overReply?: boolean | undefined;
}

/** Speech that goes on this soon after a turn ended may be the rest of the same sentence. */
const GOES_ON_WITHIN_MS = 3000;
/** Longer than the server takes over any one step of an answer. */
const SILENT_STREAM_MS = 35_000;
const UNREACHABLE = "I could not reach the board just now. Please check the Agents tab.";

export interface TalkVoice {
  sentence(index: number, text: string, filler: boolean): void;
  audio(index: number, audioBase64: string, sampleRate: number): void;
  /** `refused` leaves the reply on screen, where the device would otherwise read it. */
  spoken(index: number, ok: boolean, refused?: boolean): void;
  /** `all` is true only when every word was played to its end; `heard` is what was. */
  finish(onComplete?: (all: boolean, heard: string) => void): void;
}

/** Shown when the Director heard words and left them alone (`reply.ignored`). */
export const NOT_ANSWERED = "Not answered. Start with “Director” if you meant me.";

/** Said by the device itself. The server never says it, so it can't pass for an answer there. */
export const SAY_AGAIN = "Sorry, I missed that. Once more, please.";
/** A cough or one stray word is shorter. */
const SAY_AGAIN_MS = 1_000;

/**
 * Words over a reply that can't be told from the reply itself are not acted on. A person who did say
 * something is asked to say it again, once. On a loudspeaker every reply can come back like this, so
 * it is not asked again until words said over a reply did get through.
 */
export function createSayAgain() {
  let asked = false;
  return {
    /** `ms` is how much voice there was. Not for a voice that is known to be someone else's. */
    dropped(ms: number) {
      if (asked || ms < SAY_AGAIN_MS) return false;
      asked = true;
      return true;
    },
    /** A reply answered what the person said. */
    answered({ overReply = false }: { readonly overReply?: boolean | undefined } = {}) {
      if (overReply) asked = false;
    },
  };
}

/** Everything a reply puts on screen, including what the voice leaves out. */
export const writtenReply = (reply: VoiceDirectorReply, speech = reply.speech) =>
  reply.unspoken ? `${speech}\n${reply.unspoken}` : speech;

/**
 * Tells of each reply of a call, in order, whether hearing it out is enough to answer the change
 * that waits: it has to hold the question itself. A server that names the question does so on those
 * replies only; an older one never does.
 */
export function createQuestionCheck() {
  let token: string | undefined;
  return (reply: Pick<VoiceDirectorReply, "pending" | "pendingToken">) => {
    token = reply.pending ? (reply.pendingToken ?? token) : undefined;
    return reply.pending && token === reply.pendingToken;
  };
}

export function personalizeOpening(speech: string, director: string, name?: string | null) {
  const first = name?.trim().split(/\s+/)[0];
  const prefix = "Hey, " + director + " here.";
  if (!first || !/^[\p{L}][\p{L}\p{M}'’-]{0,29}$/u.test(first) || !speech.startsWith(prefix))
    return speech;
  const rest = speech.slice(prefix.length).trim();
  return (
    "Hey " +
    first +
    ", " +
    (rest.startsWith("I") ? rest : rest.charAt(0).toLowerCase() + rest.slice(1))
  );
}

/** Goes with what the person says, so "at 3" means 3 where they are. Read each time: people travel. */
export const deviceTimeZone = (): { readonly timeZone?: string } => {
  const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
  return timeZone ? { timeZone } : {};
};

/**
 * Director turns that are heard while they are still being written. Talking over one stops it at
 * the server too, and the next turn says how much of it was heard.
 */
export function createDirectorTalk(options: {
  callId: string;
  /** The computer this runs on, when what is said may be done on it at once. */
  deviceId?: () => VoiceDirectorTurn["deviceId"];
  /** Rejecting with the error itself tells a dropped request from one that was refused. */
  request: (
    input: VoiceDirectorStreamInput & {
      signal: AbortSignal;
      onEvent: (event: VoiceDirectorStreamEvent) => void;
    },
  ) => Promise<{ readonly _tag: "Success" | "Failure" }>;
  /** Null when the call has no sound; the answer is then text only. */
  openVoice: (onCut: (heard: string) => void) => TalkVoice | null;
  speech: () => { voice: string; speed: number; format?: "pcm" | "wav" };
  /** The validated reply, before anything that depends on it is said. */
  onReply?: (reply: VoiceDirectorReply) => void;
  /** Text for the screen, once per turn: all of the answer, or what was heard before a cut. */
  onSaid: (text: string, reply: VoiceDirectorReply | null) => void;
  /** What the person heard, once playback is over. */
  onHeard: (text: string) => void;
  /** True while a dropped turn is being sent again, false once that is over. */
  onReconnecting?: (waiting: boolean) => void;
}) {
  let heardBefore: string | undefined;
  /** The last thing said aloud, while nothing of its reply has been heard. */
  let unanswered: { text: string; endedAt: number } | undefined;
  const holdsQuestion = createQuestionCheck();
  let stop: (() => void) | undefined;
  let callOff: (() => void) | undefined;

  return {
    /** Ends a turn that has no sound to interrupt. */
    stop: () => stop?.(),
    /**
     * Calls off what was just said: the server stops working on it, and what is said next does not go
     * on from it. A change that was already under way is told with the next answer.
     */
    cancel() {
      unanswered = undefined;
      callOff?.();
    },
    /**
     * Resolves with the complete, validated reply as soon as it is known, or null without one.
     * `readBack` runs only after every word of a reply that holds the question was delivered.
     */
    ask(
      text: string,
      timing: SpeechTiming | undefined,
      readBack: () => void,
      /**
       * The `pendingToken` of the question whose whole text is on screen, when its button gives the
       * answer. What was heard of it does not matter then.
       */
      {
        tapped,
        unheard,
        turnId,
      }: {
        tapped?: string | undefined;
        /** `text` stands in for a yes that was said before its question had been heard. */
        unheard?: boolean | undefined;
        /**
         * Names this turn, which lets it be sent again after a dropped connection. Only for a server
         * that says it runs a turn once (`voiceTurnRetry`).
         */
        turnId?: string | undefined;
      } = {},
    ) {
      const controller = new AbortController();
      const heard = tapped === undefined ? heardBefore : undefined;
      heardBefore = undefined;
      // "Stop" is neither the end of the last sentence nor the start of the next one.
      const spoken =
        tapped === undefined && !unheard && text.trim() && !asksToStop(text) ? timing : undefined;
      const continues =
        spoken?.startedAt !== undefined &&
        unanswered &&
        spoken.startedAt - unanswered.endedAt <= GOES_ON_WITHIN_MS
          ? unanswered.text
          : undefined;
      const piece = spoken ? { text, endedAt: spoken.endedAt } : undefined;
      unanswered = piece;
      /** Once any of the reply was heard, what is said next is a new turn. */
      const answered = () => {
        if (unanswered === piece) unanswered = undefined;
      };
      return new Promise<VoiceDirectorReply | null>((resolve) => {
        let reply: VoiceDirectorReply | null = null;
        let asksQuestion = false;
        let shown = false;
        let over = false;
        let finishing = false;
        let done = false;
        let voiceFailed = false;
        /** Every sentence that arrived, by its place in the reply. `ended` once its sound did. */
        const lines: { text: string; filler: boolean; ended: boolean }[] = [];
        const said = () => lines.filter(({ filler }) => !filler).map(({ text }) => text);
        /** Where this try's sentences start, and which of them an earlier try already gave. */
        let base = 0;
        let tries = 0;
        let failure: VoiceConversationError | undefined;
        const again = new Set<number>();
        let silence: ReturnType<typeof setTimeout> | undefined;
        /** A stream that stops without ending must not hold up the call. */
        const listen = () => {
          clearTimeout(silence);
          // @effect-diagnostics-next-line globalTimers:off - Runs in a view, outside an Effect runtime.
          silence = setTimeout(() => {
            finish();
            controller.abort();
          }, SILENT_STREAM_MS);
        };
        const show = (words: string) => {
          if (shown) return;
          shown = true;
          options.onSaid(reply ? writtenReply(reply, words) : words, reply);
        };
        const cut = (played: string) => {
          if (over) return;
          over = true;
          clearTimeout(silence);
          heardBefore = played;
          if (played) answered();
          controller.abort();
          if (played) options.onHeard(`${played}…`);
          show(played && `${played}…`);
          resolve(reply);
        };
        const voice = options.openVoice(cut);
        stop = () => {
          if (!voice) cut(said().join(" "));
        };
        // Whatever the voice was saying was cut off by the voice itself, with what was heard of it.
        callOff = () => cut(voice ? "" : said().join(" "));
        /** A sentence that broke off is said again whole, so what there was of it no longer counts. */
        const dropUnfinished = () => {
          lines.forEach((line, index) => {
            if (index >= base || line.ended) return;
            lines[index] = { text: "", filler: true, ended: true };
            voice?.sentence(index, "", true);
          });
        };
        const onEvent = (event: VoiceDirectorStreamEvent) => {
          if (over || finishing) return;
          listen();
          switch (event.type) {
            case "sentence": {
              dropUnfinished();
              const index = base + event.index;
              const { text, filler } = event;
              if (base > 0 && !filler && said().includes(text)) {
                again.add(index);
                return;
              }
              lines[index] = { text, filler, ended: false };
              return voice?.sentence(index, text, filler);
            }
            case "audio":
              if (again.has(base + event.index)) return;
              return voice?.audio(base + event.index, event.audioBase64, event.sampleRate);
            case "spoken": {
              const line = lines[base + event.index];
              if (again.has(base + event.index)) return;
              if (line) line.ended = true;
              if (!event.spoken && !line?.filler) voiceFailed = true;
              return voice?.spoken(base + event.index, event.spoken, event.refused);
            }
            case "reply":
              reply = event.reply;
              asksQuestion = holdsQuestion(reply);
              // Finished talk in the room is not the start of whatever is said next.
              if (reply.aside) answered();
              options.onReply?.(reply);
              // Its button shows now, so the whole question has to be there to read.
              if (reply.pendingToken) show(reply.speech);
              return resolve(reply);
            case "done":
              done = true;
              return;
            case "failed":
              failure = new VoiceConversationError({ reason: event.reason });
          }
        };
        const finish = () => {
          if (over || finishing) return;
          finishing = true;
          clearTimeout(silence);
          if (!reply && !said().length) {
            lines[0] = { text: UNREACHABLE, filler: false, ended: false };
            voice?.sentence(0, UNREACHABLE, false);
          }
          const words = said().join(" ");
          const delivered = (all: boolean, heard = words) => {
            if (over) return;
            over = true;
            if (heard) answered();
            if (!all) {
              heardBefore = heard;
              if (heard) options.onHeard(`${heard}…`);
              return;
            }
            // The server only knows what its own voice said, not what the device read instead.
            if (voiceFailed || !done) heardBefore = words;
            if (words) options.onHeard(words);
            if (done && asksQuestion && words) readBack();
          };
          // An answer whose sound broke off can still be read whole.
          show(reply && !done ? reply.speech : words);
          if (voice) voice.finish(delivered);
          else delivered(true);
          resolve(reply);
        };
        const deviceId = options.deviceId?.();
        const send = (now?: Try) => {
          const mine = ++tries;
          base = lines.length;
          again.clear();
          failure = undefined;
          listen();
          return options
            .request({
              turn: {
                callId: options.callId,
                action: "utterance",
                text,
                ...deviceTimeZone(),
                ...(deviceId === undefined ? {} : { deviceId }),
                ...(heard === undefined ? {} : { heard }),
                ...(tapped === undefined ? {} : { tapped }),
                ...(continues === undefined ? {} : { continues }),
                ...(unheard ? { unheard } : {}),
                ...(turnId === undefined ? {} : { turnId }),
                ...(now?.againAfterMs === undefined ? {} : { againAfterMs: now.againAfterMs }),
              },
              ...(voice ? { speech: { format: "pcm" as const, ...options.speech() } } : {}),
              ...(timing
                ? {
                    timing: {
                      ...(timing.startedAt === undefined
                        ? {}
                        : { speechMs: Math.max(0, timing.endedAt - timing.startedAt) }),
                      transcriptReadyMs: Math.max(0, timing.transcriptAt - timing.endedAt),
                      // @effect-diagnostics-next-line globalDate:off - Runs in a view, outside an Effect runtime.
                      requestSentMs: Math.max(0, Date.now() - timing.endedAt),
                    },
                  }
                : {}),
              signal: now?.signal ?? controller.signal,
              onEvent: (event) => {
                if (mine !== tries) return;
                if (event.type !== "failed") now?.answering();
                onEvent(event);
              },
            })
            .finally(() => {
              if (mine === tries) clearTimeout(silence);
            });
        };
        const answer =
          turnId === undefined
            ? send()
            : keepTrying(
                async (now) => {
                  await send(now);
                  if (!done) throw failure ?? new Error("The answer broke off.");
                },
                {
                  signal: controller.signal,
                  // An answer that is known is not asked for again: a restarted server has forgotten
                  // that it already did what was asked, and would ask about it.
                  refused: (error) => reply !== null || refusedForGood(error),
                  ...(options.onReconnecting ? { onWaiting: options.onReconnecting } : {}),
                },
              );
        void answer.then(finish, finish);
      });
    },
  };
}
