import { speakablePieces, splitSentences } from "@t3tools/shared/spokenTurn";

export interface DirectorVoicePreset {
  readonly id: string;
  readonly label: string;
  readonly vibe: string;
}

export interface DirectorVoicePrefs {
  readonly voiceId: string;
  readonly speechSpeed: number;
}

export interface DirectorCallRecap {
  readonly label: string;
  readonly endedAt: number;
  readonly durationSec: number;
  readonly turnCount: number;
  readonly actionsOpened: number;
  readonly lastSummary: string;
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

export const DEFAULT_DIRECTOR_SUGGESTIONS: ReadonlyArray<string> = [
  "What needs me?",
  "What's running?",
  "Anything blocked?",
];

const STORAGE_KEY = "cw:director-voice-prefs:v1";
const VALID_VOICE_IDS = new Set(DIRECTOR_VOICE_PRESETS.map((preset) => preset.id));

export function loadDirectorVoicePrefs(): DirectorVoicePrefs {
  const fallback: DirectorVoicePrefs = {
    voiceId: DEFAULT_DIRECTOR_VOICE_ID,
    speechSpeed: DEFAULT_DIRECTOR_SPEECH_SPEED,
  };
  try {
    if (typeof window === "undefined" || !window.localStorage) return fallback;
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<DirectorVoicePrefs>;
    const voiceId =
      typeof parsed.voiceId === "string" && VALID_VOICE_IDS.has(parsed.voiceId)
        ? parsed.voiceId
        : DEFAULT_DIRECTOR_VOICE_ID;
    const speechSpeed =
      typeof parsed.speechSpeed === "number" &&
      Number.isFinite(parsed.speechSpeed) &&
      parsed.speechSpeed >= 0.75 &&
      parsed.speechSpeed <= 1.5
        ? parsed.speechSpeed
        : DEFAULT_DIRECTOR_SPEECH_SPEED;
    return { voiceId, speechSpeed };
  } catch {
    return fallback;
  }
}

export function saveDirectorVoicePrefs(prefs: DirectorVoicePrefs): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function formatCallDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

const MIN_CHUNK_CHARS = 28;
const MAX_SINGLE_CHUNK_CHARS = 72;
/** The longest text one speech request may hold. */
const MAX_SPEECH_CHARS = 2400;

// Local Director turns arrive as one reply. The first sentence goes to the speech service alone
// so it can start; short later ones are joined to cover the next round trip. A sentence is not cut
// unless it is too long for one request, because each request is spoken with its own intonation.
export function splitDirectorSpeech(text: string): string[] {
  const chunks: string[] = [];
  for (const sentence of splitSentences(text).flatMap((s) =>
    speakablePieces(s, MAX_SPEECH_CHARS),
  )) {
    const last = chunks.at(-1);
    if (chunks.length > 1 && last && last.length + sentence.length < 180) {
      chunks[chunks.length - 1] = `${last} ${sentence}`;
    } else {
      chunks.push(sentence);
    }
  }
  return chunks;
}

/**
 * Splits a spoken reply into natural sentence chunks so sentence 1 starts playing
 * immediately while sentences 2+ prefetch in parallel from local Kokoro TTS.
 * Short replies remain a single chunk to avoid extra round trips.
 */
export function splitSpeechIntoChunks(text: string): ReadonlyArray<string> {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return [];
  if (normalized.length <= MAX_SINGLE_CHUNK_CHARS) {
    return [normalized];
  }

  const rawSentences = splitSentences(normalized);
  if (rawSentences.length <= 1) {
    return [normalized];
  }

  const merged: string[] = [];
  for (const sentence of rawSentences) {
    const prev = merged[merged.length - 1];
    if (
      prev !== undefined &&
      (sentence.length < MIN_CHUNK_CHARS || prev.length < MIN_CHUNK_CHARS)
    ) {
      merged[merged.length - 1] = `${prev} ${sentence}`;
    } else {
      merged.push(sentence);
    }
  }

  return merged;
}
