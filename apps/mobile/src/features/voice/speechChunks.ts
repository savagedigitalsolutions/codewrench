import type { VoiceDirectorScreenAction } from "@t3tools/contracts";
import { speakablePieces, splitSentences } from "@t3tools/shared/spokenTurn";

export interface DirectorVoicePreset {
  readonly id: string;
  readonly label: string;
  readonly vibe: string;
}

export const DEFAULT_DIRECTOR_VOICE_ID = "af_heart";
export const DEFAULT_DIRECTOR_SPEECH_SPEED = 1.0;

export const DIRECTOR_VOICE_PRESETS: ReadonlyArray<DirectorVoicePreset> = [
  { id: "af_heart", label: "Heart", vibe: "Warm · Default" },
  { id: "af_bella", label: "Bella", vibe: "Crisp · Executive" },
  { id: "af_nova", label: "Nova", vibe: "Bright · Conversational" },
  { id: "am_michael", label: "Michael", vibe: "Calm · Steady" },
  { id: "am_echo", label: "Echo", vibe: "Studio · Clear" },
  { id: "bf_emma", label: "Emma", vibe: "British · Warm" },
  { id: "bm_george", label: "George", vibe: "British · Crisp" },
];

export const DIRECTOR_SPEECH_SPEEDS: ReadonlyArray<number> = [0.9, 1.0, 1.15, 1.25];

const MIN_CHUNK_CHARS = 28;
const MAX_SINGLE_CHUNK_CHARS = 60;
const MIN_OPENING_SENTENCE_CHARS = 24;
/** The longest text one speech request may hold. */
const MAX_SPEECH_CHARS = 2400;

/**
 * Splits a spoken reply into natural sentence chunks so sentence 1 can start
 * playing immediately while sentence 2+ prefetch in parallel from local Kokoro TTS.
 * Short replies remain a single chunk to avoid unnecessary round trips.
 */
export function splitSpeechIntoChunks(text: string): ReadonlyArray<string> {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return [];
  if (normalized.length <= MAX_SINGLE_CHUNK_CHARS) {
    return [normalized];
  }

  // Merge tiny fragments so Kokoro never generates clipped micro-utterances.
  const merged: string[] = [];
  for (const sentence of splitSentences(normalized).flatMap((s) =>
    speakablePieces(s, MAX_SPEECH_CHARS),
  )) {
    const prev = merged[merged.length - 1];
    // A short, complete opener can play while the next sentence synthesizes.
    // Keep fragments and long, single words attached to the next thought.
    const opener = merged.length === 1 && prev && prev.split(" ").length >= 4;
    const minimum = opener ? MIN_OPENING_SENTENCE_CHARS : MIN_CHUNK_CHARS;
    if (prev !== undefined && (sentence.length < MIN_CHUNK_CHARS || prev.length < minimum)) {
      merged[merged.length - 1] = `${prev} ${sentence}`;
    } else {
      merged.push(sentence);
    }
  }

  return merged;
}

export function directorActionKey(action: VoiceDirectorScreenAction): string {
  return [
    action.kind,
    action.itemId ?? "",
    action.threadId ?? "",
    action.providerId ?? "",
    action.url ?? "",
    action.label,
  ].join("|");
}
