import type { TalkVoice } from "@t3tools/client-runtime/voice-conversation/director-talk";
import { heardText } from "@t3tools/shared/spokenTurn";

/** Said in a phone call, where nobody may be looking, when a reply cannot be played out. */
export const REST_ON_SCREEN = "I can't say the rest right now. It's on your screen.";

/** Length of 16-bit mono audio. */
export const clipMs = (audioBase64: string, sampleRate: number) =>
  sampleRate > 0 ? ((audioBase64.length * 3) / 8 / sampleRate) * 1000 : 0;

/** One stretch of the Director's voice, played right behind the one before it. */
export interface PhoneSpeech {
  /** 16-bit mono samples, or a WAV file of them, which carries its own rate. */
  add(audioBase64: string, sampleRate: number): void;
  /** Nothing more is coming. Resolves true only when all of it was played to its end. */
  done(): Promise<boolean>;
}

interface Line {
  readonly text: string;
  readonly filler: boolean;
  clip?: string;
  audioMs: number;
  /** Nothing more is coming for this sentence. */
  settled: boolean;
  /** The server made all of its audio. */
  ok: boolean;
  startedAt?: number;
  endedAt?: number;
  /** All of it was played, to the end. */
  complete: boolean;
  /** In a phone call: audio that arrived before playback was open, and what became of it. */
  readonly pieces: { readonly audioBase64: string; readonly sampleRate: number }[];
  speech?: PhoneSpeech;
  ended?: Promise<boolean>;
}

/**
 * Plays a reply sentence by sentence while the rest of it is still being written. Aborting
 * `signal` is how the person interrupts; `onCut` then gets the words that had been played.
 */
export function createReplyVoice(input: {
  readonly signal: AbortSignal;
  readonly preparePlayback: () => Promise<void>;
  /** Both resolve true only when playback reached its end. */
  readonly play: (clip: string, length: number, onStart: () => void) => Promise<boolean>;
  readonly speakOnDevice: (text: string) => Promise<boolean>;
  /** In a phone call sentences are queued as they arrive, in place of `play`. */
  readonly phone?:
    | { readonly speak: (onStart: () => void) => PhoneSpeech; readonly silence: () => void }
    | undefined;
  /** Who is speaking when it is not the server's voice. "text": the rest is on screen only. */
  readonly onNote: (note: "device" | "text") => void;
  /** The answer itself, not an acknowledgement, became audible. */
  readonly onAnswering: () => void;
  readonly onCut: (heard: string) => void;
  readonly onDone: () => void;
}): TalkVoice & { readonly playback: () => string } {
  const lines: Line[] = [];
  let finished: { readonly onComplete?: Parameters<TalkVoice["finish"]>[0] } | undefined;
  let over = false;
  let wake = () => {};
  let started = false;
  let refused = false;

  const changed = () =>
    new Promise<void>((resolve) => {
      wake = resolve;
    });
  const spokenLines = () => lines.filter((line) => !line.filler);
  const heardSoFar = () => {
    const now = Date.now();
    return heardText(
      spokenLines().map((line) => ({
        text: line.text,
        playedMs: line.complete
          ? Infinity
          : line.startedAt === undefined
            ? 0
            : (line.endedAt ?? now) - line.startedAt,
        audioMs: line.audioMs,
        complete: line.complete,
      })),
    );
  };

  input.signal.addEventListener("abort", () => {
    if (over) return;
    over = true;
    input.onCut(heardSoFar());
    wake();
  });

  const leftOut = (): Line => ({
    text: "",
    filler: true,
    audioMs: 0,
    settled: true,
    ok: false,
    complete: false,
    pieces: [],
  });

  let answering = false;
  let played = false;
  const began = (line: Line) => {
    line.startedAt = Date.now();
    played = true;
    if (line.filler || answering) return;
    answering = true;
    input.onAnswering();
  };

  let queueing = false;
  let next = 0;
  /** Queues what has arrived, up to a sentence that is not complete yet. */
  const queue = () => {
    const { phone } = input;
    if (!phone) return;
    for (; queueing && !over; next++) {
      const line = lines[next];
      if (!line) return;
      if (line.pieces.length) line.speech ??= phone.speak(() => began(line));
      for (const piece of line.pieces.splice(0))
        line.speech?.add(piece.audioBase64, piece.sampleRate);
      if (!line.settled) return;
      line.ended = line.speech?.done();
      // Nothing is said after a sentence that was lost.
      if (!line.ok && !line.filler) queueing = false;
    }
  };

  async function run() {
    if (lines.length) await input.preparePlayback();
    queueing = true;
    queue();
    let all = true;
    let readOut: string | undefined;
    for (let index = 0; !over; index++) {
      while (!over && !finished && !lines[index]?.settled) await changed();
      const line = lines[index];
      if (over || !line) break;
      if (line.clip || line.speech) {
        // Without an end of the sentence from the server, what did arrive is played out.
        const ended = await (
          line.speech
            ? (line.ended ?? line.speech.done())
            : input.play(line.clip!, line.text.length, () => began(line))
        ).catch(() => false);
        if (over) return;
        line.endedAt = Date.now();
        line.complete = ended && line.ok && line.startedAt !== undefined;
      }
      if (line.complete || line.filler) continue;
      all = false;
      queueing = false;
      input.phone?.silence();
      if (played || refused) input.onNote("text");
      while (!over && !finished) await changed();
      if (over) return;
      // One voice per reply: the device reads all of it or none of it.
      if (played || refused) {
        if (input.phone) await input.speakOnDevice(REST_ON_SCREEN).catch(() => false);
        break;
      }
      input.onNote("device");
      const whole = spokenLines()
        .map((each) => each.text)
        .join(" ");
      all = await input.speakOnDevice(whole).catch(() => false);
      readOut = all ? whole : "";
      break;
    }
    if (over) return;
    over = true;
    // The call only knows what its own player played, so the device's voice proves nothing.
    const proven = all && !(input.phone && readOut !== undefined);
    finished?.onComplete?.(proven, readOut ?? heardSoFar());
    input.onDone();
  }

  const begin = () => {
    if (!started) {
      started = true;
      void run();
    }
    wake();
  };

  return {
    playback: () => lines.map((line) => line.text).join(" "),
    sentence(index, text, filler) {
      // The connection dropped in the middle of this one, and all of it comes again further on.
      const dropped = filler && !text;
      // An answer that comes again leaves out what was said already, and its place with it.
      for (let gap = lines.length; gap < index; gap++) lines[gap] = leftOut();
      if (dropped) void lines[index]?.speech?.done().catch(() => false);
      lines[index] = {
        text,
        filler,
        audioMs: 0,
        settled: dropped,
        ok: false,
        complete: false,
        pieces: [],
      };
      begin();
      if (dropped) queue();
    },
    audio(index, audioBase64, sampleRate) {
      const line = lines[index];
      if (!line) return;
      if (input.phone) {
        line.audioMs += clipMs(audioBase64, sampleRate);
        line.pieces.push({ audioBase64, sampleRate });
        queue();
        return;
      }
      line.clip = audioBase64;
      // 16-bit mono after a 44-byte WAV header.
      line.audioMs = Math.max(0, ((audioBase64.length * 3) / 4 - 44) / 2 / sampleRate) * 1000;
    },
    spoken(index, ok, refusal = false) {
      const line = lines[index];
      if (refusal) refused = true;
      if (line) {
        line.settled = true;
        line.ok = ok;
      }
      queue();
      wake();
    },
    finish(onComplete) {
      finished = { onComplete };
      begin();
    },
  };
}
