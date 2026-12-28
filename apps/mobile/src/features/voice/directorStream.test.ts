import type { VoiceTurnEndAnswer } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => ({
  emit: (_event: { id: string; text: string; db: number; final: boolean }) => {},
  snapshot: undefined as (() => Promise<unknown>) | undefined,
  finish: async () => ({ text: "", uri: null as string | null }),
  app: { currentState: "active" },
}));
vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({
    start: async () => true,
    cancel: async () => {},
    promote: async () => {},
    finish: () => native.finish(),
    snapshot: native.snapshot,
    addListener: (_name: string, listener: typeof native.emit) => {
      native.emit = listener;
      return { remove: () => {} };
    },
  }),
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "turn" }));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: native.app,
}));

import { lastMs, openDirectorStream } from "./directorStream";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("still ignores its own voice after more of the reply was written", async () => {
  let playback = "Two items need you.";
  const interrupt = vi.fn();
  await openDirectorStream({ playback: () => playback, interrupt }, new AbortController().signal);
  const hear = (text: string) => {
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(90);
      native.emit({ id: "turn", text, db: -18, final: false });
    }
  };
  hear("two items need you");
  playback += " The booking page is waiting for review.";
  hear("two items need you the booking page is waiting");
  expect(interrupt).not.toHaveBeenCalled();
  hear("two items need you the booking page is waiting hold on a moment");
  expect(interrupt).toHaveBeenCalledOnce();
});

it("listens behind the lock screen only for a phone call, and only while that may listen", async () => {
  native.app.currentState = "background";
  expect(await openDirectorStream()).toBeNull();
  expect(await openDirectorStream(undefined, undefined, () => false)).toBeNull();
  const stream = await openDirectorStream(undefined, undefined, () => true);
  expect(stream).not.toBeNull();
  native.app.currentState = "active";

  // An older app has no snapshots.
  expect(await stream!.snapshot()).toBeNull();
  native.snapshot = async () => ({ audioBase64: "AAAA", sampleRate: 16_000 });
  const newer = await openDirectorStream();
  expect(await newer!.snapshot()).toEqual({ audioBase64: "AAAA", sampleRate: 16_000 });
  await newer!.finish();
  expect(await newer!.snapshot()).toBeNull();
});

it("keeps the recording of an interruption in a phone call only, and refuses the Director's own words", async () => {
  native.finish = async () => ({ text: "hold on, who owns it", uri: "file:///turn.wav" });
  const interrupted = async (inPhoneCall?: () => boolean) => {
    const playback = { playback: () => "Two items need you.", interrupt: () => {} };
    const stream = await openDirectorStream(playback, undefined, inPhoneCall);
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(90);
      native.emit({ id: "turn", text: "hold on who owns it", db: -18, final: false });
    }
    expect(await stream!.promote()).toBe(true);
    expect(stream!.accepts("Two items need you")).toBe(false);
    expect(stream!.accepts("hold on, who owns it")).toBe(true);
    return await stream!.finish();
  };
  expect(await interrupted(() => true)).toMatchObject({ uri: "file:///turn.wav" });
  expect(await interrupted()).toMatchObject({ uri: null });
});

it("cuts audio down to its end without splitting a sample", () => {
  const samples = Int16Array.from({ length: 16_000 }, (_, i) => i);
  const audioBase64 = Buffer.from(samples.buffer).toString("base64");
  const audio = { audioBase64, sampleRate: 16_000 };
  expect(lastMs(audio, 2_000)).toBe(audio);
  const end = Buffer.from(lastMs(audio, 250).audioBase64, "base64");
  expect(end.byteLength / 32).toBeCloseTo(250, 0);
  expect(end.readInt16LE(end.byteLength - 2)).toBe(15_999);
  expect(end.readInt16LE(2) - end.readInt16LE(0)).toBe(1);
});

describe("while a question is read out", () => {
  async function asking(playback: string) {
    const interrupt = vi.fn();
    const stream = await openDirectorStream({
      playback: () => playback,
      interrupt,
      stopOnly: () => true,
    });
    const hear = async (ms: number, text: string) => {
      for (let at = 0; at < ms; at += 90) {
        await vi.advanceTimersByTimeAsync(90);
        native.emit({ id: "turn", text, db: -18, final: false });
      }
    };
    return { interrupt, stream: stream!, hear };
  }

  it("is silenced by a request for quiet, and by nothing else", async () => {
    const t = await asking("Shall I restart the build?");
    await t.hear(3_000, "yes do it");
    expect(t.interrupt).not.toHaveBeenCalled();
    await t.hear(400, "stop");
    expect(t.interrupt).toHaveBeenCalledOnce();
    expect(t.stream.silenced).toBe(true);
    // It is no turn either.
    expect(t.stream.accepts("stop")).toBe(false);
  });

  it("is not silenced by its own first word", async () => {
    const t = await asking("Pause the export?");
    await t.hear(400, "Pause");
    await t.hear(400, "Pause the");
    await t.hear(2_000, "Pause the export");
    expect(t.interrupt).not.toHaveBeenCalled();
    await t.hear(1_000, "Pause");
    expect(t.interrupt).toHaveBeenCalledOnce();
  });

  it("is silenced by a stop behind the echo of the question", async () => {
    const t = await asking("The booking page is waiting. Shall I restart it?");
    await t.hear(1_000, "booking page is waiting");
    expect(t.interrupt).not.toHaveBeenCalled();
    await t.hear(400, "booking page is waiting stop");
    expect(t.interrupt).toHaveBeenCalledOnce();
    expect(t.stream.heardStop).toBe(true);
  });

  it("is not silenced by the stop word that the question ends with", async () => {
    const t = await asking("The export is running. Shall I make it stop?");
    await t.hear(2_000, "export is running shall I make it stop");
    expect(t.interrupt).not.toHaveBeenCalled();
    expect(t.stream.heardStop).toBe(false);
  });

  it("keeps all that was recognized beside the words that count", async () => {
    native.finish = async () => ({ text: "Stop.", uri: null });
    const t = await asking("Shall I restart the build?");
    await t.hear(400, "stop");
    expect(await t.stream.promote()).toBe(true);
    expect(await t.stream.finish()).toMatchObject({ text: "", raw: "Stop." });
  });
});

describe("with one enrolled voice", () => {
  type Answer = Partial<VoiceTurnEndAnswer> | null;
  const second = Buffer.alloc(8 * 32_000).toString("base64");

  async function speaking(answer: (asked: number) => Answer | Promise<Answer>, locked = true) {
    native.snapshot = async () => ({ audioBase64: second, sampleRate: 16_000 });
    const interrupt = vi.fn();
    const ask = vi.fn(async () => {
      const said = await answer(ask.mock.calls.length);
      return (
        said && { text: "Who owns it", scored: true, complete: false, silenceMs: 800, ...said }
      );
    });
    const oneVoice = { locked: () => locked, ask };
    const stream = await openDirectorStream(
      { playback: () => "Two items need you.", interrupt, oneVoice },
      new AbortController().signal,
      () => true,
    );
    const hear = async (ms: number, db = -18, text = "who owns it") => {
      for (let at = 0; at < ms && !interrupt.mock.calls.length; at += 90) {
        await vi.advanceTimersByTimeAsync(90);
        native.emit({ id: "turn", text, db, final: false });
        await vi.advanceTimersByTimeAsync(0);
      }
    };
    return { interrupt, ask, hear, stream: stream! };
  }
  afterEach(() => void (native.snapshot = undefined));

  it("goes on talking over someone else, and asks less often once it knows", async () => {
    const t = await speaking(() => ({ speaker: "other", text: "" }));
    await t.hear(6_000);
    expect(t.interrupt).not.toHaveBeenCalled();
    expect(t.ask.mock.calls.length).toBeLessThanOrEqual(7);
  });

  it("stops for the enrolled person once the match is clear", async () => {
    const t = await speaking((asked) => ({ speaker: "owner", clear: asked > 1 }));
    await t.hear(3_000);
    expect(t.ask).toHaveBeenCalledTimes(2);
    expect(t.interrupt).toHaveBeenCalledOnce();
  });

  it("sends only what was said since the voice began", async () => {
    const t = await speaking(() => ({ speaker: "owner", clear: true }));
    await t.hear(1_000);
    const [audio] = t.ask.mock.calls[0] as unknown as [{ audioBase64: string }];
    const ms = Buffer.from(audio.audioBase64, "base64").byteLength / 32;
    expect(ms).toBeGreaterThan(500);
    expect(ms).toBeLessThan(1_200);
  });

  it("waits for the end of a match that never gets clear, then listens to it", async () => {
    const t = await speaking(() => ({ speaker: "owner", clear: false }));
    await t.hear(1_800);
    expect(t.interrupt).not.toHaveBeenCalled();
    await t.hear(1_000, -70);
    expect(t.interrupt).toHaveBeenCalledOnce();
  });

  it("does not take its own echo for the end of a doubtful match", async () => {
    const t = await speaking(() => ({ speaker: "owner", clear: false }));
    await t.hear(1_800);
    await t.hear(300, -18, "two items need you");
    expect(t.interrupt).not.toHaveBeenCalled();
  });

  it("stops at once when anyone says stop", async () => {
    const t = await speaking(() => ({ speaker: "other", text: "" }));
    await t.hear(600, -18, "stop talking");
    expect(t.interrupt).toHaveBeenCalledOnce();
    expect(t.ask).not.toHaveBeenCalled();
  });

  it("stops for a stop that only the server heard", async () => {
    const t = await speaking(() => ({ speaker: "other", text: "", stop: true }));
    await t.hear(2_000);
    expect(t.interrupt).toHaveBeenCalledOnce();
    expect(t.stream).toMatchObject({ toldToStop: true, silenced: false });
  });

  it("tells a person's words from its own loudspeaker", async () => {
    const owner = await speaking(() => ({ speaker: "owner", clear: true }));
    await owner.hear(2_000);
    expect(owner.interrupt).toHaveBeenCalledOnce();
    // The voice is known, so the words need not differ.
    expect(owner.stream.fromSomeone("two items need you")).toBe(true);
    const other = await speaking(() => ({ speaker: "other", text: "", stop: true }));
    await other.hear(2_000);
    expect(other.stream.fromSomeone("who owns that one")).toBe(false);
    const unknown = await speaking(() => null, false);
    await unknown.hear(600);
    expect(unknown.interrupt).toHaveBeenCalledOnce();
    expect(unknown.stream.fromSomeone("two items heed you")).toBe(false);
    expect(unknown.stream.fromSomeone("two items who owns them")).toBe(true);
  });

  it("knows whose voice it was that cut in", async () => {
    const owner = await speaking((asked) =>
      asked > 1 ? { speaker: "owner", clear: true } : { speaker: "other", text: "" },
    );
    await owner.hear(6_000);
    expect(owner.interrupt).toHaveBeenCalledOnce();
    expect(owner.stream).toMatchObject({ someoneElse: false, overReply: true });
    const other = await speaking((asked) => ({ speaker: "other", text: "", stop: asked > 1 }));
    await other.hear(6_000);
    expect(other.interrupt).toHaveBeenCalledOnce();
    expect(other.stream.someoneElse).toBe(true);
  });

  it("can still be stopped when nobody can say whose voice it is", async () => {
    for (const answer of [
      () => null,
      () => Promise.reject(new Error("offline")),
      () => new Promise<null>(() => {}),
    ]) {
      const t = await speaking(answer);
      await t.hear(3_500);
      expect(t.interrupt).toHaveBeenCalledOnce();
    }
    const off = await speaking(() => ({ speaker: "other", text: "" }), false);
    await off.hear(600);
    expect(off.interrupt).toHaveBeenCalledOnce();
    expect(off.ask).not.toHaveBeenCalled();
  });
});
