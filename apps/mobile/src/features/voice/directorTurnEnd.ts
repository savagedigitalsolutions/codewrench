import { isSomeoneElse } from "@t3tools/client-runtime/voice-conversation/one-voice";
import type { VoiceTurnEndAnswer } from "@t3tools/contracts";

const ASK_AFTER_MS = 250;
/** With one enrolled voice: how often to ask while there is no pause at all. */
const ASK_ANYWAY_MS = 1_000;
/** The phone keeps the last 8 seconds. An older turn has lost its beginning. */
const WHOLE_TURN_MS = 7_500;

/**
 * Asks the server, at every pause, whether the person sounds finished. An answer counts only while
 * nothing more was said, and is advice for the timer that ends the turn, never a turn by itself.
 */
export function createTurnEnd(input: {
  readonly startedAt: number;
  readonly snapshot: () => Promise<{ audioBase64: string; sampleRate: number } | null>;
  readonly ask: (audio: {
    audioBase64: string;
    sampleRate: number;
  }) => Promise<VoiceTurnEndAnswer | null>;
  /** The call listens to one enrolled voice, so others may go on talking after the turn. */
  readonly locked?: () => boolean;
  /** Needs at least this much silence, whatever the server advises. */
  readonly leastSilenceMs?: number;
}) {
  let asking = false;
  let askedAt = input.startedAt;
  let asked:
    | {
        lastVoice: number;
        whole: boolean;
        /** Asked while someone was still talking, so it says nothing about a pause. */
        midway: boolean;
        answer?: VoiceTurnEndAnswer | null;
      }
    | undefined;
  let over: { text: string } | undefined;
  let stopped = false;
  const atPause = (lastVoice: number | null) =>
    asked?.lastVoice === lastVoice && !asked?.midway ? asked : undefined;

  return {
    check(now: number, lastVoice: number | null) {
      if (lastVoice === null || asking || atPause(lastVoice)) return;
      const midway = now - lastVoice < ASK_AFTER_MS;
      if (midway && !(input.locked?.() && now - askedAt >= ASK_ANYWAY_MS)) return;
      askedAt = now;
      const question: NonNullable<typeof asked> = {
        lastVoice,
        whole: now - input.startedAt < WHOLE_TURN_MS,
        midway,
      };
      asked = question;
      asking = true;
      void input
        .snapshot()
        .then((audio) => audio && input.ask(audio))
        .then(
          (answer) => {
            question.answer = answer;
            if (answer?.stop) stopped = true;
            // Only an answer about one voice says how long that person has been quiet.
            if (!answer?.text.trim() || answer.quietMs === undefined || isSomeoneElse(answer))
              return;
            if (answer.quietMs >= Math.max(answer.silenceMs, input.leastSilenceMs ?? 0))
              over = { text: question.whole ? answer.text : "" };
          },
          () => {},
        )
        .finally(() => {
          asking = false;
        });
    },
    /** The enrolled person has finished, though others may still be talking. */
    get over() {
      return over !== undefined;
    },
    /** Somebody other than the enrolled person asked for quiet. What they said is in no text. */
    get stopped() {
      return stopped;
    },
    /** How much silence ends the turn, unless the server has nothing to say about it. */
    pauseMs(lastVoice: number | null) {
      const answer = atPause(lastVoice)?.answer;
      return answer?.scored ? answer.silenceMs : undefined;
    },
    /** The words of the whole turn, if it was heard to its end. */
    text(lastVoice: number | null) {
      if (over) return over.text;
      const pause = atPause(lastVoice);
      const answer = pause?.whole ? pause.answer : undefined;
      // The two looks at the voice can disagree. Then these are not the enrolled person's words.
      if (!answer || (answer.quietMs !== undefined && isSomeoneElse(answer))) return "";
      return answer.text;
    },
  };
}
