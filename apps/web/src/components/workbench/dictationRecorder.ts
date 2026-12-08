import { openDictationInput, readDictationInput } from "./dictationInput";
import {
  bridgeNativeSpeech,
  classifyNativeSpeechError,
  nativeSpeechErrorText,
  parseNativeSpeechError,
  type NativeSpeech,
} from "./appleDictation";
import { decidePreview } from "./dictationPreview";
import { audioLevel, createSilenceDetector } from "./silenceDetector";

export type DictationState = "idle" | "starting" | "recording" | "transcribing" | "recoverable";

export interface DictationSnapshot {
  readonly state: DictationState;
  readonly error: string;
  /** Friendly name of the Whisper model in use, once a recording has started. */
  readonly model: string;
  /** The words heard so far while recording. Not the draft: the final text arrives through `onTranscript`. */
  readonly live: string;
  /** Legacy UI field: bounded windows keep previews running, so this remains false. */
  readonly previewPaused: boolean;
  /** Actual microphone RMS (0..1). Zero when the engine cannot provide metering. */
  readonly rms?: number;
  readonly elapsedMs?: number;
  /** Capture has stopped; these bounded audio windows need an explicit recovery decision. */
  readonly recovery?: { readonly failedWindows: number; readonly bytes: number } | null;
}

export interface DictationHandlers {
  /** Live draft updates are delivered synchronously, before a final can replace them. */
  readonly onLive?: ((text: string) => void) | undefined;
  /** The final text of a recording the user stopped. Never called for a cancelled or abandoned one. */
  readonly onTranscript: (text: string) => void;
  /** The user discarded this recording; anything shown for it should be removed. */
  readonly onCancel?: (() => void) | undefined;
}

export interface DictationStartOptions {
  /** Stop and transcribe by itself once the speaker pauses. */
  readonly autoStopOnSilence?: boolean | undefined;
}

export interface DictationRecoveryAudio {
  readonly id: string;
  /** An independent playable WebM container, retained until retry, discard, or cancellation. */
  readonly blob: Blob;
}

export interface DictationRecorder {
  readonly getSnapshot: () => DictationSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  /** Opens the microphone and starts recording. Does nothing while a recording is under way. */
  readonly start: (options?: DictationStartOptions) => Promise<void>;
  /** Stops recording and transcribes it; the text arrives through `onTranscript`. */
  readonly stop: () => void;
  /** Starts when idle, stops when recording, and ignores the moments in between. */
  readonly toggle: () => void;
  /** Discards the recording or the transcription in flight. */
  readonly cancel: () => void;
  readonly retryFailedAudio: () => Promise<void>;
  readonly getFailedAudio: () => readonly DictationRecoveryAudio[];
  /** Keep recognized text and explicitly discard audio that could not be transcribed. */
  readonly discardFailedAudio: () => void;
  /** Marks the recorder in use. Call once when it mounts, and `dispose` when it goes away. */
  readonly attach: () => void;
  /** Stops the microphone and drops anything still in flight. */
  readonly dispose: () => void;
}

const DICTATION_UNAVAILABLE_MESSAGE =
  "Local voice-to-chat is available in the updated CodeWrench desktop app.";
export const DICTATION_WINDOW_MS = 15_000;
const MAX_PENDING_WINDOWS = 4;
// Desktop allows 30s conversion + 120s inference, plus process cleanup. IPC can
// outlive those limits (for example while native process cleanup is stuck).
const TRANSCRIPTION_TIMEOUT_MS = 165_000;
const TRANSCRIPTION_TIMEOUT_MESSAGE =
  "Local transcription timed out. Your audio is kept. Retry or export it; if this repeats, restart CodeWrench and try a smaller Whisper model.";

function boundedTranscription<T>(work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(
      () => reject(new Error(TRANSCRIPTION_TIMEOUT_MESSAGE)),
      TRANSCRIPTION_TIMEOUT_MS,
    );
    work.then(resolve, reject).finally(() => clearTimeout(deadline));
  });
}
const SILENCE_POLL_MS = 100;
const MAX_WINDOW_BYTES = 1024 * 1024;

/** The message of a failed desktop call without Electron's "Error invoking remote method" and error-name prefixes. */
export function dictationErrorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  const message = error.message
    .replace(/^Error invoking remote method '[^']*':\s*/u, "")
    .replace(/^(?:[A-Za-z]*Error:\s*)+/u, "")
    .trim();
  return message || fallback;
}

const IDLE: DictationSnapshot = {
  state: "idle",
  error: "",
  model: "",
  live: "",
  previewPaused: false,
  rms: 0,
  elapsedMs: 0,
  recovery: null,
};

/**
 * One dictation session at a time: opens the microphone, records in one-second chunks, shows
 * live words while recording and delivers the final text to `onTranscript` after `stop`.
 * Plain TypeScript with no React, so a button, a keyboard shortcut or a voice command can all
 * drive it. Browser and desktop-bridge globals are read when a recording starts.
 *
 * Two engines sit behind it. The desktop app says which one applies (`status.engine`). Apple's
 * on-device speech listens to the microphone in the Mac app itself: no `getUserMedia`, no
 * MediaRecorder, words stream in as `live`, and `stop` delivers the final text. If Apple's engine
 * cannot start because it is unavailable (helper missing, language unsupported), Whisper takes
 * over for that recording; if the user denied permission it is reported instead, since Whisper
 * would hide a problem they can fix. Silence auto-stop uses the helper's own silence signal.
 */
export function createDictationRecorder(
  handlers: () => DictationHandlers,
  now: () => number = () => performance.now(),
  nativeSpeech: () => NativeSpeech | undefined = bridgeNativeSpeech,
): DictationRecorder {
  let snapshot = IDLE;
  const listeners = new Set<() => void>();
  const set = (patch: Partial<DictationSnapshot>) => {
    const keys = Object.keys(patch) as (keyof DictationSnapshot)[];
    if (keys.every((key) => snapshot[key] === patch[key])) return;
    const liveChanged = patch.live !== undefined && patch.live !== snapshot.live;
    snapshot = { ...snapshot, ...patch };
    // Do not defer draft writes to a React effect: a final or Send can otherwise
    // overtake the preview and append the same recording a second time.
    if (liveChanged) handlers().onLive?.(snapshot.live);
    listeners.forEach((listener) => listener());
  };

  let recorder: MediaRecorder | null = null;
  let stream: MediaStream | null = null;
  let stopCapture: (() => void) | null = null;
  let recoveryControls: {
    retry: () => Promise<void>;
    audio: () => readonly DictationRecoveryAudio[];
    discard: () => void;
    clear: () => void;
  } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let elapsedTimer: ReturnType<typeof setInterval> | null = null;
  const stopClock = () => {
    if (elapsedTimer) clearInterval(elapsedTimer);
    elapsedTimer = null;
    set({ rms: 0 });
  };
  const startClock = () => {
    stopClock();
    const startedAt = now();
    elapsedTimer = setInterval(() => set({ elapsedMs: Math.max(0, now() - startedAt) }), 100);
  };
  // A recording belongs to the generation it started in; cancelling or unmounting moves on.
  let generation = 0;
  let busy = false;
  let attached = true;

  let stopListeningForSilence: (() => void) | null = null;
  // The running Apple-engine session, if that is the engine in use.
  let apple: {
    readonly native: NativeSpeech;
    readonly unsubscribe: () => void;
    readonly active: () => boolean;
    stopping: boolean;
  } | null = null;

  const discardApple = () => {
    const session = apple;
    apple = null;
    if (!session) return;
    session.unsubscribe();
    void session.native.cancel().catch(() => undefined);
  };

  const stopApple = () => {
    const session = apple;
    if (!session || session.stopping || snapshot.state !== "recording") return;
    session.stopping = true;
    session.unsubscribe();
    if (timer) clearTimeout(timer);
    stopClock();
    set({ state: "transcribing" });
    void session.native
      .stop()
      .then((text) => {
        if (!session.active()) return;
        if (text.trim()) handlers().onTranscript(text);
        else set({ error: "No speech was recognized. Check your microphone input and try again." });
        set({ live: "" });
      })
      .catch((error) => {
        if (!session.active()) return;
        const failure = parseNativeSpeechError(dictationErrorMessage(error, ""));
        set({ error: nativeSpeechErrorText(failure.code, failure.message) });
      })
      .finally(() => {
        if (apple === session) apple = null;
        if (session.active()) {
          busy = false;
          set({ state: "idle" });
        }
      });
  };

  // "started": listening. "fallback": Apple's engine is unavailable, use Whisper.
  // "ended": failed with a message shown, or the recording was cancelled meanwhile.
  const startApple = async (
    native: NativeSpeech,
    options: DictationStartOptions | undefined,
    active: () => boolean,
  ): Promise<"started" | "fallback" | "ended"> => {
    // Subscribed before starting so words spoken right away are not missed.
    let starting = true;
    let endedDuringStart = false;
    const session = {
      native,
      active,
      stopping: false,
      unsubscribe: native.onEvent((event) => {
        if (!active()) return;
        if (event.type === "level") {
          set({ rms: Number.isFinite(event.rms) ? Math.max(0, Math.min(1, event.rms)) : 0 });
        } else if (event.type === "partial") {
          set({ live: event.text.trim() });
        } else if (event.type === "final") {
          set({ live: event.text.trim() });
          if (starting) endedDuringStart = true;
          else stopApple();
        } else if (event.type === "silence") {
          if (options?.autoStopOnSilence) stopApple();
        } else if (snapshot.live) {
          // Keep heard words and the error even when termination precedes the start IPC result.
          set({ error: nativeSpeechErrorText(event.code, event.message) });
          if (starting) endedDuringStart = true;
          else stopApple();
        } else {
          generation++;
          busy = false;
          discardApple();
          stopTracks();
          set({ state: "idle", error: nativeSpeechErrorText(event.code, event.message) });
        }
      }),
    };
    apple = session;
    try {
      await native.start();
    } catch (error) {
      if (apple === session) {
        apple = null;
        session.unsubscribe();
      }
      if (!active()) return "ended";
      const failure = parseNativeSpeechError(dictationErrorMessage(error, ""));
      if (classifyNativeSpeechError(failure.code) === "unavailable") return "fallback";
      busy = false;
      set({ state: "idle", error: nativeSpeechErrorText(failure.code, failure.message) });
      return "ended";
    }
    if (!active()) {
      // Cancelled while the system permission prompt was up.
      // Cancellation already released this session. A late start result must
      // never cancel the replacement now using the same native bridge.
      if (apple === session) {
        apple = null;
        session.unsubscribe();
        void native.cancel().catch(() => undefined);
      }
      return "ended";
    }
    starting = false;
    set({ state: "recording" });
    if (endedDuringStart) stopApple();
    else startClock();
    return "started";
  };

  const stopTracks = () => {
    stopClock();
    stopListeningForSilence?.();
    stopListeningForSilence = null;
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
    if (timer) clearTimeout(timer);
  };

  // Watches the microphone level beside the recording and stops it after a pause in speech.
  const listenToMicrophone = (media: MediaStream, autoStop: boolean) => {
    if (typeof AudioContext === "undefined") return;
    const audio = new AudioContext();
    if (audio.state === "suspended") void audio.resume().catch(() => undefined);
    // Register disposal before constructing the graph: unsupported audio devices can
    // throw here after creating a context, and must not leak it across retries.
    stopListeningForSilence = () => {
      void audio.close().catch(() => undefined);
    };
    const analyser = audio.createAnalyser();
    analyser.fftSize = 1024;
    audio.createMediaStreamSource(media).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const finished = createSilenceDetector();
    const poll = setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      const level = Math.min(1, audioLevel(samples));
      set({ rms: level });
      if (autoStop && finished(level, now())) stopCapture?.();
    }, SILENCE_POLL_MS);
    stopListeningForSilence = () => {
      clearInterval(poll);
      void audio.close().catch(() => undefined);
    };
  };

  const start = async (options?: DictationStartOptions) => {
    if (busy) return;
    busy = true;
    const current = ++generation;
    const active = () => attached && current === generation;
    set({
      error: "",
      live: "",
      previewPaused: false,
      rms: 0,
      elapsedMs: 0,
      recovery: null,
      state: "starting",
    });
    const bridge = window.desktopBridge;
    const transcribe = bridge?.transcribeDictation;
    const getStatus = bridge?.getDictationStatus;
    if (!transcribe || !getStatus) {
      busy = false;
      set({ state: "idle", error: DICTATION_UNAVAILABLE_MESSAGE });
      return;
    }
    try {
      const setup = await getStatus();
      if (!active()) return;
      let whisper = { available: setup.available, model: setup.model, reason: setup.reason };
      const native = setup.engine === "apple" ? nativeSpeech() : undefined;
      if (native) {
        set({ model: setup.model });
        const outcome = await startApple(native, options, active);
        if (outcome !== "fallback") return;
        // Whisper's own readiness, since the status described Apple's engine.
        whisper = {
          available: setup.whisperReason == null,
          model: setup.whisperModel ?? "",
          reason: setup.whisperReason ?? null,
        };
      }
      if (!whisper.available) {
        throw new Error(whisper.reason ?? "Local dictation is not configured.");
      }
      set({ model: whisper.model });
      const media = await openDictationInput(readDictationInput());
      if (!active()) {
        media.getTracks().forEach((track) => track.stop());
        return;
      }
      stream = media;
      const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : "audio/webm";
      // Each window is an independent WebM container. MediaRecorder chunks from the
      // middle of a recording cannot be decoded without retaining its entire prefix.
      const words: string[] = [];
      let nextWindow = 0;
      let pendingWindows = 0;
      let openWindows = 0;
      let ending = false;
      let finalQueue = Promise.resolve();
      let previewing = false;
      let transcriptionStalled = false;
      let stopWindow: (() => void) | null = null;
      const publish = () => {
        if (active()) set({ live: words.filter(Boolean).join(" ") });
      };
      const finishRecording = () => {
        if (!active() || ending) return;
        ending = true;
        stopTracks();
        set({ state: "transcribing" });
        stopWindow?.();
      };
      stopCapture = finishRecording;
      const failedAudio = new Map<number, Blob>();
      const finalize = () => {
        if (!active() || !ending || openWindows !== 0) return;
        if (failedAudio.size) {
          set({
            state: "recoverable",
            recovery: {
              failedWindows: failedAudio.size,
              bytes: [...failedAudio.values()].reduce((size, audio) => size + audio.size, 0),
            },
          });
          return;
        }
        const text = words.filter(Boolean).join(" ");
        if (text) handlers().onTranscript(text);
        else if (!snapshot.error)
          set({ error: "No speech was recognized. Check your microphone input and try again." });
        busy = false;
        stopCapture = null;
        recorder = null;
        recoveryControls = null;
        set({ state: "idle", live: "", recovery: null });
      };
      const finishTranscript = () => {
        void finalQueue.finally(finalize);
      };
      const transcribeWindow = async (index: number, audio: Blob, retry = false) => {
        if (!active()) return;
        try {
          if (transcriptionStalled) throw new Error(TRANSCRIPTION_TIMEOUT_MESSAGE);
          const text = await boundedTranscription(
            audio
              .arrayBuffer()
              .then((buffer) => (active() ? transcribe(new Uint8Array(buffer)) : "")),
          );
          if (!active()) return;
          if (!text.trim())
            throw new Error("No speech was detected. Check your microphone input and try again.");
          words[index] = text.trim();
          // A delayed recorder flush can add audio while a retry is in flight.
          // Only retire the exact audio this request transcribed.
          if (!failedAudio.has(index) || failedAudio.get(index) === audio)
            failedAudio.delete(index);
          if (failedAudio.size === 0) set({ error: "" });
          publish();
        } catch (error) {
          if (!active()) return;
          const message = dictationErrorMessage(error, "Transcription failed.");
          if (message === TRANSCRIPTION_TIMEOUT_MESSAGE) transcriptionStalled = true;
          // An intermediate no-speech window is a normal pause. An explicit retry
          // keeps failed audio until it succeeds or the user chooses to discard it.
          if (!retry && !ending && message.startsWith("No speech was detected")) return;
          if (!failedAudio.has(index)) failedAudio.set(index, audio);
          set({ error: message });
          finishRecording();
        }
      };
      recoveryControls = {
        audio: () => [...failedAudio].map(([index, blob]) => ({ id: `${current}-${index}`, blob })),
        clear: () => failedAudio.clear(),
        retry: async () => {
          if (!active() || snapshot.state !== "recoverable") return;
          set({ state: "transcribing", error: "" });
          transcriptionStalled = false;
          for (const [index, audio] of failedAudio) {
            if (!active()) return;
            await transcribeWindow(index, audio, true);
          }
          finalize();
        },
        discard: () => {
          if (!active() || snapshot.state !== "recoverable") return;
          failedAudio.clear();
          set({ error: "" });
          finalize();
        },
      };
      const startWindow = () => {
        const capture = new MediaRecorder(media, { mimeType });
        recorder = capture;
        const index = nextWindow++;
        let chunks: Blob[] = [];
        let size = 0;
        const startedAt = now();
        let lastPreviewStart: number | null = null;
        let lastPreviewMs: number | null = null;
        let closed = false;
        let incompleteCapture = false;
        let stopDeadline: ReturnType<typeof setTimeout> | null = null;
        const closeCapture = () => {
          if (closed || stopDeadline !== null) return;
          stopDeadline = setTimeout(() => {
            if (!active() || closed) return;
            set({
              error:
                "Microphone did not finish recording. Your captured audio is kept; retry or export it, then check your microphone and restart CodeWrench.",
            });
            finishRecording();
            finishWindow(true);
          }, 5_000);
          if (capture.state === "recording") capture.stop();
        };
        stopWindow = closeCapture;
        const rotate = () => {
          if (!active() || ending || closed) return;
          if (pendingWindows >= MAX_PENDING_WINDOWS) {
            set({
              error:
                "Transcription cannot keep up with the microphone. The words heard so far are kept; stop and try a faster model.",
            });
            finishRecording();
            return;
          }
          if (timer) clearTimeout(timer);
          // Open the next container before closing this one, keeping the mic stream live.
          try {
            startWindow();
          } catch (error) {
            recorder = capture;
            set({
              error: dictationErrorMessage(error, "Microphone recording stopped unexpectedly."),
            });
            finishRecording();
            return;
          }
          closeCapture();
        };
        capture.addEventListener("dataavailable", (event) => {
          if (!active()) return;
          if (closed) {
            const retained = incompleteCapture ? failedAudio.get(index) : undefined;
            if (retained && event.data.size) {
              failedAudio.set(index, new Blob([retained, event.data], { type: mimeType }));
              if (snapshot.state === "recoverable") finalize();
            }
            return;
          }
          if (event.data.size) {
            chunks.push(event.data);
            size += event.data.size;
          }
          if (capture.state !== "recording" || ending) return;
          if (size >= MAX_WINDOW_BYTES) {
            rotate();
            return;
          }
          const at = now();
          if (
            decidePreview({
              recordedMs: at - startedAt,
              sinceLastStartMs: lastPreviewStart === null ? null : at - lastPreviewStart,
              lastPassMs: lastPreviewMs,
              inFlight: previewing || pendingWindows > 0,
              chunkCount: chunks.length,
            }) !== "start"
          )
            return;
          previewing = true;
          lastPreviewStart = at;
          void boundedTranscription(
            new Blob(chunks, { type: mimeType })
              .arrayBuffer()
              .then((buffer) =>
                active() && !closed
                  ? transcribe(new Uint8Array(buffer), { preview: true })
                  : undefined,
              ),
          )
            .then((text) => {
              if (active() && capture.state === "recording" && !closed && !ending && text?.trim()) {
                words[index] = text.trim();
                set({ error: "" });
                publish();
              }
            })
            .catch((error) => {
              if (!active() || closed || ending) return;
              const message = dictationErrorMessage(error, "Live transcription failed.");
              // Silence and a preview replaced by final audio are expected. Other failures
              // must be visible even while the microphone is still receiving sound.
              if (
                message.startsWith("No speech was detected") ||
                message === "A final transcription is waiting." ||
                message === "A newer preview replaced this one."
              )
                return;
              set({ error: `${message} Stop recording to retry the captured audio.` });
            })
            .finally(() => {
              lastPreviewMs = now() - at;
              previewing = false;
            });
        });
        capture.addEventListener("error", () => {
          if (!active()) return;
          set({
            error: "Microphone recording stopped unexpectedly. The words heard so far are kept.",
          });
          finishRecording();
          // Some browsers report an error after making the recorder inactive.
          if (capture.state !== "recording" && !closed) finishWindow();
        });
        const finishWindow = (incomplete = false) => {
          if (closed) return;
          if (stopDeadline !== null) clearTimeout(stopDeadline);
          closed = true;
          openWindows--;
          if (!active()) {
            chunks = [];
            return;
          }
          const audio = new Blob(chunks, { type: mimeType });
          chunks = [];
          if (incomplete) {
            incompleteCapture = true;
            failedAudio.set(index, audio);
            if (ending && openWindows === 0) finishTranscript();
            return;
          }
          pendingWindows++;
          finalQueue = finalQueue.then(async () => {
            try {
              await transcribeWindow(index, audio);
            } finally {
              pendingWindows--;
            }
          });
          if (ending && openWindows === 0) finishTranscript();
        };
        capture.addEventListener("stop", () => finishWindow(), { once: true });
        capture.start(1000);
        openWindows++;
        timer = setTimeout(rotate, DICTATION_WINDOW_MS);
      };
      startWindow();
      // A revoked permission or unplugged microphone must not leave a phantom recording.
      media.getTracks().forEach((track) =>
        track.addEventListener(
          "ended",
          () => {
            if (!active() || ending) return;
            set({ error: "Microphone disconnected. The words heard so far are kept." });
            finishRecording();
          },
          { once: true },
        ),
      );
      // Metering is optional; an AudioContext unavailable here must not prevent capture.
      try {
        listenToMicrophone(media, options?.autoStopOnSilence ?? false);
      } catch {
        stopListeningForSilence?.();
        stopListeningForSilence = null;
        set({ rms: 0 });
      }
      set({ state: "recording" });
      startClock();
    } catch (error) {
      if (!active()) return;
      generation++;
      busy = false;
      if (recorder?.state === "recording") recorder.stop();
      recorder = null;
      stopCapture = null;
      stopTracks();
      if (attached) {
        set({
          state: "idle",
          error: dictationErrorMessage(error, "Microphone access failed."),
        });
      }
    }
  };

  const stop = () => {
    if (apple) stopApple();
    else stopCapture?.();
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start,
    stop,
    retryFailedAudio: () => recoveryControls?.retry() ?? Promise.resolve(),
    getFailedAudio: () => recoveryControls?.audio() ?? [],
    discardFailedAudio: () => recoveryControls?.discard(),
    toggle: () => {
      if (snapshot.state === "idle") void start();
      else if (snapshot.state === "recording") stop();
    },
    cancel: () => {
      generation++;
      busy = false;
      recoveryControls?.clear();
      recoveryControls = null;
      // Cancelling discards what Apple's engine heard; stopping would deliver it.
      if (apple) discardApple();
      if (recorder?.state === "recording") recorder.stop();
      recorder = null;
      stopCapture = null;
      stopTracks();
      handlers().onCancel?.();
      set({ live: "", previewPaused: false, recovery: null, state: "idle" });
    },
    attach: () => {
      attached = true;
    },
    dispose: () => {
      attached = false;
      generation++;
      busy = false;
      recoveryControls?.clear();
      recoveryControls = null;
      discardApple();
      if (recorder?.state === "recording") recorder.stop();
      recorder = null;
      stopCapture = null;
      stopTracks();
      handlers().onLive?.("");
    },
  };
}
