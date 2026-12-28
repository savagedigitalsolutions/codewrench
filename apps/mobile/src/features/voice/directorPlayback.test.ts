import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

type Status = { currentTime?: number; didJustFinish?: boolean; error?: string | null };
type Speaking = { onDone: () => void; onStopped: () => void; onError: () => void };
const native = vi.hoisted(() => ({
  report: (_status: Status) => {},
  speaking: undefined as undefined | Speaking,
  stop: vi.fn(async () => {}),
  pause: vi.fn(async () => {}),
  resume: vi.fn(async () => {}),
  platform: { OS: "ios" },
  listeners: new Set<(state: string) => void>(),
}));
vi.mock("expo-audio", () => ({
  createAudioPlayer: () => ({
    addListener: (_name: string, listener: (status: Status) => void) => {
      native.report = listener;
      return { remove() {} };
    },
    play() {},
    pause() {},
    remove() {},
  }),
}));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "" },
  File: class {
    uri = "clip.wav";
    write() {}
    delete() {}
  },
}));
vi.mock("expo-speech", () => ({
  speak: (_text: string, options: Speaking) => void (native.speaking = options),
  stop: native.stop,
  pause: native.pause,
  resume: native.resume,
}));
vi.mock("react-native", () => ({
  Platform: native.platform,
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      native.listeners.add(listener);
      return { remove: () => native.listeners.delete(listener) };
    },
  },
}));

import { playDirectorClip, speakDirectorOnDevice } from "./directorPlayback";

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  native.platform.OS = "ios";
  native.listeners.clear();
});
afterEach(() => void vi.useRealTimers());

const start = () => {
  const played = playDirectorClip("clip", 20, new AbortController().signal);
  native.report({ currentTime: 0.1 });
  return played;
};

it("calls a clip played only when the player reached its end", async () => {
  const whole = start();
  native.report({ didJustFinish: true });
  await expect(whole).resolves.toBe(true);

  const broken = start();
  native.report({ currentTime: 0.4, error: "decoder" });
  await expect(broken).resolves.toBe(false);

  const stalled = start();
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(stalled).resolves.toBe(false);
});

it.each([
  ["onDone", true],
  ["onStopped", false],
  ["onError", false],
] as const)("reports the device's voice as finished only when it was: %s", async (end, whole) => {
  const read = speakDirectorOnDevice("Pause it?", 1, new AbortController().signal);
  native.speaking![end]();
  await expect(read).resolves.toBe(whole);
});

const app = (state: string) => {
  for (const listener of native.listeners) listener(state);
};
const read = (signal = new AbortController().signal, inPhoneCall = false) => {
  const settled = vi.fn();
  void speakDirectorOnDevice("Pause it?", 1, signal, undefined, undefined, inPhoneCall).then(
    settled,
  );
  return settled;
};

it("goes on after any time in the background, with the whole time to finish", async () => {
  const settled = read();
  await vi.advanceTimersByTimeAsync(4_000);
  app("background");
  expect(native.pause).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(600_000);
  app("inactive");
  expect(native.resume).not.toHaveBeenCalled();
  app("active");
  expect(native.resume).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(4_000);
  expect(native.stop).not.toHaveBeenCalled();
  expect(settled).not.toHaveBeenCalled();
  native.speaking!.onDone();
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toHaveBeenCalledWith(true);

  const stalled = read();
  app("background");
  app("active");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(native.stop).toHaveBeenCalledOnce();
  expect(stalled).toHaveBeenCalledWith(false);
});

it("resumes only what it paused, and only while it is speaking", async () => {
  read();
  app("active");
  expect(native.resume).not.toHaveBeenCalled();
  native.speaking!.onDone();
  expect(native.listeners.size).toBe(0);

  const controller = new AbortController();
  // A stop that is refused must not hold up the call for good.
  native.stop.mockRejectedValueOnce(new Error("refused"));
  const settled = read(controller.signal);
  app("background");
  controller.abort();
  app("active");
  expect(native.resume).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(settled).toHaveBeenCalledWith(false);
  expect(native.listeners.size).toBe(0);
});

it("does not pause in a phone call, or on Android", () => {
  read(undefined, true);
  app("background");
  native.platform.OS = "android";
  read();
  app("background");
  expect(native.pause).not.toHaveBeenCalled();
});
