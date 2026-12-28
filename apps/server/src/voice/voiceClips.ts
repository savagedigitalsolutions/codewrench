/** The voice service and every client that can be learned from use this rate. */
export const CLIP_RATE = 16_000;
const BYTES_PER_MS = (CLIP_RATE * 2) / 1000;
const FRAME_BYTES = 100 * BYTES_PER_MS;
/** Kept around the words, so none loses its first or last sound. */
const EDGE_FRAMES = 2;
/** A clip with less voice than this says nothing about whose it is. */
const SHORTEST_MS = 700;

export interface VoiceClip {
  /** 16-bit mono at 16 kHz. */
  readonly pcm: Buffer;
  readonly text: string;
  readonly at: number;
}

export const clipMs = (pcm: Uint8Array) => pcm.byteLength / BYTES_PER_MS;

const loudness = (frame: Buffer) => {
  let sum = 0;
  for (let at = 0; at + 1 < frame.byteLength; at += 2) sum += frame.readInt16LE(at) ** 2;
  return Math.sqrt(sum / Math.max(1, frame.byteLength / 2));
};

/** Drops the quiet before and after the words. Empty when hardly anything was said. */
export function trimQuiet(pcm: Buffer): Buffer {
  const frames: number[] = [];
  for (let at = 0; at + FRAME_BYTES <= pcm.byteLength; at += FRAME_BYTES)
    frames.push(loudness(pcm.subarray(at, at + FRAME_BYTES)));
  const loudest = frames.toSorted((a, b) => b - a)[Math.floor(frames.length / 20)] ?? 0;
  const isVoice = (level: number) => level > Math.max(60, loudest * 0.15);
  const first = frames.findIndex(isVoice);
  const last = frames.findLastIndex(isVoice);
  if (first < 0 || (last - first + 1) * 100 < SHORTEST_MS) return Buffer.alloc(0);
  return Buffer.from(
    pcm.subarray(
      Math.max(0, first - EDGE_FRAMES) * FRAME_BYTES,
      (last + 1 + EDGE_FRAMES) * FRAME_BYTES,
    ),
  );
}

const wordsOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .split(/\s+/)
    .filter(Boolean);

/** The very same words, whatever the punctuation. For when a word more or less would matter. */
export const isWordForWord = (one: string, other: string) =>
  wordsOf(one).join(" ") === wordsOf(other).join(" ");

/**
 * Whether a turn is about this recording. The phone writes the words down a second time from its
 * own file, so a few may differ, and it keeps only the last seconds of a long turn.
 */
export function saysTheSame(clip: string, turn: string) {
  const heard = wordsOf(clip);
  const said = new Set(wordsOf(turn));
  return heard.length > 0 && heard.filter((word) => said.has(word)).length / heard.length >= 0.7;
}

const POLITE = String.raw`(?:(?:hey|okay|ok|please|director)[,.]?\s+)*`;
const FORGET = new RegExp(
  `^${POLITE}(?:forget|delete|erase|remove) my voice(?:[ -]?print)?(?:,? please)?[.!]?$`,
  "i",
);
const LEARN = new RegExp(
  `^${POLITE}(?:learn|re-?learn) my voice(?: again)?(?:,? please)?[.!]?$`,
  "i",
);

/** The only two things there are to say about it. Nothing else has to be set up. */
export const asksAboutOwnVoice = (text: string): "forget" | "learn" | null =>
  FORGET.test(text.trim()) ? "forget" : LEARN.test(text.trim()) ? "learn" : null;
