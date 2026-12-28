import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { DirectorSpeechModule, PhoneCallEvent } from "./directorStream";

const native = vi.hoisted(() => ({ bridge: null as unknown }));
vi.mock("expo", () => ({ requireOptionalNativeModule: () => native.bridge }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "turn" }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" }, AppState: { currentState: "active" } }));

import { hasPhoneCalls, openPhoneCall } from "./directorPhoneCall";

let emit: (event: PhoneCallEvent) => void;
let removed: ReturnType<typeof vi.fn>;
const phone = {
  beginCall: vi.fn<NonNullable<DirectorSpeechModule["beginCall"]>>(),
  endCall: vi.fn(async (_id: string) => {}),
  setCallMuted: vi.fn(async () => {}),
  answerPing: vi.fn(async (_id: string) => {}),
  queueAudio: vi.fn(async (_id: string, _utterance: string, _audio: string, _rate: number) => true),
  endAudio: vi.fn(async (_id: string, _utterance: string) => {}),
  stopAudio: vi.fn(async (_id: string, _utterances: readonly string[]) => {}),
};
/** One second of 24 kHz audio. */
const second = "A".repeat(64_000);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  removed = vi.fn();
  phone.beginCall.mockResolvedValue({ started: true });
  native.bridge = {
    ...phone,
    addListener: (_event: string, listener: typeof emit) => {
      emit = listener;
      return { remove: removed };
    },
  };
});
afterEach(() => void vi.useRealTimers());

async function start(input: Partial<Parameters<typeof openPhoneCall>[0]> = {}) {
  const onChange = vi.fn();
  const onEnded = vi.fn();
  const call = await openPhoneCall({
    id: "a",
    signal: new AbortController().signal,
    onChange,
    onEnded,
    ...input,
  });
  return { call, onChange, onEnded };
}
async function open() {
  const { call, ...on } = await start();
  if (!("id" in call)) throw new Error(call.refused);
  return { call, ...on };
}

it("knows an app without phone calls, such as an older one or Android", async () => {
  expect(hasPhoneCalls()).toBe(true);
  for (const bridge of [null, { start: async () => true }]) {
    native.bridge = bridge;
    expect(hasPhoneCalls()).toBe(false);
    expect((await start()).call).toEqual({ refused: "unsupported" });
  }
});

it("reports speech as heard only when all of it was played to its end", async () => {
  const { call } = await open();
  const say = (signal = new AbortController().signal) => {
    const onStart = vi.fn();
    const speech = call.speak(signal, onStart);
    speech.add(second, 24_000);
    const done = speech.done();
    const utterance = phone.queueAudio.mock.calls.at(-1)![1];
    const playback = async (state: "started" | "ended" | "stopped" | "failed") => {
      await vi.advanceTimersByTimeAsync(0);
      emit({ type: "playback", utterance, state });
    };
    return { done, onStart, playback, utterance };
  };

  const whole = say();
  await whole.playback("started");
  expect(whole.onStart).toHaveBeenCalledOnce();
  expect(phone.endAudio).toHaveBeenCalledWith("a", whole.utterance);
  await whole.playback("ended");
  expect(await whole.done).toBe(true);

  for (const state of ["stopped", "failed"] as const) {
    const cut = say();
    expect(cut.utterance).not.toBe(whole.utterance);
    await cut.playback("started");
    await cut.playback(state);
    expect(await cut.done).toBe(false);
  }

  phone.queueAudio.mockResolvedValueOnce(false);
  const missing = say();
  await missing.playback("started");
  await missing.playback("ended");
  expect(await missing.done).toBe(false);

  const controller = new AbortController();
  const stopped = say(controller.signal);
  await stopped.playback("started");
  controller.abort();
  expect(phone.stopAudio).toHaveBeenCalledWith("a", [stopped.utterance]);
  expect(await stopped.done).toBe(false);

  const stuck = say();
  await stuck.playback("started");
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await stuck.done).toBe(false);
});

it("drops all that is queued when silenced, and none of it counts as heard", async () => {
  const { call } = await open();
  const queue = () => {
    const speech = call.speak(new AbortController().signal);
    speech.add(second, 24_000);
    return speech.done();
  };
  const [first, next] = [queue(), queue()];
  const late = phone.queueAudio.mock.calls.map(([, utterance]) => utterance);
  call.silence();
  // The app names them all: the audio of one may still be on its way to the phone.
  expect(phone.stopAudio).toHaveBeenCalledWith("a", late);
  for (const utterance of late) emit({ type: "playback", utterance, state: "ended" });
  expect(await Promise.all([first, next])).toEqual([false, false]);
  // The next answer is not held up by the time the dropped ones would have taken.
  const after = queue();
  const utterance = phone.queueAudio.mock.calls.at(-1)![1];
  emit({ type: "playback", utterance, state: "started" });
  await vi.advanceTimersByTimeAsync(0);
  emit({ type: "playback", utterance, state: "ended" });
  expect(await after).toBe(true);
});

it("closes the microphone for good, whichever side ends the call", async () => {
  const here = await open();
  here.call.end();
  here.call.end();
  expect(phone.endCall).toHaveBeenCalledExactlyOnceWith("a");
  expect(here.call.listening).toBe(false);
  expect(here.onEnded).not.toHaveBeenCalled();
  expect(await here.call.speak(new AbortController().signal).done()).toBe(false);

  const there = await open();
  const speech = there.call.speak(new AbortController().signal);
  speech.add(second, 24_000);
  const done = speech.done();
  emit({ type: "ended", id: "another", by: "phone" });
  expect(there.onEnded).not.toHaveBeenCalled();
  emit({ type: "ended", id: "a", by: "phone" });
  expect(there.onEnded).toHaveBeenCalledExactlyOnceWith("phone");
  expect(await done).toBe(false);
  expect(there.call.listening).toBe(false);
  expect(removed).toHaveBeenCalledTimes(2);
});

it("listens only while unmuted and while no other call has the audio", async () => {
  const { call, onChange } = await open();
  expect(call).toMatchObject({ muted: false, audible: true, listening: true });
  emit({ type: "muted", id: "a", muted: true });
  expect(call).toMatchObject({ muted: true, audible: true, listening: false });
  emit({ type: "audio", id: "a", on: false });
  emit({ type: "muted", id: "a", muted: false });
  expect(call).toMatchObject({ muted: false, audible: false, listening: false });
  emit({ type: "audio", id: "a", on: true });
  expect(call.listening).toBe(true);
  expect(onChange).toHaveBeenCalledTimes(4);
  emit({ type: "ping", id: "a" });
  expect(phone.answerPing).toHaveBeenCalledExactlyOnceWith("a");
});

it("never leaves a call open that was given up while it was starting", async () => {
  phone.beginCall.mockReturnValueOnce(new Promise(() => {}));
  const controller = new AbortController();
  const opening = start({ signal: controller.signal });
  controller.abort();
  expect((await opening).call).toEqual({ refused: "app" });
  expect(phone.endCall).toHaveBeenCalledWith("a");

  phone.beginCall.mockImplementationOnce(async () => {
    emit({ type: "ended", id: "a", by: "phone" });
    return { started: true };
  });
  const ended = await start();
  expect(ended.call).toEqual({ refused: "phone" });
  expect(ended.onEnded).not.toHaveBeenCalled();
});
