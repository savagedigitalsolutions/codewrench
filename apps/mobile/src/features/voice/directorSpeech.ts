import type {
  PreparedVoiceTranscription,
  VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import { soundsUnfinished } from "@t3tools/shared/spokenTurn";

// Limit the silence before playback. A prefetched chunk gets the whole
// preceding sentence to arrive before this timer starts.
const PLAYBACK_WAIT_MS = 1_100;
// With one voice per reply, a late clip is waited for instead of replaced.
const ONE_VOICE_WAIT_MS = 6_000;
const TRANSCRIPTION_WAIT_MS = 12_000;
/** From the first dropped request: half a minute of tries, and the time the last one gets. */
const TRANSCRIPTION_RETRY_MS = 45_000;

export class DirectorTranscriptionTimeout extends Error {
  constructor() {
    super("Voice transcription timed out.");
  }
}

async function waitFor<T>(
  result: Promise<T>,
  milliseconds: number,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (signal?.aborted) return undefined;
  let cancel: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      result,
      new Promise<undefined>((resolve) => {
        cancel = () => resolve(undefined);
        signal?.addEventListener("abort", cancel);
        timer = setTimeout(cancel, milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (cancel) signal?.removeEventListener("abort", cancel);
  }
}

/** Resolves true only when every word was heard, in whichever voice. */
export async function playDirectorSpeech(input: {
  chunks: readonly string[];
  current: () => boolean;
  preview: boolean;
  /**
   * When given, the voice never changes part way: the device reads the whole text or none of it,
   * and this reports that the rest is only on screen.
   */
  onUnspoken?: () => void;
  basicVoiceOnly?: () => boolean;
  signal?: AbortSignal;
  preparePlayback: () => Promise<void>;
  /** Null when it could not be had. False when the voice refused, and nothing else may read it. */
  synthesize: (text: string, signal: AbortSignal) => Promise<string | null | false>;
  /** Both resolve true only when they played to the end. */
  play: (clip: string, length: number) => Promise<boolean>;
  speakOnDevice: (text: string) => Promise<boolean>;
}): Promise<boolean> {
  let heard = true;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const withoutClip = async (index: number, refused = false) => {
    if (!input.current() || input.signal?.aborted) return false;
    if (!input.onUnspoken || (index === 0 && !refused)) {
      const read = await input.speakOnDevice(input.chunks.slice(index).join(" "));
      if (read || !input.current() || input.signal?.aborted) return read && heard;
    }
    input.onUnspoken?.();
    return false;
  };
  input.signal?.addEventListener("abort", cancel, { once: true });
  try {
    const fetch = (chunk: string) => input.synthesize(chunk, controller.signal).catch(() => null);
    let next: Promise<string | null | false> | undefined;
    for (const [index, chunk] of input.chunks.entries()) {
      if (!input.current() || input.signal?.aborted) return false;
      const pending = next ?? fetch(chunk);
      // Start the synthesis deadline while Expo hands off the audio session.
      // Neither a clip nor the device fallback may play until the mic is closed.
      const opening = index === 0;
      const speech = waitFor(
        pending,
        input.preview ? 8_000 : input.onUnspoken ? ONE_VOICE_WAIT_MS : PLAYBACK_WAIT_MS,
        input.signal,
      ).then((clip) => {
        // Check the installed voices after discovery has had time to finish.
        // Only extend an opening timeout when basic speech is the alternative.
        if (
          clip === undefined &&
          opening &&
          !input.preview &&
          !input.signal?.aborted &&
          input.current() &&
          input.basicVoiceOnly?.()
        ) {
          return waitFor(pending, 500, input.signal);
        }
        return clip;
      });
      const [clip] = await Promise.all([
        speech.then((value) => {
          if (!value) cancel();
          return value;
        }),
        opening ? input.preparePlayback() : undefined,
      ]);
      if (!input.current() || input.signal?.aborted) return false;
      if (!clip) return await withoutClip(index, clip === false);
      // Give the first sentence priority over prefetch on a busy voice server.
      const following = input.chunks[index + 1];
      next = following ? fetch(following) : undefined;
      let ended: boolean;
      try {
        ended = await input.play(clip, chunk.length);
      } catch {
        cancel();
        return await withoutClip(index);
      }
      if (!ended) {
        // It broke off after it began: the words are not said twice, and not counted as heard.
        heard = false;
        if (input.onUnspoken) {
          if (input.current() && !input.signal?.aborted) input.onUnspoken();
          return false;
        }
      }
    }
    return heard;
  } finally {
    input.signal?.removeEventListener("abort", cancel);
    cancel();
  }
}

const SPEECH_PAUSE_MS = 360;
const SHORT_REPLY_MIN_MS = 180;
const SHORT_REPLY_MAX_MS = 900;
const SHORT_REPLY_SILENCE_MS = 540;
const WORK_SILENCE_MS = 720;
const DIRECTOR_SILENCE_MS = 950;
export const APPROVAL_SILENCE_MS = 1050;
const UNFINISHED_SILENCE_MS = 1800;
const ASKED_SILENCE_MS = 600;

// One turn per authorized recording. Native preparation can install language
// assets, so wait for speech before starting it. Audio needs a finalized file.
export function createDirectorSpeechTurn(getTranscriber: () => VoiceTranscriber | null) {
  const controller = new AbortController();
  let pending: Promise<PreparedVoiceTranscription | null> | undefined;
  let firstSpeechAt: number | undefined;
  let lastSpeechAt: number | undefined;
  let uninterrupted = true;
  let samples = 0;
  let awaitingApproval = false;

  async function prepareLocal() {
    try {
      return (await getTranscriber()?.prepare({ signal: controller.signal })) ?? null;
    } catch {
      return null;
    }
  }

  function prepare() {
    return (pending ??= prepareLocal());
  }

  return {
    prepare,
    signal: controller.signal,
    cancel: () => controller.abort(),
    /** When the first word of this turn was heard. */
    startedAt: () => firstSpeechAt,
    noteSpeech(now: number, pendingApproval: boolean) {
      firstSpeechAt ??= now;
      samples++;
      // A pause followed by more speech suggests the speaker needs thinking time.
      awaitingApproval ||= pendingApproval;
      if (lastSpeechAt !== undefined) {
        if (now - lastSpeechAt >= SPEECH_PAUSE_MS) uninterrupted = false;
        else if (!awaitingApproval && !pending) void prepare();
      }
      lastSpeechAt = now;
    },
    /**
     * `partial` is the live text of a conversation turn, which says more than the clock does.
     * `askedMs` is the pause advised by the server after listening to the turn itself.
     */
    silenceProgress(
      now: number,
      workThread: boolean,
      quickQuestion = false,
      partial?: string,
      askedMs?: number,
    ) {
      if (firstSpeechAt === undefined || lastSpeechAt === undefined) return null;
      const duration = lastSpeechAt - firstSpeechAt;
      const short =
        uninterrupted &&
        samples >= 3 &&
        duration >= SHORT_REPLY_MIN_MS &&
        duration <= SHORT_REPLY_MAX_MS;
      const finishMs = awaitingApproval
        ? APPROVAL_SILENCE_MS
        : quickQuestion && uninterrupted && !workThread
          ? 420
          : (askedMs ??
            (partial && soundsUnfinished(partial)
              ? UNFINISHED_SILENCE_MS
              : short
                ? SHORT_REPLY_SILENCE_MS
                : partial && uninterrupted && /[?]$/.test(partial)
                  ? ASKED_SILENCE_MS
                  : workThread
                    ? WORK_SILENCE_MS
                    : DIRECTOR_SILENCE_MS));
      return Math.min(1, Math.max(0, now - lastSpeechAt) / finishMs);
    },
  };
}

export function isBlankTranscript(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (/^[\s.,!?…-]+$/.test(trimmed)) return true;
  if (/^\[[^\]]*\]$/.test(trimmed)) return true;
  if (/^\([^)]*\)$/.test(trimmed)) return true;
  return false;
}

// A successful server response, including detected silence, is authoritative
// until a nonempty on-device result wins. Never submit two turns for one clip.
export async function transcribeDirectorSpeech(input: {
  /** `onDropped` gives a request that was dropped, and is sent again, the time that takes. */
  server: (signal: AbortSignal, onDropped: () => void) => Promise<string>;
  device: (signal: AbortSignal) => Promise<string | null>;
  /** The phone's own words count only once the server has failed. */
  serverFirst: boolean;
  signal?: AbortSignal;
}): Promise<string> {
  if (input.signal?.aborted) return "";
  const controller = new AbortController();
  let expire = () => {};
  const deadline = new Promise<undefined>((resolve) => {
    expire = () => resolve(undefined);
  });
  let timer = setTimeout(expire, TRANSCRIPTION_WAIT_MS);
  let dropped = false;
  const onDropped = () => {
    if (dropped || controller.signal.aborted) return;
    dropped = true;
    clearTimeout(timer);
    timer = setTimeout(expire, TRANSCRIPTION_RETRY_MS);
  };
  async function recognize() {
    const server = input.server(controller.signal, onDropped).then(
      (text) => ({ ok: true as const, text }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    if (input.serverFirst) {
      const response = await server;
      if (response.ok) return response.text;
      // The server never refused these words, so the phone's may not approve in their place.
      if (dropped) throw new DirectorTranscriptionTimeout();
    }
    if (controller.signal.aborted) return "";
    const device = input.device(controller.signal).then(
      (text) => (text === null || isBlankTranscript(text) ? null : text.trim()),
      () => null,
    );
    const result = await Promise.race([server, device]);
    if (typeof result === "string") return result;
    const response = result ?? (await server);
    if (response.ok) return response.text;
    const fallback = await device;
    if (fallback !== null) return fallback;
    throw response.error;
  }
  try {
    // Bound the entire race. A deadline is never a server rejection that could
    // authorize a speculative on-device confirmation.
    input.signal?.addEventListener("abort", expire);
    const text = await Promise.race([recognize(), deadline]);
    if (input.signal?.aborted) return "";
    if (text === undefined) throw new DirectorTranscriptionTimeout();
    return text;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", expire);
    controller.abort();
  }
}
