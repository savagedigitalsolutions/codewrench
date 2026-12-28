import type { SpeechTiming } from "@t3tools/client-runtime/voice-conversation/director-talk";
import { keepTrying, type Try } from "@t3tools/client-runtime/voice-conversation/keep-trying";
import { isSomeoneElse, mayCutIn } from "@t3tools/client-runtime/voice-conversation/one-voice";
import type { VoiceTurnEndAnswer } from "@t3tools/contracts";
import {
  refusedForGood,
  speechUnreachable,
} from "@t3tools/client-runtime/voice-conversation/speech-failure";
import { asksToStop, heardText } from "@t3tools/shared/spokenTurn";
import { DEVICE_CANNOT_LISTEN, startCallSpeech } from "./callSpeech";
import { localReader } from "./deviceSpeech";
import { createElevenAudio, type ElevenAudio } from "./elevenAudio";
import { spokenText } from "./elevenConnection";
import type { VoiceConnectionState } from "./liveConnection";
import { createOwnSound } from "./ownSound";
import { splitDirectorSpeech, splitSpeechIntoChunks } from "./directorVoicePrefs";
import { randomUUID } from "../lib/utils";

const LOCAL_FALLBACK_MS = 1800;
const DIRECTOR_FALLBACK_MS = 650;
const DIRECTOR_PREVIEW_CHUNKS = 2;
const DIRECTOR_COMMAND_CHUNKS = 4;
const BARGE_CONFIRM_RMS = 0.025;
const ECHO_TAIL_MS = 256;
const SAMPLE_RATE = 16000;
const PRE_ROLL_CHUNKS = 3; // ~384 ms at 2048 samples / 16 kHz
const PREVIEW_SILENCE_CHUNKS = 3; // ~384 ms, still capturing
const COMMAND_COMMIT_CHUNKS = 5; // ~640 ms for a recognized short command
const SILENCE_COMMIT_CHUNKS = 8; // ~1.02 s of quiet after speech
const MIN_SPEECH_CHUNKS = 2; // ~256 ms minimum active speech
const MAX_COMMAND_SPEECH_CHUNKS = 24; // ~3 s of voiced audio
const MAX_PREVIEW_CHUNKS = 80; // Limit speculative uploads to ~10 s of audio
const MAX_UTTERANCE_CHUNKS = 195; // ~25 s cap per utterance
const IDLE_SPEECH_RMS = 0.016;
const BARGE_IN_RMS = 0.042;
const SILENCE_RMS = 0.012;
// A conversation hears the microphone in half-length frames, so it notices an interruption sooner.
const CONVERSATION_FRAME_SAMPLES = 1024;
const FRAME_SAMPLES = 2048;
const CONVERSATION_PAUSE_CHUNKS = 3; // ~192 ms before asking whether the person is done
// With the voice lock on, the server says whose voice it is. It needs about a second of voice.
const VOICE_CHECK_CHUNKS = 2; // ~256 ms between the first questions
const VOICE_CHECK_LATER_CHUNKS = 8; // ~1 s between the ones after that
const VOICE_TAIL_CHUNKS = 16; // ~2 s kept of someone else, in case the owner has just started
/** How long the server may take to start speaking before it counts as out of reach. */
const SERVER_VOICE_WAIT_MS = 6000;
/** How long to wait to hear whose voice it is before anyone may stop the Director. */
const VOICE_CHECK_WAIT_MS = 2500;
const DEVICE_CHARACTER_MS = 75;
/** How far past its own length a reply may play before its sound counts as stuck. */
const STUCK_PLAYBACK_MS = 2000;

function delay(ms: number, signal: AbortSignal) {
  let resolve!: (value: null) => void;
  const done = new Promise<null>((finish) => {
    resolve = finish;
  });
  const timer = setTimeout(cancel, ms);
  function cancel() {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    resolve(null);
  }
  signal.addEventListener("abort", cancel, { once: true });
  return { done, cancel };
}

export interface LocalVoiceMeter {
  readonly audioLevel: number;
  readonly silenceProgress: number;
}

type VoiceAudio = { audioBase64: string; sampleRate: number };

interface PreparedSpeech {
  readonly reply: string;
  readonly phrase: string;
  readonly controller: AbortController;
  readonly request: Promise<VoiceAudio>;
  readonly startedAt: number;
}

interface QueuedSpeechTurn {
  /** The name its audio is asked for under, so all of it comes in one voice. */
  readonly reply: string;
  readonly onComplete?: (() => void) | undefined;
  readonly first?: PreparedSpeech | undefined;
  readonly fullText: string;
  readonly chunks: ReadonlyArray<string>;
}

interface Preview {
  readonly speechChunks: number;
  readonly controller: AbortController;
  request: Promise<string>;
  shortCommand: boolean;
  /** The pause the server advises, once it has answered. */
  silenceMs?: number;
  /** Nobody the call listens to spoke, so there is nothing to transcribe again. */
  notOwner?: boolean;
  /** Somebody else asked for quiet. */
  stop?: boolean;
}

interface LiveSentence {
  readonly text: string;
  readonly filler: boolean;
  audioMs: number;
  ends: number;
  complete: boolean;
  /** Pieces handed to the speaker that have not finished playing. */
  playing: number;
  phrase?: { words: string; starts: number; ends: number };
}

interface LiveReply {
  readonly sentences: LiveSentence[];
  readonly onCut: (heard: string) => void;
  started: boolean;
  /** Some of the answer itself was played, not only a filler. */
  answering?: boolean;
  voice: "server" | "device" | "none";
  /** `heard` is left out when it has to be worked out from what was played. */
  finished?: {
    readonly onComplete?: OnHeard | undefined;
    readonly all: boolean;
    readonly heard?: string;
  };
}

type OnHeard = (all: boolean, heard: string) => void;

/** What is speaking, when it is not simply the server's voice. */
export type VoiceNote = "device" | "text" | null;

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

// Exact standalone requests only. Fragments, confirmations and dictation keep the full pause.
function isShortCommand(text: string) {
  const command = text
    .trim()
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/\s+/g, " ")
    .replace(/[.!?]+$/, "");
  return (
    /^(?:status(?: update)?|board status|where are we|catch me up|brief me|how are things|any blockers|what needs me|what's waiting on me)$/.test(
      command,
    ) ||
    /^what(?:'s| is) (?:the status|blocked|stuck|happening|running|going on|on the board|next)$/.test(
      command,
    ) ||
    /^(?:repeat that|say that again|what did you say|tell me more|who owns (?:it|that)|what would you do|what do you recommend|go back)$/.test(
      command,
    ) ||
    /^(?:show me|open) (?:(?:that|this) one|the (?:first|second|third) one)$/.test(command)
  );
}

// Only compare speech captured over playback (including the acoustic tail).
// Never remove a prefix from a correction or turn it into a standalone "yes".
function isPlaybackEcho(text: string, playback: string) {
  if (!playback) return false;
  const words = (line: string) =>
    line
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu)
      ?.join(" ") ?? "";
  const heard = words(text);
  const spoken = words(playback);
  if (!heard || !spoken) return false;
  return (" " + spoken + " ").includes(" " + heard + " ");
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
 * Hands-free local voice transport backed by Faster-Whisper STT and the local speech service
 * on the connected CodeWrench server with installed device speech as a fallback.
 * Supports sentence playback with one request at a time, barge-in interruption, and live audio metering.
 */
export function createLocalVoiceConnection(options: {
  transcribe: (audioBase64: string, sampleRate: number, signal: AbortSignal) => Promise<string>;
  /** `reply` names the spoken reply this text belongs to. */
  speak: (text: string, signal: AbortSignal, reply: string) => Promise<VoiceAudio>;
  onUtterance: (id: string, text: string, timing?: SpeechTiming) => void;
  onTranscript: (role: "User" | "Voice", text: string) => void;
  onState: (state: VoiceConnectionState) => void;
  onMeter?: (meter: LocalVoiceMeter) => void;
  onSpeechStart?: () => void;
  /** Words over a reply were dropped as the reply's own sound. `speechMs` is how much voice there was. */
  onUnclear?: (speechMs: number) => void;
  /** The first words of a reply can be heard. "One moment" while it is worked out does not count. */
  onSoundStarted?: () => void;
  useDeviceSpeech?: () => boolean;
  /**
   * The server has no listening service, so this device's own speech recognition hears the whole
   * call. No audio is sent anywhere, and nobody's voice is told apart.
   */
  deviceListens?: boolean;
  speechSpeed?: () => number;
  muted?: boolean;
  audio?: () => ElevenAudio;
  /** Turns on the conversation style: end-of-turn advice, faster interruption, one voice. */
  conversation?: {
    turnEnd: (
      audioBase64: string,
      sampleRate: number,
      signal: AbortSignal,
    ) => Promise<VoiceTurnEndAnswer>;
    /** True while a yes would confirm something. The full pause and a fresh transcript apply. */
    confirming: () => boolean;
    /** True while calls listen to one enrolled voice. Other people then can't cut in or hold a turn open. */
    locked?: () => boolean;
  };
  /** One voice for the whole of a reply, or none. Without it a stalled phrase goes to the device. */
  oneVoice?: {
    /** The natural voice: words that can't be spoken stay on screen, and the call goes on. */
    natural: boolean;
    onVoiceNote: (note: VoiceNote) => void;
  };
}) {
  let state: VoiceConnectionState = {
    phase: "connecting",
    message: "Connecting local voice…",
    seconds: 0,
    muted: options.muted ?? false,
    characters: 0,
    speaking: false,
    userSpeaking: false,
    transcribing: false,
  };
  // Only local Director calls provide the native-recognition policy, even on web.
  const director = options.useDeviceSpeech !== undefined;
  const { conversation, oneVoice, deviceListens = false } = options;
  const natural = oneVoice?.natural === true;
  const speechText = (text: string) => spokenText(text, natural ? Infinity : undefined);
  const frameSamples = conversation ? CONVERSATION_FRAME_SAMPLES : FRAME_SAMPLES;
  const frameMs = (frameSamples / SAMPLE_RATE) * 1000;
  // The limits below count standard frames.
  const frames = (standard: number) => (standard * FRAME_SAMPLES) / frameSamples;
  const previewAt = conversation
    ? CONVERSATION_PAUSE_CHUNKS
    : director
      ? DIRECTOR_PREVIEW_CHUNKS
      : PREVIEW_SILENCE_CHUNKS;
  let closed = false;
  let started = false;
  let audio: ElevenAudio | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let playbackDoneTimer: ReturnType<typeof setTimeout> | undefined;
  let connectedAt = 0;
  let speaking = false;
  let playbackEndsAt = 0;
  let stuckTimer: ReturnType<typeof setTimeout> | undefined;
  let devicePlaying = false;
  let echoUntil = 0;
  // PCM can be queued before the preceding phrase finishes. Only compare
  // microphone input with phrases that could actually be audible.
  const phrases: { words: string; starts: number; ends: number }[] = [];
  const audibleWords = () => {
    const now = Date.now();
    return phrases
      .filter((p) => p.starts <= now && now < p.ends + ECHO_TAIL_MS)
      .map((p) => p.words)
      .join(" ");
  };
  /** Only a conversation knows exactly what it plays. */
  const ownSound = conversation ? createOwnSound() : undefined;
  let captureOverlap = "";
  let candidateChunk: { bytes: Uint8Array; overlap: string } | undefined;
  let recognition = new AbortController();
  let playback = new AbortController();
  let prepared: PreparedSpeech | undefined;
  let inputGeneration = 0;
  const pending: {
    text?: string;
    timing?: SpeechTiming;
    held?: boolean;
    /** Somebody else asked for quiet. That is all they can do. */
    quiet?: boolean;
    /** Voice in words that sounded just like the reply they were said over. */
    unclearMs?: number;
  }[] = [];
  let live: LiveReply | undefined;

  let userSpeaking = false;
  /** This capture may be someone other than the enrolled person. The Director carries on until it is known. */
  let held = false;
  let voiceCheck: AbortController | undefined;
  let voiceCheckedAt = 0;
  /** Someone else was heard in this capture, so only the owner's own voice ends the hold now. */
  let someoneElse = false;
  let speechStartedAt = 0;
  let activeSpeechChunks = 0;
  let silentChunks = 0;
  let resumedAfterPause = false;
  let native: ReturnType<typeof startCallSpeech>;
  /** Utterances in a row this device's own recognition could not even begin on. */
  let deafTurns = 0;
  /** Requests that were dropped and are being sent again. */
  let dropped = 0;
  const finalizing = new Set<NonNullable<typeof native>>();
  let previewInFlight: Promise<string> | undefined;
  let preview: Preview | undefined;
  const preRoll: Uint8Array[] = [];
  const utteranceChunks: Uint8Array[] = [];
  const speakQueue: QueuedSpeechTurn[] = [];
  const spokenReplies = new Set<string>();

  const update = (patch: Partial<VoiceConnectionState>) => {
    state = { ...state, ...patch };
    options.onState(state);
  };

  /** Keeps the microphone and the sound going while a dropped request is sent again. */
  const retried = <A>(signal: AbortSignal, request: (now: Try) => Promise<A>) =>
    keepTrying(request, {
      signal,
      refused: refusedForGood,
      onWaiting: (waiting) => {
        dropped += waiting ? 1 : -1;
        if (!closed) update({ reconnecting: dropped > 0 });
      },
    });

  const emitMeter = (audioLevel: number, silenceProgress: number) => {
    options.onMeter?.({
      audioLevel: Math.max(0, Math.min(1, audioLevel)),
      silenceProgress: Math.max(0, Math.min(1, silenceProgress)),
    });
  };

  const listeningMessage = () =>
    pending.some((turn) => !turn.held)
      ? "Transcribing local voice…"
      : userSpeaking && !held
        ? "Listening…"
        : speaking || Date.now() < playbackEndsAt
          ? "Speaking…"
          : "Listening. Local voice ($0) active.";

  const schedulePlaybackIdleSync = () => {
    clearTimeout(playbackDoneTimer);
    const remainingMs = playbackEndsAt - Date.now();
    if (remainingMs <= 0) {
      if (!closed && state.phase === "connected" && !speaking && state.speaking) {
        update({ speaking: false, message: listeningMessage() });
        emitMeter(0, 0);
      }
      return;
    }
    playbackDoneTimer = setTimeout(() => {
      if (!closed && state.phase === "connected" && !speaking && Date.now() >= playbackEndsAt) {
        update({ speaking: false, message: listeningMessage() });
        emitMeter(0, 0);
      }
    }, remainingMs + 40);
  };

  // Only synthesize the first phrase. Playback still requires an explicit append
  // with matching words, even when the prediction is already available.
  const prepare = (phrase: string, reply: string): PreparedSpeech => {
    const startedAt = Date.now();
    const controller = new AbortController();
    const request = options.speak(
      phrase,
      AbortSignal.any([controller.signal, playback.signal]),
      reply,
    );
    void request.catch(() => {}); // Playback handles failure if the phrase is used.
    return { phrase, reply, startedAt, request, controller };
  };

  const discardPrediction = () => {
    prepared?.controller.abort();
    prepared = undefined;
  };

  /** What was played of the reply being spoken, up to this moment. */
  const heardSoFar = (reply: LiveReply) => {
    const now = Date.now();
    return heardText(
      reply.sentences
        .filter((sentence) => !sentence.filler)
        .map(({ text, audioMs, ends, complete, playing, phrase }) => ({
          text,
          audioMs,
          complete,
          playedMs:
            phrase && phrase.starts <= now
              ? audioMs - (complete && !playing ? 0 : Math.max(0, ends - now))
              : 0,
        })),
    );
  };

  /** Ends the reply once its sound did, or once its sound is `stuck`. */
  const settleLive = (stuck = false) => {
    const reply = live;
    if (!reply?.finished) return;
    const waiting = reply.sentences.filter((sentence) => sentence.playing > 0);
    clearTimeout(stuckTimer);
    if (waiting.length && !stuck) {
      // A suspended speaker never reports an end, and the next reply waits for this one.
      stuckTimer = setTimeout(
        () => settleLive(true),
        Math.max(0, playbackEndsAt - Date.now()) + STUCK_PLAYBACK_MS,
      );
      return;
    }
    if (waiting.length) {
      for (const sentence of waiting) {
        sentence.complete = false;
        delete sentence.phrase;
      }
      audio?.interrupt();
      playbackEndsAt = 0;
    }
    live = undefined;
    speaking = false;
    devicePlaying = false;
    const { onComplete, all, heard } = reply.finished;
    onComplete?.(all && !waiting.length, heard ?? heardSoFar(reply));
    if (closed) return;
    if (speakQueue.length) void speakNext();
    else schedulePlaybackIdleSync();
  };

  const readLiveOnDevice = async (reply: LiveReply, onComplete?: OnHeard) => {
    const read = localReader();
    const text = reply.sentences
      .filter((sentence) => !sentence.filler)
      .map((sentence) => sentence.text)
      .join(" ");
    if (!read || !text) {
      reply.voice = "none";
      oneVoice?.onVoiceNote("text");
      reply.finished = { onComplete, all: false, heard: "" };
      return settleLive();
    }
    oneVoice?.onVoiceNote("device");
    const { signal } = playback;
    const starts = Date.now();
    const audioMs = text.length * DEVICE_CHARACTER_MS;
    const phrase = { words: text, starts, ends: Infinity };
    reply.sentences.splice(0, reply.sentences.length, {
      text,
      filler: false,
      audioMs,
      ends: starts + audioMs,
      complete: false,
      playing: 0,
      phrase,
    });
    phrases.push(phrase);
    preRoll.length = 0;
    speaking = true;
    devicePlaying = true;
    if (!reply.answering) options.onSoundStarted?.();
    update({ speaking: true, message: "Speaking…" });
    const all = await read(text, options.speechSpeed?.() ?? 1, signal).then(
      () => true,
      () => false,
    );
    if (closed || signal.aborted || live !== reply) return;
    if (!all && natural) oneVoice?.onVoiceNote("text");
    phrase.ends = Date.now();
    echoUntil = Date.now() + ECHO_TAIL_MS;
    reply.finished = { onComplete, all, heard: all ? text : "" };
    settleLive();
  };

  const interruptSpeech = () => {
    const cut = live;
    const heard = cut ? heardSoFar(cut) : "";
    live = undefined;
    prepared = undefined;
    if (director && (devicePlaying || Date.now() < playbackEndsAt)) {
      const now = Date.now();
      echoUntil = now + ECHO_TAIL_MS;
      while (phrases.length && phrases.at(-1)!.starts > now) phrases.pop();
      for (const phrase of phrases) phrase.ends = Math.min(phrase.ends, now);
    }
    devicePlaying = false;
    playback.abort();
    playback = new AbortController();
    speakQueue.length = 0;
    speaking = false;
    playbackEndsAt = 0;
    clearTimeout(playbackDoneTimer);
    clearTimeout(stuckTimer);
    audio?.interrupt();
    if (!closed && state.phase === "connected" && state.speaking) {
      update({ speaking: false, message: listeningMessage() });
    }
    cut?.onCut(heard);
  };

  const resetCapture = () => {
    userSpeaking = false;
    held = false;
    voiceCheck?.abort();
    voiceCheck = undefined;
    voiceCheckedAt = 0;
    someoneElse = false;
    activeSpeechChunks = 0;
    silentChunks = 0;
    resumedAfterPause = false;
    candidateChunk = undefined;
    captureOverlap = "";
    native?.abort();
    native = undefined;
    preview = undefined;
    utteranceChunks.length = 0;
    emitMeter(0, 0);
  };

  // Invalidate continuations even if the server completed just before cancellation,
  // including blank-preview retries and results waiting behind an earlier turn.
  const discardInput = () => {
    inputGeneration++;
    recognition.abort();
    recognition = new AbortController();
    if (director) previewInFlight = undefined;
    discardPrediction();
    resetCapture();
    preRoll.length = 0;
    for (const stream of finalizing) stream.abort();
    finalizing.clear();
    pending.length = 0;
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    interruptSpeech();
    discardInput();
    audio?.dispose();
  };

  const fail = (message: string) => {
    if (closed) return;
    cleanup();
    update({
      phase: "error",
      message,
      speaking: false,
      userSpeaking: false,
      transcribing: false,
      reconnecting: false,
    });
  };

  const speakNext = async () => {
    if (
      closed ||
      state.phase !== "connected" ||
      speaking ||
      live ||
      (userSpeaking && !held) ||
      (director && pending.length) ||
      !speakQueue.length
    )
      return;
    speaking = true;
    const turn = speakQueue.shift()!;
    const { signal } = playback;
    const current = () => !closed && !signal.aborted;
    update({ speaking: true, message: "Speaking…" });
    try {
      const chunks = turn.chunks;
      for (let idx = 0; idx < chunks.length; idx += 1) {
        if (!current()) return;
        // Start the next request only once the previous audio is queued.
        // Time spent playing that audio does not count as a stall.
        const chunk = chunks[idx]!;
        const first = idx === 0 ? turn.first : undefined;
        const task = first ?? prepare(chunk, turn.reply);
        const request = task.request;
        const elapsed = first ? Date.now() - first.startedAt : 0;
        const queuedMs = Math.max(0, playbackEndsAt - Date.now());
        const stall = delay(
          oneVoice
            ? queuedMs + SERVER_VOICE_WAIT_MS
            : queuedMs +
                (director ? Math.max(0, DIRECTOR_FALLBACK_MS - elapsed) : LOCAL_FALLBACK_MS),
          signal,
        );
        let result;
        let refused = false;
        try {
          result = await Promise.race([request, stall.done]);
        } catch (error) {
          refused = natural && !speechUnreachable(error);
          // A failed prefetch must not speak over audio that is still playing.
          const remaining = playbackEndsAt - Date.now();
          if (remaining > 0 && current()) await delay(remaining, signal).done;
        } finally {
          stall.cancel();
        }
        if (!current()) return;
        // The voice never changes part way through a reply.
        if (!result && oneVoice && (idx > 0 || refused)) {
          task.controller.abort();
          oneVoice.onVoiceNote("text");
          if (idx === 0) options.onTranscript("Voice", turn.fullText);
          break;
        }
        const read = result ? null : localReader();
        if (!result && !read && natural) {
          task.controller.abort();
          oneVoice?.onVoiceNote("text");
          options.onTranscript("Voice", turn.fullText);
          break;
        }
        oneVoice?.onVoiceNote(read ? "device" : null);
        // Without an installed voice, keep the original server deadline.
        if (!result && !read)
          result = await retried(signal, (now) =>
            now.againAfterMs === undefined ? request : options.speak(chunk, now.signal, turn.reply),
          );
        if (!current()) return;
        const words = read ? chunks.slice(idx).join(" ") : chunk;
        let deviceDone: Promise<void> | undefined;
        if (director) {
          // Prefetch one phrase immediately, but don't synthesize a whole long
          // answer ahead of the listener or compare their mic with future words.
          const lead = playbackEndsAt - Date.now() - 100;
          if (lead > 0) await delay(lead, signal).done;
          if (!current()) return;
          while (phrases.length && phrases[0]!.ends + ECHO_TAIL_MS <= Date.now()) phrases.shift();
          preRoll.length = 0;
        }
        if (read) {
          task.controller.abort();
          if (director) phrases.push({ words, starts: Date.now(), ends: Infinity });
          devicePlaying = true;
          deviceDone = read(words, options.speechSpeed?.() ?? 1, signal);
        } else if (result) {
          const sampleRate = result.sampleRate || 24000;
          const pcmBytes = Math.floor((result.audioBase64.length * 3) / 4);
          const durationMs = Math.max(250, Math.round((pcmBytes / 2 / sampleRate) * 1000));
          const onComplete = idx === chunks.length - 1 ? turn.onComplete : undefined;
          audio?.play(result.audioBase64, sampleRate, onComplete);
          const starts = Math.max(Date.now(), playbackEndsAt);
          const audible = Math.max(Date.now() + 30, playbackEndsAt);
          ownSound?.played(base64ToBytes(result.audioBase64), sampleRate, audible);
          playbackEndsAt = audible + durationMs;
          if (director) phrases.push({ words, starts, ends: playbackEndsAt });
          if (director) echoUntil = playbackEndsAt + ECHO_TAIL_MS;
        }
        if (idx === 0) {
          options.onSoundStarted?.();
          options.onTranscript("Voice", turn.fullText);
        }
        if (!current()) return;
        update({
          characters: (state.characters ?? 0) + Array.from(words).length,
          speaking: true,
          message: "Speaking…",
        });
        if (deviceDone) {
          const read = await (natural
            ? deviceDone.then(
                () => true,
                () => false,
              )
            : deviceDone.then(() => true));
          if (!current()) return;
          if (read) turn.onComplete?.();
          else oneVoice?.onVoiceNote("text");
          devicePlaying = false;
          if (director) {
            phrases.at(-1)!.ends = Date.now();
            echoUntil = Date.now() + ECHO_TAIL_MS;
          }
          break;
        }
      }

      if (!current()) return;
      speaking = false;
      if (speakQueue.length > 0) {
        void speakNext();
      } else {
        schedulePlaybackIdleSync();
      }
    } catch {
      if (!current()) return;
      speaking = false;
      fail("Voice playback failed. Check the local speech service and try again.");
    }
  };

  const transcribe = async (chunks: Uint8Array[], signal = recognition.signal) =>
    options.transcribe(bytesToBase64(concatBytes(chunks)), SAMPLE_RATE, signal);

  /** What was said is lost for good if this fails, so it outlasts a dropped connection. */
  const transcribeWhole = (chunks: Uint8Array[]) =>
    retried(recognition.signal, ({ signal }) => transcribe(chunks, signal));

  // The speech count only increases within a capture. One more voiced chunk permanently
  // invalidates this request, but retaining it prevents another preview on the next pause.
  const currentPreview = () => (preview?.speechChunks === activeSpeechChunks ? preview : undefined);

  const startPreview = () => {
    if (deviceListens || native?.active || preview || previewInFlight || pending.length > 0) return;
    if (conversation?.confirming()) return;
    const longest = conversation ? MAX_UTTERANCE_CHUNKS : MAX_PREVIEW_CHUNKS;
    if (activeSpeechChunks < frames(MIN_SPEECH_CHUNKS) || utteranceChunks.length > frames(longest))
      return;
    const controller = new AbortController();
    const signal = AbortSignal.any([recognition.signal, controller.signal]);
    const recognize = async () => {
      if (!conversation) return transcribe(utteranceChunks, signal);
      const soFar = bytesToBase64(concatBytes(utteranceChunks));
      const answer = await conversation.turnEnd(soFar, SAMPLE_RATE, signal);
      candidate.silenceMs = answer.silenceMs;
      candidate.notOwner = isSomeoneElse(answer);
      candidate.stop = answer.stop === true;
      return answer.text;
    };
    const candidate: Preview = {
      controller,
      speechChunks: activeSpeechChunks,
      request: Promise.resolve(""),
      shortCommand: false,
    };
    candidate.request = recognize().catch(() => "");
    preview = candidate;
    previewInFlight = candidate.request;
    void candidate.request.then((text) => {
      if (previewInFlight === candidate.request) previewInFlight = undefined;
      candidate.shortCommand =
        candidate.speechChunks <= frames(MAX_COMMAND_SPEECH_CHUNKS) && isShortCommand(text);
      // A delayed complete clip may arrive between frames after the command
      // pause. Never promote a preview from another capture or resumed speech.
      if (director && currentPreview() === candidate && silentChunks >= pauseThreshold()) {
        commitUtterance();
      }
    });
  };

  /** The enrolled person is talking, or anyone is when the lock is off: the Director stops for them. */
  const yieldToSpeech = () => {
    if (live || speaking || Date.now() < playbackEndsAt || (director && speakQueue.length))
      interruptSpeech();
    options.onSpeechStart?.();
  };

  /** With the lock on: whose voice this is, and whether the owner is done while others talk on. */
  const checkVoice = () => {
    if (!conversation?.locked?.() || voiceCheck) return;
    const more = activeSpeechChunks - voiceCheckedAt;
    const early = held && !someoneElse && activeSpeechChunks <= frames(VOICE_TAIL_CHUNKS);
    if (more < frames(early ? VOICE_CHECK_CHUNKS : VOICE_CHECK_LATER_CHUNKS)) return;
    const controller = new AbortController();
    voiceCheck = controller;
    voiceCheckedAt = activeSpeechChunks;
    const signal = AbortSignal.any([recognition.signal, controller.signal]);
    const asked = utteranceChunks.length;
    const tooLong = delay(VOICE_CHECK_WAIT_MS, signal);
    const request = conversation
      .turnEnd(bytesToBase64(concatBytes(utteranceChunks)), SAMPLE_RATE, signal)
      .catch(() => undefined);
    void Promise.race([request, tooLong.done]).then((answer) => {
      tooLong.cancel();
      if (signal.aborted || voiceCheck !== controller) return;
      voiceCheck = undefined;
      if (answer === null) controller.abort();
      if (held) {
        const cutIn = mayCutIn(answer, { ms: activeSpeechChunks * frameMs, someoneElse });
        if (cutIn === "no") return forgetSomeoneElse();
        if (cutIn === "yes") {
          held = false;
          update({ userSpeaking: true, message: listeningMessage() });
          yieldToSpeech();
        }
      }
      if (!userSpeaking || answer?.quietMs === undefined) return;
      // The two looks at the voice can disagree. Then these are not the owner's words.
      if (isSomeoneElse(answer) || isBlankLocalTranscript(answer.text)) return;
      const confirming = conversation.confirming();
      const pause = confirming ? frames(SILENCE_COMMIT_CHUNKS) * frameMs : answer.silenceMs;
      if (answer.quietMs < pause) return;
      if (confirming) return commitUtterance({ quietMs: answer.quietMs });
      // The words cover what was sent. Anything said since belongs to the next turn.
      const since = utteranceChunks.slice(asked);
      commitUtterance({ quietMs: answer.quietMs, text: answer.text });
      for (const chunk of since) hearChunk(chunk);
    });
  };

  const forgetSomeoneElse = () => {
    someoneElse = true;
    const kept = frames(VOICE_TAIL_CHUNKS);
    if (utteranceChunks.length <= kept) return;
    utteranceChunks.splice(0, utteranceChunks.length - kept);
    speechStartedAt = Date.now() - kept * frameMs;
    // The speech count goes down here, so an earlier preview must not look current again.
    preview?.controller.abort();
    preview = previewInFlight = undefined;
    activeSpeechChunks = voiceCheckedAt = Math.min(activeSpeechChunks, kept);
  };

  /** `known` is the owner's turn as already heard, when others kept talking after it. */
  const commitUtterance = (known?: { readonly text?: string; readonly quietMs: number }) => {
    const generation = inputGeneration;
    const current = () => !closed && generation === inputGeneration;
    const early = conversation?.confirming() ? undefined : currentPreview();
    const endedAt = Date.now() - Math.max(silentChunks * frameMs, known?.quietMs ?? 0);
    const wasHeld = held;
    const startedAt = speechStartedAt;
    const overlap = captureOverlap;
    const chunks = utteranceChunks.slice();
    const stream =
      deviceListens || (native?.active && options.useDeviceSpeech?.()) ? native : undefined;
    if (stream) native = undefined;
    const speechMs = activeSpeechChunks * frameMs;
    const hadEnoughSpeech = activeSpeechChunks >= frames(MIN_SPEECH_CHUNKS);
    resetCapture();
    if (!current()) {
      stream?.abort();
      return;
    }
    if (!hadEnoughSpeech || !chunks.length || closed || state.phase !== "connected") {
      if (!closed && state.phase === "connected") {
        update({ userSpeaking: false, message: listeningMessage() });
      }
      void speakNext();
      return;
    }
    const turn: (typeof pending)[number] = { held: wasHeld };
    pending.push(turn);
    update({
      userSpeaking: false,
      transcribing: pending.some((waiting) => !waiting.held),
      message: listeningMessage(),
    });
    if (!current()) {
      stream?.abort();
      return;
    }
    // Join an in-flight request covering all speech. Only a blank or failed preview
    // needs a second pass with the complete trailing audio.
    const recognizeOnServer = () =>
      known?.text !== undefined
        ? Promise.resolve(known.text)
        : early
          ? early.request.then((text) =>
              current() && isBlankLocalTranscript(text) && !early.notOwner
                ? transcribeWhole(chunks)
                : text,
            )
          : transcribeWhole(chunks);
    /** This device is all there is to listen with, so words it misses are asked for again. */
    const recognizeHere = async () => {
      if (stream) finalizing.add(stream);
      const text = await stream?.final();
      if (stream) finalizing.delete(stream);
      if (!current()) return "";
      deafTurns = stream?.started ? 0 : deafTurns + 1;
      if (deafTurns > 1) throw new Error("This device could not listen.");
      if (!text && (!stream?.started || !isBlankLocalTranscript(stream.partial)))
        turn.unclearMs = speechMs;
      return text ?? "";
    };
    const recognize = async () => {
      if (deviceListens) return recognizeHere();
      if (stream) {
        finalizing.add(stream);
        const text = await stream.final();
        finalizing.delete(stream);
        if (!current()) return "";
        if (text && !isBlankLocalTranscript(text) && options.useDeviceSpeech?.()) return text;
      }
      return recognizeOnServer();
    };
    void recognize()
      .then((raw) => {
        if (!current()) return;
        // Requests run concurrently. A fast second answer cannot overtake
        // the first utterance or change the order of a spoken instruction.
        const complete = raw.trim();
        const stop = director && asksToStop(complete);
        const echo = !stop && isPlaybackEcho(raw, overlap);
        turn.text = (director && complete.length > 4000) || echo ? "" : complete.slice(0, 4000);
        turn.quiet = early?.stop === true || (stop && early?.notOwner === true);
        if (echo && !wasHeld && !early?.notOwner) turn.unclearMs = speechMs;
        if (conversation)
          turn.timing = {
            startedAt,
            endedAt,
            transcriptAt: Date.now(),
            ...(overlap ? { overReply: true } : {}),
          };
        while (pending[0]?.text !== undefined) {
          const { text = "", timing, held: unannounced, quiet, unclearMs } = pending.shift()!;
          if (unclearMs !== undefined && !pending.length) options.onUnclear?.(unclearMs);
          if (!current()) return;
          if (quiet) yieldToSpeech();
          else if (!isBlankLocalTranscript(text)) {
            if (unannounced) yieldToSpeech();
            if (!current()) return;
            options.onTranscript("User", text);
            if (!current()) return;
            if (timing) options.onUtterance(randomUUID(), text, timing);
            else options.onUtterance(randomUUID(), text);
            if (!current()) return;
          }
        }
        update({
          transcribing: pending.some((waiting) => !waiting.held),
          message: listeningMessage(),
        });
        void speakNext();
      })
      .catch(() => {
        if (!current()) return;
        fail(
          deviceListens
            ? DEVICE_CANNOT_LISTEN
            : "Local Faster-Whisper STT failed. Check that faster-whisper is running on this machine.",
        );
      });
  };

  const pauseThreshold = () => {
    if (conversation) {
      const pause = frames(SILENCE_COMMIT_CHUNKS);
      if (conversation.confirming()) return pause;
      const advice = currentPreview();
      if (advice?.silenceMs !== undefined) return Math.ceil(advice.silenceMs / frameMs);
      return pause;
    }
    const quickCommand =
      currentPreview()?.shortCommand ||
      (native?.active &&
        !resumedAfterPause &&
        activeSpeechChunks <= MAX_COMMAND_SPEECH_CHUNKS &&
        isShortCommand(native.partial));
    // A completed server preview can save another frame. A native
    // hypothesis still needs the normal command pause and a final result.
    return !quickCommand || (director && (resumedAfterPause || !options.useDeviceSpeech?.()))
      ? SILENCE_COMMIT_CHUNKS
      : director && !native?.active
        ? DIRECTOR_COMMAND_CHUNKS
        : COMMAND_COMMIT_CHUNKS;
  };

  const handleChunk = (base64Chunk: string) => {
    if (closed || state.phase !== "connected" || state.muted) return;
    hearChunk(base64ToBytes(base64Chunk));
  };

  const hearChunk = (bytes: Uint8Array) => {
    if (closed || state.phase !== "connected" || state.muted) return;
    const rms = pcm16Rms(bytes);
    const normalizedLevel = Math.min(1, rms / 0.14);
    const audioPlaying = speaking || Date.now() < playbackEndsAt;
    const overlap = director && (devicePlaying || Date.now() < echoUntil);
    const startThreshold = (director ? overlap : audioPlaying) ? BARGE_IN_RMS : IDLE_SPEECH_RMS;

    if (!userSpeaking) {
      // Confirm two consecutive frames before cutting off the Director. While
      // synthesis is pending the mic can still pick up a quiet correction.
      const first = candidateChunk;
      candidateChunk = undefined;
      const confirmed = director
        ? first &&
          rms >= (overlap ? BARGE_CONFIRM_RMS : SILENCE_RMS) &&
          !ownSound?.matches(concatBytes([first.bytes, bytes]), Date.now())
        : rms >= startThreshold;
      if (!confirmed) {
        if (overlap) preRoll.length = 0;
        if (director && rms >= startThreshold)
          candidateChunk = { bytes, overlap: overlap ? audibleWords() : "" };
        else if (!overlap) {
          preRoll.push(bytes);
          if (preRoll.length > frames(PRE_ROLL_CHUNKS)) preRoll.shift();
        }
        emitMeter(audioPlaying ? 0.35 : normalizedLevel * 0.45, 0);
        return;
      }
      discardPrediction();
      captureOverlap = first?.overlap || (overlap ? audibleWords() : "");
      held = conversation?.locked?.() === true;
      if (!held && (audioPlaying || (director && speakQueue.length))) interruptSpeech();
      userSpeaking = true;
      speechStartedAt = Date.now() - (first ? frameMs : 0);
      activeSpeechChunks = 1;
      silentChunks = 0;
      utteranceChunks.push(...preRoll, first?.bytes ?? bytes);
      preRoll.length = 0;
      emitMeter(normalizedLevel, 0);
      update({ userSpeaking: !held, message: listeningMessage() });
      if (!first) return;
      // Include the confirming frame below, including in native pre-roll.
    }

    utteranceChunks.push(bytes);
    native?.push(bytes);
    if (rms >= SILENCE_RMS) {
      if (silentChunks >= previewAt) resumedAfterPause = true;
      activeSpeechChunks++;
      preview?.controller.abort();
      if (conversation) preview = previewInFlight = undefined;
      if (activeSpeechChunks >= frames(MIN_SPEECH_CHUNKS)) checkVoice();
      if (activeSpeechChunks === frames(MIN_SPEECH_CHUNKS) && !held) {
        // A cough while the answer is on its way does not call it off; speech does.
        if (live) interruptSpeech();
        options.onSpeechStart?.();
        if (!userSpeaking) return;
        if (deviceListens || (!conversation && !pending.length && options.useDeviceSpeech?.())) {
          native = startCallSpeech(deviceListens);
          native?.push(concatBytes(utteranceChunks));
        }
      }
      silentChunks = 0;
      emitMeter(normalizedLevel, 0);
    } else {
      silentChunks++;
      // The bridge can accept every frame while recognition itself stalls.
      // Give it a third quiet frame before switching an empty stream to Whisper.
      if (
        !deviceListens &&
        silentChunks === PREVIEW_SILENCE_CHUNKS &&
        native?.active &&
        isBlankLocalTranscript(native.partial)
      ) {
        native.abort();
      }
      if (director ? silentChunks >= previewAt : silentChunks === previewAt) startPreview();
      const threshold = pauseThreshold();
      emitMeter(normalizedLevel * 0.3, silentChunks / threshold);
      if (silentChunks >= threshold) {
        commitUtterance();
        return;
      }
    }

    if (utteranceChunks.length >= frames(MAX_UTTERANCE_CHUNKS)) {
      commitUtterance();
    }
  };

  return {
    async start(opening?: string) {
      if (started || closed) return;
      started = true;
      update({ phase: "connecting", message: "Connecting local voice…" });
      try {
        audio = (options.audio ?? createElevenAudio)();
        audio.mute(state.muted);
        const ready = conversation
          ? audio.start(handleChunk, frameSamples)
          : audio.start(handleChunk);
        // Overlap only the opening phrase with microphone setup. The connection
        // must be live before any audio, transcript, or fallback can start.
        if (director && opening) {
          const fullText = speechText(opening);
          const chunks = splitDirectorSpeech(fullText);
          const first = chunks[0];
          if (first) {
            const reply = randomUUID();
            speakQueue.push({ reply, fullText, chunks, first: prepare(first, reply) });
          }
        }
        await ready;
        if (closed) return;
        // Some browsers populate installed voices asynchronously after the first lookup.
        localReader();
        connectedAt = Date.now();
        update({ phase: "connected", message: "Listening. Local voice ($0) active." });
        if (closed) return;
        timer = setInterval(
          () => update({ seconds: Math.floor((Date.now() - connectedAt) / 1000) }),
          1000,
        );
        if (director) void speakNext();
      } catch {
        fail("Could not start local voice. Check microphone permission and try again.");
      }
    },
    prepareSpeech(text: string) {
      if (!director || closed || state.phase !== "connected" || state.muted) return;
      const phrase = splitDirectorSpeech(speechText(text))[0];
      if (phrase !== prepared?.phrase) {
        discardPrediction();
        if (phrase) prepared = prepare(phrase, randomUUID());
      }
    },
    append(text: string, speak = false, delegationId?: string, onComplete?: () => void) {
      if (closed || !speak || state.phase !== "connected") return;
      const clean = speechText(text);
      if (!clean) return;
      if (director && delegationId) {
        // A retransmitted result must not resurrect interrupted speech. A new
        // prompt (including "repeat that") has its own id.
        if (spokenReplies.has(delegationId)) return;
        spokenReplies.add(delegationId);
      }
      if (speakQueue.length >= 8) {
        fail("Too many spoken updates. Check the thread, then resume the call.");
        return;
      }
      const chunks = director ? splitDirectorSpeech(clean) : splitSpeechIntoChunks(clean);
      if (chunks.length === 0) return;
      const first = prepared?.phrase === chunks[0] ? prepared : undefined;
      if (!first) discardPrediction();
      else prepared = undefined;
      speakQueue.push({
        reply: first?.reply ?? randomUUID(),
        fullText: clean,
        chunks,
        first,
        onComplete,
      });
      void speakNext();
    },
    /**
     * Speaks one reply while it is still being written. `onCut` gets the words that were played
     * when the person talks over it, or when anything else stops it early.
     */
    openReply(onCut: (heard: string) => void) {
      if (closed || state.phase !== "connected") return null;
      interruptSpeech();
      const reply: LiveReply = {
        sentences: [],
        onCut,
        started: false,
        voice: "server",
      };
      live = reply;
      const current = () => !closed && live === reply;
      return {
        sentence(index: number, text: string, filler: boolean) {
          if (!current()) return;
          reply.sentences[index] = {
            text,
            filler,
            audioMs: 0,
            ends: 0,
            complete: false,
            playing: 0,
          };
        },
        audio(index: number, audioBase64: string, sampleRate: number) {
          const sentence = reply.sentences[index];
          if (!current() || !sentence || reply.voice !== "server") return;
          const sound = base64ToBytes(audioBase64);
          const durationMs = (sound.length / 2 / sampleRate) * 1000;
          if (!durationMs) return;
          sentence.playing++;
          audio?.play(audioBase64, sampleRate, () => {
            sentence.playing--;
            if (current()) settleLive();
          });
          const starts = Math.max(Date.now() + 30, playbackEndsAt);
          ownSound?.played(sound, sampleRate, starts);
          playbackEndsAt = starts + durationMs;
          echoUntil = playbackEndsAt + ECHO_TAIL_MS;
          sentence.audioMs += durationMs;
          sentence.ends = playbackEndsAt;
          if (sentence.phrase) sentence.phrase.ends = playbackEndsAt;
          else {
            while (phrases.length && phrases[0]!.ends + ECHO_TAIL_MS <= Date.now()) phrases.shift();
            sentence.phrase = { words: sentence.text, starts, ends: playbackEndsAt };
            phrases.push(sentence.phrase);
            update({ characters: (state.characters ?? 0) + Array.from(sentence.text).length });
          }
          if (!reply.started) {
            reply.started = true;
            preRoll.length = 0;
            oneVoice?.onVoiceNote(null);
          }
          if (!sentence.filler && !reply.answering) {
            reply.answering = true;
            options.onSoundStarted?.();
          }
          if (!speaking) {
            speaking = true;
            update({ speaking: true, message: "Speaking…" });
          }
        },
        spoken(index: number, ok: boolean, refused = false) {
          const sentence = reply.sentences[index];
          if (!current() || !sentence) return;
          sentence.complete = ok;
          if (ok || reply.voice !== "server") return;
          // The device may speak a whole reply, never the rest of one.
          reply.voice = reply.started || refused ? "none" : "device";
          if (reply.voice === "none") oneVoice?.onVoiceNote("text");
        },
        /** Nothing more is coming. `onComplete` runs once it was played, and says if all of it was. */
        finish(onComplete?: OnHeard) {
          if (!current() || reply.finished) return;
          if (
            reply.voice === "device" ||
            (reply.voice === "server" && reply.sentences.length > 0 && !reply.started)
          )
            return void readLiveOnDevice(reply, onComplete);
          reply.finished = {
            onComplete,
            all:
              reply.voice === "server" &&
              reply.sentences.every((sentence) => sentence.filler || sentence.complete),
          };
          settleLive();
        },
      };
    },
    // Call before switching destinations or superseding speech with typed input.
    // interrupt() alone is playback-only and is also used from onUtterance.
    cancelPending() {
      if (closed) return;
      discardInput();
      interruptSpeech();
      update({ userSpeaking: false, transcribing: false, message: listeningMessage() });
    },
    interrupt() {
      discardPrediction();
      if (
        director &&
        !closed &&
        (speaking || live || Date.now() < playbackEndsAt || speakQueue.length)
      ) {
        interruptSpeech();
      }
    },
    mute(muted: boolean) {
      if (!closed) {
        audio?.mute(muted);
        if (muted) discardInput();
        update({
          muted,
          userSpeaking: userSpeaking && !held,
          transcribing: pending.length > 0,
          message: listeningMessage(),
        });
        if (muted) void speakNext();
      }
    },
    resumeAudio: async () => {
      if (!closed) await audio?.resume();
    },
    end() {
      if (!closed) {
        cleanup();
        update({
          phase: "ended",
          message: "Call ended. Your agent can keep working.",
          speaking: false,
          userSpeaking: false,
          transcribing: false,
          reconnecting: false,
        });
      }
    },
    dispose: cleanup,
  };
}
