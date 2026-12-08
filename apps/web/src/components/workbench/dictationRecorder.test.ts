import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { DesktopNativeDictationEvent } from "@t3tools/contracts";
import type { NativeSpeech } from "./appleDictation";
import {
  createDictationRecorder,
  dictationErrorMessage,
  DICTATION_WINDOW_MS,
} from "./dictationRecorder";

class FakeMediaRecorder extends EventTarget {
  static isTypeSupported() {
    return true;
  }
  static instances: FakeMediaRecorder[] = [];
  static delayStops = false;
  state = "inactive";
  constructor() {
    super();
    FakeMediaRecorder.instances.push(this);
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    if (!FakeMediaRecorder.delayStops) this.dispatchEvent(new Event("stop"));
  }
  /** One second of audio arrives. */
  chunk() {
    this.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob(["audio"]) }));
  }
}
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
/** Lets promise callbacks (blob reads, bridge calls) run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const transcribe = vi.fn();
const status = vi.fn();
let clock = 0;
const onTranscript = vi.fn();
const onCancel = vi.fn();
const make = () =>
  createDictationRecorder(
    () => ({ onTranscript, onCancel }),
    () => clock,
  );
const recording = () => FakeMediaRecorder.instances.at(-1)!;
/** Starts a recording and waits until the microphone is open. */
const begin = async (recorder: ReturnType<typeof make>) => {
  await recorder.start();
  expect(recorder.getSnapshot().state).toBe("recording");
};

beforeEach(() => {
  clock = 0;
  FakeMediaRecorder.instances = [];
  FakeMediaRecorder.delayStops = false;
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [] }) },
  });
  vi.stubGlobal("window", {
    desktopBridge: { getDictationStatus: status, transcribeDictation: transcribe },
  });
  status.mockResolvedValue({ available: true, model: "Whisper Large v3 Turbo", reason: null });
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("sends live passes as previews and the stopped recording as a final", async () => {
  transcribe.mockResolvedValueOnce("hello wor").mockResolvedValueOnce("hello world");
  const recorder = make();
  await begin(recorder);
  expect(recorder.getSnapshot().model).toBe("Whisper Large v3 Turbo");
  clock = 1000;
  recording().chunk();
  clock = 2000;
  recording().chunk();
  await settle();
  expect(transcribe).toHaveBeenCalledWith(expect.any(Uint8Array), { preview: true });
  expect(recorder.getSnapshot().live).toBe("hello wor");

  recorder.stop();
  await settle();
  // The final call carries no preview flag, so the desktop app never drops it.
  expect(transcribe).toHaveBeenLastCalledWith(expect.any(Uint8Array));
  expect(onTranscript).toHaveBeenCalledExactlyOnceWith("hello world");
  expect(recorder.getSnapshot()).toMatchObject({ state: "idle", live: "" });
});

it("waits 1.5 times as long as a slow pass before starting the next preview", async () => {
  const first = deferred<string>();
  transcribe.mockReturnValueOnce(first.promise).mockResolvedValue("more words");
  const recorder = make();
  await begin(recorder);
  clock = 1000;
  recording().chunk();
  clock = 2000;
  recording().chunk();
  await settle();
  expect(transcribe).toHaveBeenCalledTimes(1);

  // A pass is still running: later chunks do not start another.
  clock = 3000;
  recording().chunk();
  clock = 6000;
  first.resolve("first words");
  await settle();
  recording().chunk();
  await settle();
  // The pass took 4 s and started at 2 s, so the next may not start before 8 s: not yet at 6 s.
  expect(transcribe).toHaveBeenCalledTimes(1);

  clock = 8000;
  recording().chunk();
  await settle();
  expect(transcribe).toHaveBeenCalledTimes(2);
});

it("keeps previews running after a minute", async () => {
  transcribe.mockResolvedValue("some words");
  const recorder = make();
  await begin(recorder);
  clock = 10_000;
  recording().chunk();
  clock = 11_000;
  recording().chunk();
  await settle();
  expect(recorder.getSnapshot()).toMatchObject({ live: "some words", previewPaused: false });

  clock = 61_000;
  recording().chunk();
  await settle();
  expect(recorder.getSnapshot().previewPaused).toBe(false);
  expect(transcribe).toHaveBeenCalledTimes(2);
});

it("retains failed audio until explicit discard, then lets the user start again", async () => {
  transcribe.mockRejectedValueOnce(
    new Error(
      "Error invoking remote method 'desktop:dictation-transcribe': DictationError: Local transcription could not finish.",
    ),
  );
  const recorder = make();
  await begin(recorder);
  recorder.stop();
  await settle();
  expect(recorder.getSnapshot()).toMatchObject({
    state: "recoverable",
    error: "Local transcription could not finish.",
  });
  expect(onTranscript).not.toHaveBeenCalled();
  expect(recorder.getFailedAudio()).toHaveLength(1);
  recorder.discardFailedAudio();
  expect(recorder.getFailedAudio()).toHaveLength(0);
  await begin(recorder);
  expect(FakeMediaRecorder.instances).toHaveLength(2);
  expect(recorder.getSnapshot().error).toBe("");
});

it("toggles between recording and transcribing, and ignores the moments in between", async () => {
  const final = deferred<string>();
  transcribe.mockReturnValueOnce(final.promise);
  const recorder = make();
  recorder.toggle();
  expect(recorder.getSnapshot().state).toBe("starting");
  recorder.toggle();
  expect(FakeMediaRecorder.instances).toHaveLength(0);
  await settle();
  expect(recorder.getSnapshot().state).toBe("recording");

  recorder.toggle();
  expect(recorder.getSnapshot().state).toBe("transcribing");
  recorder.toggle();
  expect(recorder.getSnapshot().state).toBe("transcribing");
  final.resolve("done");
  await settle();
  expect(onTranscript).toHaveBeenCalledExactlyOnceWith("done");
});

it("cancelling discards the recording and its transcript", async () => {
  const final = deferred<string>();
  transcribe.mockReturnValueOnce(final.promise);
  const recorder = make();
  await begin(recorder);
  recorder.stop();
  recorder.cancel();
  final.resolve("never wanted");
  await settle();
  expect(onCancel).toHaveBeenCalledOnce();
  expect(onTranscript).not.toHaveBeenCalled();
  expect(recorder.getSnapshot().state).toBe("idle");
});

it("reports a desktop build without dictation by name", async () => {
  vi.stubGlobal("window", {});
  const recorder = make();
  await recorder.start();
  expect(recorder.getSnapshot()).toMatchObject({
    state: "idle",
    error: "Local voice-to-chat is available in the updated CodeWrench desktop app.",
  });
});

it("strips Electron's wrapper from error messages", () => {
  expect(
    dictationErrorMessage(
      new Error(
        "Error invoking remote method 'desktop:dictation-transcribe': Error: No speech was detected.",
      ),
      "fallback",
    ),
  ).toBe("No speech was detected.");
  expect(dictationErrorMessage(new Error("Permission denied"), "fallback")).toBe(
    "Permission denied",
  );
  expect(dictationErrorMessage("nope", "fallback")).toBe("fallback");
});

// Apple's on-device engine, behind the same recorder.
const appleStatus = {
  available: true,
  model: "Apple on-device speech",
  reason: null,
  engine: "apple",
  appleAvailable: true,
  whisperReason: null,
  whisperModel: "Whisper Large v3 Turbo",
};
const fakeNative = () => {
  let listener: (event: DesktopNativeDictationEvent) => void = () => undefined;
  const native = {
    start: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    stop: vi.fn<() => Promise<string>>().mockResolvedValue("hello world"),
    cancel: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    onEvent: vi.fn((next: typeof listener) => {
      listener = next;
      return () => {
        listener = () => undefined;
      };
    }),
  };
  return { native, emit: (event: DesktopNativeDictationEvent) => listener(event) };
};
const makeApple = (native: NativeSpeech) =>
  createDictationRecorder(
    () => ({ onTranscript, onCancel }),
    () => clock,
    () => native,
  );

it("Apple engine: shows live words, delivers the final on stop, and never opens the microphone itself", async () => {
  Object.assign(window, { localStorage: { getItem: () => "usb-mic" } });
  status.mockResolvedValue(appleStatus);
  const { native, emit } = fakeNative();
  const recorder = makeApple(native);
  await begin(recorder);
  expect(recorder.getSnapshot().model).toBe("Apple on-device speech");
  emit({ type: "partial", text: " hello wor " });
  expect(recorder.getSnapshot().live).toBe("hello wor");

  recorder.stop();
  expect(recorder.getSnapshot().state).toBe("transcribing");
  await settle();
  expect(onTranscript).toHaveBeenCalledExactlyOnceWith("hello world");
  expect(recorder.getSnapshot()).toMatchObject({ state: "idle", live: "" });
  expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  expect(FakeMediaRecorder.instances).toHaveLength(0);
  expect(transcribe).not.toHaveBeenCalled();
});

it("Apple engine: cancel discards the words and never delivers them", async () => {
  status.mockResolvedValue(appleStatus);
  const { native, emit } = fakeNative();
  const recorder = makeApple(native);
  await begin(recorder);
  emit({ type: "partial", text: "secret" });
  recorder.cancel();
  await settle();
  expect(native.cancel).toHaveBeenCalledTimes(1);
  expect(native.stop).not.toHaveBeenCalled();
  expect(onTranscript).not.toHaveBeenCalled();
  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(recorder.getSnapshot()).toMatchObject({ state: "idle", live: "" });
});

it("Apple engine: falls back to Whisper when Apple's engine is unavailable", async () => {
  status.mockResolvedValue(appleStatus);
  transcribe.mockReset().mockResolvedValue("from whisper");
  const { native } = fakeNative();
  native.start.mockRejectedValue(new Error("[on_device_unavailable] No on-device speech."));
  const recorder = makeApple(native);
  await begin(recorder);
  expect(recorder.getSnapshot().model).toBe("Whisper Large v3 Turbo");
  expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
  recorder.stop();
  await settle();
  expect(onTranscript).toHaveBeenCalledExactlyOnceWith("from whisper");
});

it("Apple engine: falls back when the helper is missing, and says why Whisper cannot run if it cannot", async () => {
  status.mockResolvedValue({ ...appleStatus, whisperReason: "Install whisper-cpp and ffmpeg." });
  const { native } = fakeNative();
  native.start.mockRejectedValue(new Error("[helper_missing] No helper."));
  const recorder = makeApple(native);
  await recorder.start();
  expect(recorder.getSnapshot()).toMatchObject({
    state: "idle",
    error: "Install whisper-cpp and ffmpeg.",
  });
  expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
});

it("Apple engine: does not fall back when permission is denied, and tells the user how to fix it", async () => {
  status.mockResolvedValue(appleStatus);
  const { native } = fakeNative();
  native.start.mockRejectedValue(
    new Error(
      "Error invoking remote method 'x': DictationError: [permission_denied] Speech Recognition is off.",
    ),
  );
  const recorder = makeApple(native);
  await recorder.start();
  const snapshot = recorder.getSnapshot();
  expect(snapshot.state).toBe("idle");
  expect(snapshot.error).toContain("System Settings > Privacy & Security > Speech Recognition");
  expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  expect(FakeMediaRecorder.instances).toHaveLength(0);
});

it("Apple engine: stops by itself on the helper's silence signal only when asked to", async () => {
  status.mockResolvedValue(appleStatus);
  const first = fakeNative();
  const manual = makeApple(first.native);
  await manual.start();
  first.emit({ type: "silence" });
  expect(manual.getSnapshot().state).toBe("recording");

  const second = fakeNative();
  const auto = makeApple(second.native);
  await auto.start({ autoStopOnSilence: true });
  second.emit({ type: "partial", text: "done" });
  second.emit({ type: "silence" });
  await settle();
  expect(second.native.stop).toHaveBeenCalledTimes(1);
  expect(onTranscript).toHaveBeenCalledTimes(1);
});

it("Apple engine: a helper that dies keeps the words heard, or shows the error if there were none", async () => {
  status.mockResolvedValue(appleStatus);
  const heard = fakeNative();
  const a = makeApple(heard.native);
  await a.start();
  heard.emit({ type: "partial", text: "kept" });
  heard.emit({ type: "error", code: "helper_exited", message: "The helper stopped." });
  await settle();
  expect(heard.native.stop).toHaveBeenCalledTimes(1);

  const silent = fakeNative();
  const b = makeApple(silent.native);
  await b.start();
  silent.emit({ type: "error", code: "helper_exited", message: "The helper stopped." });
  expect(b.getSnapshot()).toMatchObject({ state: "idle", error: "The helper stopped." });
  expect(silent.native.stop).not.toHaveBeenCalled();
});

it("Apple engine: cancelling while the permission prompt is up ends the session quietly", async () => {
  status.mockResolvedValue(appleStatus);
  const { native } = fakeNative();
  const pending = deferred<void>();
  native.start.mockReturnValue(pending.promise);
  const recorder = makeApple(native);
  const started = recorder.start();
  await settle();
  recorder.cancel();
  pending.resolve();
  await started;
  expect(native.cancel).toHaveBeenCalled();
  expect(recorder.getSnapshot().state).toBe("idle");
  expect(onTranscript).not.toHaveBeenCalled();
});

it("uses Whisper when the desktop app picked it, even if a native bridge exists", async () => {
  status.mockResolvedValue({ ...appleStatus, engine: "whisper", model: "Whisper Large v3 Turbo" });
  const { native } = fakeNative();
  const recorder = makeApple(native);
  await begin(recorder);
  expect(native.start).not.toHaveBeenCalled();
  expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
});

it("rotates bounded windows beyond three minutes and keeps every completed segment", async () => {
  vi.useFakeTimers();
  const recorder = make();
  try {
    let window = 0;
    transcribe
      .mockReset()
      .mockImplementation(async (_audio, options) =>
        options?.preview ? "preview" : `sentence ${++window}.`,
      );
    await begin(recorder);
    for (let index = 0; index < 14; index++) {
      recording().chunk();
      clock += DICTATION_WINDOW_MS;
      await vi.advanceTimersByTimeAsync(DICTATION_WINDOW_MS);
    }
    expect(recorder.getSnapshot().state).toBe("recording");
    expect(FakeMediaRecorder.instances).toHaveLength(15);
    expect(recorder.getSnapshot().previewPaused).toBe(false);
    expect(recorder.getSnapshot().live).toContain("sentence 1.");
    expect(recorder.getSnapshot().live).toContain("sentence 14.");
    // Each request contains just that window, never the entire recording.
    expect(transcribe.mock.calls.every(([audio]) => audio.length <= 5)).toBe(true);
    recorder.stop();
    await vi.advanceTimersByTimeAsync(1);
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith(
      Array.from({ length: 15 }, (_, index) => `sentence ${index + 1}.`).join(" "),
    );
  } finally {
    recorder.dispose();
    vi.useRealTimers();
  }
});

it("bounds pending audio when transcription cannot keep up", async () => {
  vi.useFakeTimers();
  const recorder = make();
  const pending = deferred<string>();
  try {
    transcribe.mockReset().mockReturnValue(pending.promise);
    await begin(recorder);
    for (let index = 0; index < 5; index++) {
      recording().chunk();
      await vi.advanceTimersByTimeAsync(DICTATION_WINDOW_MS);
    }
    expect(FakeMediaRecorder.instances).toHaveLength(5);
    expect(recorder.getSnapshot()).toMatchObject({ state: "transcribing" });
    expect(recorder.getSnapshot().error).toContain("cannot keep up");
    pending.resolve("kept");
    await vi.advanceTimersByTimeAsync(1);
    expect(recorder.getSnapshot().state).toBe("idle");
  } finally {
    recorder.dispose();
    vi.useRealTimers();
  }
});

it("ignores a late preview after stop and a late final after cancellation or disposal", async () => {
  const preview = deferred<string>();
  const final = deferred<string>();
  transcribe.mockReset().mockReturnValueOnce(preview.promise).mockReturnValueOnce(final.promise);
  const recorder = make();
  await begin(recorder);
  recording().chunk();
  recording().chunk();
  await settle();
  recorder.stop();
  await settle();
  preview.resolve("stale preview");
  await settle();
  expect(recorder.getSnapshot().live).toBe("");
  recorder.cancel();
  await begin(recorder);
  final.resolve("from the previous recording");
  await settle();
  expect(recorder.getSnapshot()).toMatchObject({ state: "recording", live: "" });
  expect(onTranscript).not.toHaveBeenCalled();
  recorder.dispose();
});

it("Apple stays live through repeated pauses and beyond three minutes", async () => {
  vi.useFakeTimers();
  status.mockResolvedValue(appleStatus);
  const { native, emit } = fakeNative();
  const recorder = makeApple(native);
  try {
    await begin(recorder);
    emit({ type: "partial", text: "first" });
    emit({ type: "silence" });
    await vi.advanceTimersByTimeAsync(240_000);
    emit({ type: "partial", text: "first second" });
    emit({ type: "silence" });
    expect(recorder.getSnapshot()).toMatchObject({ state: "recording", live: "first second" });
    expect(native.stop).not.toHaveBeenCalled();
  } finally {
    recorder.dispose();
    vi.useRealTimers();
  }
});

it("does not let an old permission result cancel a new Apple session", async () => {
  status.mockResolvedValue(appleStatus);
  const { native } = fakeNative();
  const old = deferred<void>();
  native.start.mockReturnValueOnce(old.promise);
  const recorder = makeApple(native);
  const first = recorder.start();
  await settle();
  recorder.cancel();
  await recorder.start();
  old.resolve();
  await first;
  expect(native.cancel).toHaveBeenCalledTimes(1);
  expect(recorder.getSnapshot().state).toBe("recording");
  recorder.dispose();
});

it("recovers a failed microphone and releases its tracks on cancel", async () => {
  const track = Object.assign(new EventTarget(), { stop: vi.fn() });
  vi.mocked(navigator.mediaDevices.getUserMedia).mockResolvedValue({
    getTracks: () => [track],
  } as unknown as MediaStream);
  transcribe.mockReset().mockResolvedValue("heard before disconnect");
  const recorder = make();
  await begin(recorder);
  recording().chunk();
  track.dispatchEvent(new Event("ended"));
  await settle();
  expect(track.stop).toHaveBeenCalledOnce();
  expect(onTranscript).toHaveBeenCalledWith("heard before disconnect");
  expect(recorder.getSnapshot().state).toBe("idle");
  await begin(recorder);
  recorder.cancel();
  expect(recording().state).toBe("inactive");
  expect(track.stop).toHaveBeenCalledTimes(2);
});

it("waits for every closing audio window when stop races a rotation", async () => {
  vi.useFakeTimers();
  FakeMediaRecorder.delayStops = true;
  transcribe.mockReset().mockResolvedValueOnce("first").mockResolvedValueOnce("second");
  const recorder = make();
  try {
    await begin(recorder);
    const first = recording();
    first.chunk();
    await vi.advanceTimersByTimeAsync(DICTATION_WINDOW_MS);
    const second = recording();
    second.chunk();
    recorder.stop();
    first.dispatchEvent(new Event("stop"));
    await vi.advanceTimersByTimeAsync(1);
    expect(onTranscript).not.toHaveBeenCalled();
    expect(recorder.getSnapshot().state).toBe("transcribing");
    second.dispatchEvent(new Event("stop"));
    await vi.advanceTimersByTimeAsync(1);
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith("first second");
  } finally {
    recorder.dispose();
    vi.useRealTimers();
  }
});

it("ignores the final Apple response after sending or changing threads", async () => {
  status.mockResolvedValue(appleStatus);
  const { native, emit } = fakeNative();
  const final = deferred<string>();
  native.stop.mockReturnValue(final.promise);
  const recorder = makeApple(native);
  await begin(recorder);
  emit({ type: "partial", text: "sent text" });
  recorder.stop();
  recorder.dispose();
  final.resolve("sent text plus stale words");
  await settle();
  expect(onTranscript).not.toHaveBeenCalled();
});

it("reports native microphone RMS and elapsed time, then stops metering on release", async () => {
  vi.useFakeTimers();
  status.mockResolvedValue(appleStatus);
  const { native, emit } = fakeNative();
  const recorder = makeApple(native);
  try {
    await begin(recorder);
    emit({ type: "level", rms: 0.25 });
    clock = 450;
    await vi.advanceTimersByTimeAsync(500);
    expect(recorder.getSnapshot()).toMatchObject({ rms: 0.25, elapsedMs: 450 });
    recorder.stop();
    await vi.advanceTimersByTimeAsync(1);
    expect(recorder.getSnapshot()).toMatchObject({ rms: 0, elapsedMs: 450 });
    emit({ type: "level", rms: 0.8 });
    clock = 1000;
    await vi.advanceTimersByTimeAsync(500);
    expect(recorder.getSnapshot()).toMatchObject({ rms: 0, elapsedMs: 450 });
  } finally {
    recorder.dispose();
    vi.useRealTimers();
  }
});

it("samples real analyser values for Whisper at 10Hz and closes it on cancellation", async () => {
  vi.useFakeTimers();
  const close = vi.fn().mockResolvedValue(undefined);
  const sample = vi.fn((values: Float32Array) => values.fill(0.125));
  vi.stubGlobal(
    "AudioContext",
    class {
      close = close;
      createAnalyser() {
        return { fftSize: 1024, getFloatTimeDomainData: sample };
      }
      createMediaStreamSource() {
        return { connect: vi.fn() };
      }
    },
  );
  const recorder = make();
  try {
    await begin(recorder);
    clock = 1000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(sample).toHaveBeenCalledTimes(10);
    expect(recorder.getSnapshot()).toMatchObject({ rms: 0.125, elapsedMs: 1000 });
    recorder.cancel();
    expect(close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sample).toHaveBeenCalledTimes(10);
    expect(recorder.getSnapshot().rms).toBe(0);
  } finally {
    recorder.dispose();
    vi.useRealTimers();
  }
});

it("treats silent Whisper windows as pauses and continues with subsequent speech", async () => {
  vi.useFakeTimers();
  transcribe
    .mockReset()
    .mockRejectedValueOnce(
      new Error("No speech was detected. Try speaking closer to the microphone."),
    )
    .mockResolvedValue("after the pause");
  const recorder = make();
  try {
    await begin(recorder);
    recording().chunk();
    await vi.advanceTimersByTimeAsync(DICTATION_WINDOW_MS);
    expect(recorder.getSnapshot()).toMatchObject({ state: "recording", error: "" });
    recording().chunk();
    recorder.stop();
    await vi.advanceTimersByTimeAsync(1);
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith("after the pause");
    expect(recorder.getSnapshot().error).toBe("");
  } finally {
    recorder.dispose();
    vi.useRealTimers();
  }
});

it("retains the exact failed audio for download and retry without replaying successful windows", async () => {
  vi.useFakeTimers();
  const recorder = make();
  transcribe
    .mockReset()
    .mockResolvedValueOnce("first sentence")
    .mockRejectedValueOnce(new Error("Model process crashed"))
    .mockResolvedValueOnce("last sentence")
    .mockResolvedValueOnce("middle sentence");
  try {
    await begin(recorder);
    recording().chunk();
    await vi.advanceTimersByTimeAsync(DICTATION_WINDOW_MS);
    recording().chunk();
    await vi.advanceTimersByTimeAsync(DICTATION_WINDOW_MS);
    await vi.advanceTimersByTimeAsync(1);
    expect(recorder.getSnapshot()).toMatchObject({
      state: "recoverable",
      live: "first sentence last sentence",
      recovery: { failedWindows: 1, bytes: 5 },
    });
    expect(recording().state).toBe("inactive");
    expect(onTranscript).not.toHaveBeenCalled();
    const saved = recorder.getFailedAudio()[0]!;
    expect(await saved.blob.text()).toBe("audio");
    expect(saved.blob.type).toBe("audio/webm;codecs=opus");
    await recorder.start();
    expect(FakeMediaRecorder.instances).toHaveLength(3);
    await recorder.retryFailedAudio();
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith(
      "first sentence middle sentence last sentence",
    );
    expect(transcribe).toHaveBeenCalledTimes(4);
    expect(recorder.getSnapshot()).toMatchObject({ state: "idle", recovery: null });
    expect(recorder.getFailedAudio()).toEqual([]);
  } finally {
    recorder.dispose();
    vi.useRealTimers();
  }
});

it("keeps failed retry audio until explicit discard and ignores cancellation races", async () => {
  transcribe.mockReset().mockRejectedValue(new Error("Model unavailable"));
  const recorder = make();
  await begin(recorder);
  recording().chunk();
  recorder.stop();
  await settle();
  const audio = recorder.getFailedAudio()[0]!.blob;
  await recorder.retryFailedAudio();
  expect(recorder.getSnapshot().state).toBe("recoverable");
  expect(recorder.getFailedAudio()[0]!.blob).toBe(audio);
  const pending = deferred<string>();
  transcribe.mockReturnValueOnce(pending.promise);
  const retry = recorder.retryFailedAudio();
  await settle();
  recorder.cancel();
  pending.resolve("stale recovery text");
  await retry;
  expect(recorder.getFailedAudio()).toEqual([]);
  expect(onTranscript).not.toHaveBeenCalled();
  expect(recorder.getSnapshot()).toMatchObject({ state: "idle", recovery: null });
});

it("keeps live words when the user explicitly discards failed final audio", async () => {
  transcribe
    .mockReset()
    .mockResolvedValueOnce("preview words")
    .mockRejectedValueOnce(new Error("Model crashed"));
  const recorder = make();
  await begin(recorder);
  recording().chunk();
  recording().chunk();
  await settle();
  recorder.stop();
  await settle();
  expect(recorder.getSnapshot()).toMatchObject({ state: "recoverable", live: "preview words" });
  recorder.discardFailedAudio();
  expect(onTranscript).toHaveBeenCalledExactlyOnceWith("preview words");
  expect(recorder.getFailedAudio()).toEqual([]);
});

it("Apple engine: a cancelled start settling late cannot cancel its replacement", async () => {
  status.mockResolvedValue(appleStatus);
  const { native, emit } = fakeNative();
  const pending = deferred<void>();
  native.start.mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
  const recorder = makeApple(native);
  const first = recorder.start();
  await settle();
  recorder.cancel();
  await begin(recorder);
  const cancels = native.cancel.mock.calls.length;
  pending.resolve();
  await first;
  expect(native.cancel).toHaveBeenCalledTimes(cancels);
  emit({ type: "partial", text: "new recording" });
  expect(recorder.getSnapshot().live).toBe("new recording");
  recorder.cancel();
});

it("Apple engine: an error immediately after ready cannot leave a dead recording active", async () => {
  status.mockResolvedValue(appleStatus);
  const { native, emit } = fakeNative();
  native.start.mockImplementation(async () => {
    emit({ type: "partial", text: "last words" });
    emit({ type: "error", code: "helper_exited", message: "Speech stopped." });
  });
  const recorder = makeApple(native);
  await recorder.start();
  await settle();
  expect(recorder.getSnapshot().state).toBe("idle");
  expect(native.stop).toHaveBeenCalledTimes(1);
  expect(onTranscript).toHaveBeenCalledTimes(1);
});

it("Apple engine: stopping with no words reports a useful error without replacing the draft", async () => {
  status.mockResolvedValue(appleStatus);
  const { native } = fakeNative();
  native.stop.mockResolvedValue("  ");
  const recorder = makeApple(native);
  await begin(recorder);
  recorder.stop();
  await settle();
  expect(onTranscript).not.toHaveBeenCalled();
  expect(recorder.getSnapshot()).toMatchObject({
    state: "idle",
    error: expect.stringContaining("No speech"),
  });
});

it("Apple engine: a final-only result arriving during start inserts once and returns idle", async () => {
  status.mockResolvedValue(appleStatus);
  const { native, emit } = fakeNative();
  native.start.mockImplementation(async () => {
    emit({ type: "final", text: "Only final words" });
  });
  native.stop.mockResolvedValue("Only final words");
  const recorder = makeApple(native);
  await recorder.start();
  await settle();
  expect(onTranscript).toHaveBeenCalledExactlyOnceWith("Only final words");
  expect(recorder.getSnapshot()).toMatchObject({ state: "idle", live: "" });
});

it("uses the saved exact microphone for each new capture without changing an active recording", async () => {
  let selected = "usb-mic";
  Object.assign(window, { localStorage: { getItem: () => selected } });
  const recorder = make();
  await begin(recorder);
  expect(navigator.mediaDevices.getUserMedia).toHaveBeenLastCalledWith({
    audio: { echoCancellation: true, noiseSuppression: true, deviceId: { exact: "usb-mic" } },
    video: false,
  });
  selected = "other-mic";
  await recorder.start();
  expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
  expect(recorder.getSnapshot().state).toBe("recording");
  recorder.cancel();
  await begin(recorder);
  expect(navigator.mediaDevices.getUserMedia).toHaveBeenLastCalledWith(
    expect.objectContaining({
      audio: expect.objectContaining({ deviceId: { exact: "other-mic" } }),
    }),
  );
  recorder.cancel();
  selected = "default";
  await begin(recorder);
  expect(navigator.mediaDevices.getUserMedia).toHaveBeenLastCalledWith({
    audio: { echoCancellation: true, noiseSuppression: true },
    video: false,
  });
  recorder.dispose();
});

it.each(["OverconstrainedError", "NotFoundError", "NotAllowedError", "NotReadableError"])(
  "does not fall back to a different microphone after %s and allows reconnect/retry",
  async (name) => {
    Object.assign(window, { localStorage: { getItem: () => "unplugged-mic" } });
    vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(
      new DOMException("failed", name),
    );
    const recorder = make();
    await recorder.start();
    expect(recorder.getSnapshot().state).toBe("idle");
    expect(recorder.getSnapshot().error).toMatch(/microphone/i);
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    await begin(recorder);
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenLastCalledWith(
      expect.objectContaining({
        audio: expect.objectContaining({ deviceId: { exact: "unplugged-mic" } }),
      }),
    );
    recorder.dispose();
  },
);

it("shows live transcription failures while preserving audio for the final retry", async () => {
  transcribe
    .mockRejectedValueOnce(new Error("Whisper transcription exited with code 1."))
    .mockResolvedValueOnce("recovered speech");
  const recorder = make();
  await begin(recorder);
  clock = 1000;
  recording().chunk();
  clock = 2000;
  recording().chunk();
  await settle();
  expect(recorder.getSnapshot()).toMatchObject({
    state: "recording",
    error: expect.stringContaining("Whisper transcription exited with code 1"),
  });
  recorder.stop();
  await settle();
  expect(onTranscript).toHaveBeenCalledWith("recovered speech");
  recorder.dispose();
});
it("does not silently discard an empty final transcription", async () => {
  transcribe.mockResolvedValue("");
  const recorder = make();
  await begin(recorder);
  recording().chunk();
  recorder.stop();
  await settle();
  expect(recorder.getSnapshot()).toMatchObject({
    state: "recoverable",
    error: expect.stringContaining("No speech"),
  });
  expect(onTranscript).not.toHaveBeenCalled();
  expect(recorder.getFailedAudio()).toHaveLength(1);
  recorder.dispose();
});

it("recovers audio when the transcription bridge stalls, ignores late text, and retries", async () => {
  vi.useFakeTimers();
  const stalled = deferred<string>();
  transcribe.mockReset().mockReturnValueOnce(stalled.promise).mockResolvedValue("retried words");
  const recorder = make();
  try {
    await begin(recorder);
    recording().chunk();
    recorder.stop();
    await vi.advanceTimersByTimeAsync(170_000);
    expect(recorder.getSnapshot()).toMatchObject({ state: "recoverable" });
    expect(recorder.getSnapshot().error).toContain("timed out");
    expect(recorder.getFailedAudio()).toHaveLength(1);
    stalled.resolve("late words must not replace the draft");
    await vi.advanceTimersByTimeAsync(1);
    expect(onTranscript).not.toHaveBeenCalled();
    await recorder.retryFailedAudio();
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith("retried words");
    expect(recorder.getSnapshot().state).toBe("idle");
  } finally {
    recorder.dispose();
    vi.useRealTimers();
  }
});

it("bounds a missing recorder stop event and retains audio instead of hanging", async () => {
  vi.useFakeTimers();
  FakeMediaRecorder.delayStops = true;
  transcribe.mockReset().mockResolvedValue("recovered audio");
  const recorder = make();
  try {
    await begin(recorder);
    recording().chunk();
    recorder.stop();
    await vi.advanceTimersByTimeAsync(5_001);
    expect(recorder.getSnapshot().state).toBe("recoverable");
    expect(recorder.getSnapshot().error).toContain("Microphone did not finish");
    expect(recorder.getFailedAudio()).toHaveLength(1);
    expect(transcribe).not.toHaveBeenCalled();
    recording().chunk(); // Chromium finally flushes the last audio after our deadline.
    expect(await recorder.getFailedAudio()[0]!.blob.text()).toBe("audioaudio");
    expect(recorder.getSnapshot().recovery?.bytes).toBe(10);
    recording().dispatchEvent(new Event("stop"));
    await recorder.retryFailedAudio();
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith("recovered audio");
  } finally {
    recorder.dispose();
    vi.useRealTimers();
  }
});

it("retains queued windows on a stalled final without multiplying the timeout or losing live text", async () => {
  vi.useFakeTimers();
  transcribe
    .mockReset()
    .mockResolvedValueOnce("heard words")
    .mockReturnValue(new Promise(() => {}));
  const recorder = make();
  try {
    await begin(recorder);
    clock = 1000;
    recording().chunk();
    clock = 2000;
    recording().chunk();
    await vi.advanceTimersByTimeAsync(1);
    expect(recorder.getSnapshot().live).toBe("heard words");
    await vi.advanceTimersByTimeAsync(DICTATION_WINDOW_MS);
    recording().chunk();
    recorder.stop();
    await vi.advanceTimersByTimeAsync(165_001);
    expect(recorder.getSnapshot()).toMatchObject({ state: "recoverable", live: "heard words" });
    expect(recorder.getFailedAudio()).toHaveLength(2);
    // One preview and one final: the second window is kept without another stalled IPC call.
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(onTranscript).not.toHaveBeenCalled();
    recorder.discardFailedAudio();
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith("heard words");
  } finally {
    recorder.dispose();
    vi.useRealTimers();
  }
});

it("keeps an actionable flush error when another window transcribes successfully", async () => {
  vi.useFakeTimers();
  FakeMediaRecorder.delayStops = true;
  const final = deferred<string>();
  transcribe.mockReset().mockReturnValue(final.promise);
  const recorder = make();
  try {
    await begin(recorder);
    recording().chunk();
    await vi.advanceTimersByTimeAsync(DICTATION_WINDOW_MS);
    const last = recording();
    last.chunk();
    recorder.stop();
    last.dispatchEvent(new Event("stop"));
    await vi.advanceTimersByTimeAsync(5_001);
    final.resolve("last window words");
    await vi.advanceTimersByTimeAsync(1);
    expect(recorder.getSnapshot()).toMatchObject({
      state: "recoverable",
      live: "last window words",
    });
    expect(recorder.getSnapshot().error).toContain("Microphone did not finish");
  } finally {
    recorder.dispose();
    vi.useRealTimers();
  }
});

it("retains a delayed flush arriving during retry and never resurrects discarded audio", async () => {
  vi.useFakeTimers();
  FakeMediaRecorder.delayStops = true;
  const result = deferred<string>();
  transcribe.mockReset().mockReturnValue(result.promise);
  const recorder = make();
  try {
    await begin(recorder);
    const capture = recording();
    capture.chunk();
    recorder.stop();
    await vi.advanceTimersByTimeAsync(5_001);
    const retry = recorder.retryFailedAudio();
    await vi.advanceTimersByTimeAsync(1);
    capture.chunk();
    result.resolve("partial retry");
    await retry;
    expect(recorder.getSnapshot().state).toBe("recoverable");
    expect(await recorder.getFailedAudio()[0]!.blob.text()).toBe("audioaudio");
    expect(onTranscript).not.toHaveBeenCalled();
    recorder.discardFailedAudio();
    capture.chunk();
    expect(recorder.getFailedAudio()).toHaveLength(0);
    expect(recorder.getSnapshot().state).toBe("idle");
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith("partial retry");
  } finally {
    recorder.dispose();
    vi.useRealTimers();
  }
});
