import { asksToStop, mayCutIn } from "@t3tools/client-runtime/voice-conversation/one-voice";
import type { VoiceTurnEndAnswer } from "@t3tools/contracts";
import { requireOptionalNativeModule } from "expo";
import { randomUUID } from "expo-crypto";
import { AppState, Platform } from "react-native";

/** How often to ask whose voice it is: at first, and once someone else was recognized. */
const WHOSE_MS = 250;
const WHOSE_LATER_MS = 1_000;
/** No answer in this time counts as no lock, so the Director can always be stopped. */
const WHOSE_WAIT_MS = 2_500;
/** Kept of someone else's voice, in case the enrolled person has just started. */
const TAIL_MS = 2_000;
/** Silence after which the next voice is a new one. */
const NEW_VOICE_MS = 1_000;
/** A question may begin with "Pause" itself. The Director goes on after it, someone stopping it not. */
const OWN_STOP_MS = 600;

export interface VoiceAudio {
  readonly audioBase64: string;
  readonly sampleRate: number;
}

/** For a call that listens to one enrolled voice. */
export interface OneVoice {
  readonly locked: () => boolean;
  readonly ask: (audio: VoiceAudio, signal: AbortSignal) => Promise<VoiceTurnEndAnswer | null>;
}

/** The end of 16-bit mono audio, cut where both a sample and a base64 group begin. */
export function lastMs(audio: VoiceAudio, ms: number): VoiceAudio {
  const wanted = (ms / 1000) * audio.sampleRate * 2;
  const extra = (audio.audioBase64.length / 4) * 3 - wanted;
  return extra < 6
    ? audio
    : { ...audio, audioBase64: audio.audioBase64.slice(Math.floor(extra / 6) * 8) };
}

interface SpeechSample {
  id: string;
  db: number;
  text: string;
  final: boolean;
  failed?: boolean;
}

export interface DirectorSpeechModule {
  start(id: string, monitoring: boolean): Promise<boolean>;
  promote(id: string): Promise<void>;
  cancel(id: string): Promise<void>;
  finish(id: string): Promise<{ text: string; uri?: string | null }>;
  addListener(event: "onCall", listener: (event: PhoneCallEvent) => void): { remove(): void };
  addListener(event: "onSpeech", listener: (sample: SpeechSample) => void): { remove(): void };
  /** Carries nothing: ask `ringStatus` and `takeStartRequest` what changed. */
  addListener(event: "onRing", listener: () => void): { remove(): void };
  // Newer builds only. This code also reaches older ones, over the air.
  /** The last seconds of an open turn as 16-bit mono samples, without ending it. */
  snapshot?(id: string): Promise<{ audioBase64: string; sampleRate: number } | null>;
  beginCall?(id: string): Promise<{ started: boolean; reason?: string }>;
  endCall?(id: string): Promise<void>;
  setCallMuted?(id: string, muted: boolean): Promise<void>;
  answerPing?(id: string): Promise<void>;
  queueAudio?(
    id: string,
    utterance: string,
    audioBase64: string,
    sampleRate: number,
  ): Promise<boolean>;
  endAudio?(id: string, utterance: string): Promise<void>;
  stopAudio?(id: string, utterances: readonly string[]): Promise<void>;
  /** A call is open that iOS may know nothing of, so a ring must count the phone as busy. */
  setInAppCall?(active: boolean): Promise<void>;
  ringStatus?(): Promise<RingStatus>;
  /** The server knows how this ring ended. */
  forgetRing?(id: string): Promise<void>;
  /** True once after Siri, the Action button or the app icon asked for a call. */
  takeStartRequest?(): Promise<boolean>;
}

/** A ring says nothing about itself: these are opaque ids. */
export interface Ring {
  ringId: string;
  environmentId: string;
  topicId?: string;
}

export interface RingStatus {
  /** Where Apple delivers this phone's rings. Missing until iOS hands it out. */
  token?: string;
  /** Answered on the phone and still "connecting" there, until this app joins the call. */
  answered?: Ring;
  /** Rings that ended without a call and have not been forgotten. */
  outcomes: ReadonlyArray<Ring & { outcome: string }>;
}

export type PhoneCallEvent =
  | {
      type: "playback";
      utterance: string;
      state: "started" | "ended" | "stopped" | "failed";
    }
  /** Off while another call or Siri has the audio. */
  | { type: "audio"; id: string; on: boolean }
  | { type: "muted"; id: string; muted: boolean }
  /** Unanswered pings end the call, so a stuck app cannot leave the microphone open. */
  | { type: "ping"; id: string }
  | { type: "ended"; id: string; by: string };

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function playbackFilter(playback: () => string) {
  let known: string | undefined;
  let vocabulary = new Set<string>();
  let pairs = new Set<string>();
  return (text: string) => {
    // A reply that is still being written gains words while it plays.
    const said = playback();
    if (said !== known) {
      known = said;
      const tokens = words(said);
      vocabulary = new Set(tokens);
      pairs = new Set(tokens.slice(1).map((word, i) => tokens[i] + " " + word));
    }
    const heard = words(text);
    const novel = heard.filter((word) => !vocabulary.has(word)).length;
    const mixed = heard.some((word, i) => i > 0 && pairs.has(heard[i - 1] + " " + word));
    // Stopping playback is reversible. Never cut a phrase out of a mixed
    // hypothesis and turn the remaining words into an instruction.
    return {
      own: novel === 0,
      /** One wrong word is how a loudspeaker's echo looks. More than that was said by someone. */
      foreign: novel >= 2,
      interrupt: asksToStop(text) || novel >= 2 || (novel > 0 && !mixed),
      submit: !mixed && novel > heard.length * 0.4 && !asksToStop(text),
      /**
       * A request for quiet, also behind an echo of what is being said. When that has the same word
       * in it, only the word by itself counts.
       */
      quiet: () => {
        if (asksToStop(text)) return true;
        if (novel === 0) return false;
        const parts = text.trim().split(/\s+/u);
        const from = parts.findIndex((part) => !words(part).every((word) => vocabulary.has(word)));
        return from > 0 && asksToStop(parts.slice(from).join(" "));
      },
    };
  };
}

export function directorSpeechBridge() {
  return Platform.OS === "ios"
    ? requireOptionalNativeModule<DirectorSpeechModule>("T3DirectorSpeech")
    : null;
}

export type DirectorStream = NonNullable<Awaited<ReturnType<typeof openDirectorStream>>>;

export const inBackground = () => Platform.OS === "ios" && AppState.currentState === "background";

export async function openDirectorStream(
  monitor?: {
    playback: () => string;
    interrupt: () => void;
    oneVoice?: OneVoice;
    /** A question is being read out: a request for quiet may cut in, and nothing else. */
    stopOnly?: () => boolean;
  },
  signal?: AbortSignal,
  /** A phone call may listen while the app is not on screen. */
  inPhoneCall?: () => boolean,
) {
  const mayListen = inPhoneCall ?? (() => !inBackground());
  if (signal?.aborted || !mayListen()) return null;
  const bridge = directorSpeechBridge();
  if (!bridge) return null;
  const id = randomUUID();
  let state: "starting" | "monitoring" | "listening" | "closed" = "starting";
  let sample: { at: number; db: number } | undefined;
  let failed = false;
  let lastText = "";
  let changedAt = 0;
  let voicedAt = 0;
  let voicedMs = 0;
  let interrupted = false;
  let overReply = false;
  let silenced = false;
  /** Enough voice for a stop to count, once it is sure not to be the Director's own word. */
  let stopVoiced = false;
  /** Somebody else asked for quiet, by what the server heard. */
  let toldToStop = false;
  /** The phone's own recognizer heard the request for quiet that cut in. */
  let heardStop = false;
  /** The server knew the voice that cut in as the enrolled one, or as another. */
  let speaker: VoiceTurnEndAnswer["speaker"];
  const stopOnly = () => monitor?.stopOnly?.() === true;
  const classify = monitor ? playbackFilter(monitor.playback) : null;

  let heardFrom = 0;
  let someoneElse = false;
  // Probably the enrolled person, but not clearly enough to stop the Director in mid-sentence.
  let doubtful = false;
  let asking = false;
  let askedAt = 0;
  const cutIn = () => {
    interrupted = true;
    overReply = Boolean(monitor?.playback().trim());
    silenced = stopOnly();
    monitor?.interrupt();
  };
  const askWhose = (oneVoice: OneVoice, at: number) => {
    if (asking || at - askedAt < (someoneElse ? WHOSE_LATER_MS : WHOSE_MS)) return;
    asking = true;
    askedAt = at;
    const from = heardFrom;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, WHOSE_WAIT_MS);
    });
    const answered = snapshot().then(
      (audio) => audio && oneVoice.ask(lastMs(audio, at - from + 500), controller.signal),
    );
    void Promise.race([answered, waited])
      .catch(() => null)
      .then((answer) => {
        clearTimeout(timer);
        asking = false;
        if (state !== "monitoring" || interrupted || from !== heardFrom) return;
        speaker = answer?.speaker;
        if (answer?.stop) {
          toldToStop = true;
          return cutIn();
        }
        if (stopOnly()) {
          if (answer && asksToStop(answer.text)) cutIn();
          return;
        }
        const may = mayCutIn(answer, { ms: at - from, someoneElse });
        if (may === "yes") {
          if (answer?.speaker === "owner") someoneElse = false;
          return cutIn();
        }
        doubtful = may === "wait" && answer?.speaker === "owner";
        if (may === "wait") return;
        someoneElse = true;
        heardFrom = Math.max(heardFrom, at - TAIL_MS);
      });
  };
  const snapshot = async () => {
    if (state === "starting" || state === "closed" || !bridge.snapshot) return null;
    return bridge.snapshot(id).catch(() => null);
  };
  const subscription = bridge.addListener("onSpeech", (event) => {
    if (event.id !== id || state === "closed") return;
    if (event.failed) {
      failed = true;
      return;
    }
    if (failed || !Number.isFinite(event.db)) return;
    const at = Date.now();
    sample = { at, db: event.db };
    if (lastText !== event.text) {
      lastText = event.text;
      changedAt = at;
    }
    if (!monitor || state !== "monitoring" || interrupted) return;
    const quietOnly = stopOnly();
    const heard = event.text ? classify?.(event.text) : undefined;
    if (heard && !(quietOnly ? heard.quiet() : heard.interrupt)) {
      voicedMs = 0;
      voicedAt = 0;
      stopVoiced = false;
      return;
    }
    if (event.db >= -34) {
      const gap = at - voicedAt;
      if (gap > NEW_VOICE_MS) {
        heardFrom = at;
        someoneElse = doubtful = false;
        speaker = undefined;
      }
      voicedMs = gap <= 180 ? voicedMs + gap : 0;
      voicedAt = at;
    }
    if (quietOnly) {
      if (!event.text.trim()) return;
      if (at - voicedAt <= 500 && voicedMs >= 120) stopVoiced = true;
      if (stopVoiced && (!heard?.own || at - changedAt >= OWN_STOP_MS)) {
        heardStop = true;
        cutIn();
      }
      return;
    }
    // Done talking: the words are worth hearing, even if the voice never got clear.
    if (doubtful && voicedAt > 0 && at - voicedAt > 500) return cutIn();
    // A partial is only evidence to stop the speaker. It is never a turn.
    if (at - voicedAt > 500 || voicedMs < 120) return;
    if (!event.text.trim()) return;
    const { oneVoice } = monitor;
    heardStop = asksToStop(event.text);
    if (oneVoice?.locked() && !heardStop) askWhose(oneVoice, at);
    else cutIn();
  });

  function close() {
    state = "closed";
    subscription.remove();
    signal?.removeEventListener("abort", abort);
  }
  const cancel = async () => {
    if (state === "closed") return;
    close();
    await bridge.cancel(id).catch(() => {});
  };
  const abort = () => {
    void cancel();
  };
  signal?.addEventListener("abort", abort);
  try {
    if (!(await bridge.start(id, Boolean(monitor))) || failed || signal?.aborted || !mayListen()) {
      await cancel();
      return null;
    }
  } catch {
    await cancel();
    return null;
  }
  signal?.removeEventListener("abort", abort);
  state = monitor ? "monitoring" : "listening";
  return {
    cancel,
    get sample() {
      return sample;
    },
    get failed() {
      return failed;
    },
    get lastVoice() {
      return voicedAt;
    },
    // Shorten the silence window only for a stable, complete navigation
    // question. Partial text cannot dispatch a command.
    get quickQuestion() {
      return (
        Date.now() - changedAt >= 220 &&
        /^(?:show me (?:that|this) one|who owns (?:it|that)|what would you do|what do you recommend|what(?:'s|’s| is) next|what about the next one)[?.!]?$/i.test(
          lastText.trim(),
        )
      );
    },
    /** What is recognized so far. Only a hint for how long to wait, never a turn. */
    get partial() {
      return lastText.trim();
    },
    get interrupted() {
      return interrupted;
    },
    /** It cut into something that could be heard, and not into the silence before an answer. */
    get overReply() {
      return overReply;
    },
    /** It only stopped a question from being read out. The question still waits. */
    get silenced() {
      return silenced;
    },
    get toldToStop() {
      return toldToStop;
    },
    get heardStop() {
      return heardStop;
    },
    /**
     * Whether a person must have said this, and not the Director's own loudspeaker. A known voice
     * settles it; without one the words have to be more than an echo with a word heard wrong.
     */
    fromSomeone: (text: string) =>
      speaker ? speaker === "owner" : !classify || classify(text).foreign,
    /** The voice that cut in was last known to be somebody else's. */
    get someoneElse() {
      return someoneElse;
    },
    /** When the voice that cut in began. */
    get voiceFrom() {
      return heardFrom;
    },
    /** What was heard of this turn so far, or null where this build cannot say. */
    snapshot,
    /**
     * False for words that may be the Director's own, picked up while it was talking. Those are
     * never a turn, whoever transcribed them.
     */
    accepts: (text: string) => !classify || classify(text).submit,
    async promote() {
      if (failed || state !== "monitoring" || !interrupted) return false;
      state = "listening";
      try {
        await bridge.promote(id);
        return !failed;
      } catch {
        return false;
      }
    },
    async finish() {
      if (state !== "listening") return null;
      close();
      try {
        const result = await bridge.finish(id);
        const text = result.text.trim();
        return {
          // Only a phone call keeps the start of an interruption in its recording.
          uri: monitor && !inPhoneCall ? null : (result.uri ?? null),
          text: !classify || classify(text).submit ? text : "",
          /** Everything it recognized, also what is no turn. */
          raw: text,
        };
      } catch {
        await bridge.cancel(id).catch(() => {});
        return null;
      }
    },
  };
}
