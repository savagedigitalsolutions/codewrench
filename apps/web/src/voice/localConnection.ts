import { createElevenAudio, type ElevenAudio } from "./elevenAudio";
import { spokenText } from "./elevenConnection";
import type { VoiceConnectionState } from "./liveConnection";
import { randomUUID } from "../lib/utils";

const SAMPLE_RATE = 16000;
const PRE_ROLL_CHUNKS = 3; // ~384 ms at 2048 samples / 16 kHz
const SILENCE_COMMIT_CHUNKS = 8; // ~1.02 s of quiet after speech
const MIN_SPEECH_CHUNKS = 2; // ~256 ms minimum active speech
const MAX_UTTERANCE_CHUNKS = 195; // ~25 s cap per utterance
const IDLE_SPEECH_RMS = 0.016;
const BARGE_IN_RMS = 0.042;
const SILENCE_RMS = 0.012;

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}

export function pcm16Rms(bytes: Uint8Array): number {
  const sampleCount = Math.floor(bytes.byteLength / 2);
  if (sampleCount === 0) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
  let sumSquares = 0;
  for (let i = 0; i < sampleCount; i++) {
    const normalized = view.getInt16(i * 2, true) / 32768;
    sumSquares += normalized * normalized;
  }
  return Math.sqrt(sumSquares / sampleCount);
}

export function isBlankLocalTranscript(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (/^[\s.,!?…-]+$/.test(trimmed)) return true;
  if (/^\[[^\]]*\]$/.test(trimmed)) return true;
  if (/^\([^)]*\)$/.test(trimmed)) return true;
  return false;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Hands-free local voice transport backed by Faster-Whisper STT and Kokoro GPU TTS
 * on the connected CodeWrench server ($0/min, audio stays on the user's machine).
 */
export function createLocalVoiceConnection(options: {
  transcribe: (audioBase64: string, sampleRate: number) => Promise<string>;
  speak: (text: string) => Promise<{ audioBase64: string; sampleRate: number }>;
  onUtterance: (id: string, text: string) => void;
  onTranscript: (role: "User" | "Voice", text: string) => void;
  onState: (state: VoiceConnectionState) => void;
  muted?: boolean;
  audio?: () => ElevenAudio;
}) {
  let state: VoiceConnectionState = {
    phase: "connecting",
    message: "Connecting local voice…",
    seconds: 0,
    muted: options.muted ?? false,
    characters: 0,
  };
  let closed = false;
  let started = false;
  let audio: ElevenAudio | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let connectedAt = 0;
  let speaking = false;
  let playbackEndsAt = 0;
  let generation = 0;
  let transcribing = 0;

  let userSpeaking = false;
  let activeSpeechChunks = 0;
  let silentChunks = 0;
  const preRoll: Uint8Array[] = [];
  const utteranceChunks: Uint8Array[] = [];
  const speakQueue: string[] = [];

  const update = (patch: Partial<VoiceConnectionState>) => {
    state = { ...state, ...patch };
    options.onState(state);
  };

  const listeningMessage = () =>
    transcribing > 0
      ? "Transcribing local voice…"
      : userSpeaking
        ? "Listening…"
        : "Listening. Local voice ($0) active.";

  const interruptSpeech = () => {
    generation++;
    speakQueue.length = 0;
    speaking = false;
    playbackEndsAt = 0;
    audio?.interrupt();
  };

  const resetCapture = () => {
    userSpeaking = false;
    activeSpeechChunks = 0;
    silentChunks = 0;
    utteranceChunks.length = 0;
  };

  const cleanup = () => {
    closed = true;
    clearInterval(timer);
    interruptSpeech();
    resetCapture();
    preRoll.length = 0;
    audio?.dispose();
  };

  const fail = (message: string) => {
    if (closed) return;
    cleanup();
    update({ phase: "error", message });
  };

  const speakNext = async () => {
    if (closed || state.phase !== "connected" || speaking || userSpeaking || !speakQueue.length)
      return;
    speaking = true;
    const text = speakQueue.shift()!;
    const version = generation;
    const current = () => !closed && version === generation;
    try {
      const result = await options.speak(text);
      if (!current()) return;
      const sampleRate = result.sampleRate || 24000;
      const pcmBytes = Math.floor((result.audioBase64.length * 3) / 4);
      const durationMs = Math.max(250, Math.round((pcmBytes / 2 / sampleRate) * 1000));
      audio?.play(result.audioBase64, sampleRate);
      playbackEndsAt = Math.max(Date.now(), playbackEndsAt) + durationMs;
      options.onTranscript("Voice", text);
      update({ characters: (state.characters ?? 0) + Array.from(text).length });
      speaking = false;
      void speakNext();
    } catch {
      if (!current()) return;
      speaking = false;
      fail("Local Kokoro TTS failed. Check that kokoro-tts is running on this machine.");
    }
  };

  const commitUtterance = () => {
    const chunks = utteranceChunks.slice();
    const hadEnoughSpeech = activeSpeechChunks >= MIN_SPEECH_CHUNKS;
    resetCapture();
    if (!hadEnoughSpeech || !chunks.length || closed || state.phase !== "connected") {
      if (!closed && state.phase === "connected") update({ message: listeningMessage() });
      void speakNext();
      return;
    }
    const merged = concatBytes(chunks);
    const audioBase64 = bytesToBase64(merged);
    transcribing++;
    update({ message: listeningMessage() });
    void options
      .transcribe(audioBase64, SAMPLE_RATE)
      .then((raw) => {
        if (closed) return;
        transcribing = Math.max(0, transcribing - 1);
        update({ message: listeningMessage() });
        const text = raw.trim().slice(0, 4000);
        if (!isBlankLocalTranscript(text)) {
          options.onTranscript("User", text);
          options.onUtterance(randomUUID(), text);
        }
        void speakNext();
      })
      .catch(() => {
        if (closed) return;
        transcribing = Math.max(0, transcribing - 1);
        fail(
          "Local Faster-Whisper STT failed. Check that faster-whisper is running on this machine.",
        );
      });
  };

  const handleChunk = (base64Chunk: string) => {
    if (closed || state.phase !== "connected" || state.muted) return;
    const bytes = base64ToBytes(base64Chunk);
    const rms = pcm16Rms(bytes);
    const audioPlaying = speaking || Date.now() < playbackEndsAt;
    const startThreshold = audioPlaying ? BARGE_IN_RMS : IDLE_SPEECH_RMS;

    if (!userSpeaking) {
      if (rms >= startThreshold) {
        if (audioPlaying) interruptSpeech();
        userSpeaking = true;
        activeSpeechChunks = 1;
        silentChunks = 0;
        utteranceChunks.push(...preRoll, bytes);
        preRoll.length = 0;
        update({ message: listeningMessage() });
      } else {
        preRoll.push(bytes);
        if (preRoll.length > PRE_ROLL_CHUNKS) preRoll.shift();
      }
      return;
    }

    utteranceChunks.push(bytes);
    if (rms >= SILENCE_RMS) {
      activeSpeechChunks++;
      silentChunks = 0;
    } else {
      silentChunks++;
    }

    if (silentChunks >= SILENCE_COMMIT_CHUNKS || utteranceChunks.length >= MAX_UTTERANCE_CHUNKS) {
      commitUtterance();
    }
  };

  return {
    async start() {
      if (started || closed) return;
      started = true;
      update({ phase: "connecting", message: "Connecting local voice…" });
      try {
        audio = (options.audio ?? createElevenAudio)();
        audio.mute(state.muted);
        await audio.start(handleChunk);
        if (closed) return;
        connectedAt = Date.now();
        update({ phase: "connected", message: "Listening. Local voice ($0) active." });
        timer = setInterval(
          () => update({ seconds: Math.floor((Date.now() - connectedAt) / 1000) }),
          1000,
        );
      } catch {
        fail("Could not start local voice. Check microphone permission and try again.");
      }
    },
    append(text: string, speak = false, _delegationId?: string) {
      if (closed || !speak || state.phase !== "connected") return;
      const clean = spokenText(text);
      if (!clean) return;
      if (speakQueue.length >= 8) {
        fail("Too many spoken updates. Check the thread, then resume the call.");
        return;
      }
      speakQueue.push(clean);
      void speakNext();
    },
    mute(muted: boolean) {
      if (!closed) {
        audio?.mute(muted);
        if (muted && userSpeaking) commitUtterance();
        update({ muted });
      }
    },
    resumeAudio: async () => {
      if (!closed) await audio?.resume();
    },
    end() {
      if (!closed) {
        cleanup();
        update({ phase: "ended", message: "Call ended. Your agent can keep working." });
      }
    },
    dispose: cleanup,
  };
}
