import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createReplyVoice, REST_ON_SCREEN } from "./directorReply";

const settle = () => vi.advanceTimersByTimeAsync(0);
/** Base64 of a 16-bit mono WAV of this length at 16 kHz. */
const clip = (name: string, ms: number) =>
  name.padEnd(Math.ceil(((44 + (ms / 1000) * 16_000 * 2) * 4) / 3), "A");

function setup() {
  const controller = new AbortController();
  const plays: {
    clip: string;
    start: () => void;
    end: (played?: boolean) => void;
    fail: () => void;
  }[] = [];
  const on = {
    preparePlayback: vi.fn(async () => {}),
    speakOnDevice: vi.fn(async (_text: string) => true),
    onNote: vi.fn(),
    onAnswering: vi.fn(),
    onCut: vi.fn(),
    onDone: vi.fn(),
  };
  const voice = createReplyVoice({
    signal: controller.signal,
    play: (audio, _length, onStart) =>
      new Promise((resolve, reject) => {
        plays.push({
          clip: audio,
          start: onStart,
          end: (played = true) => resolve(played),
          fail: () => reject(new Error()),
        });
      }),
    ...on,
  });
  const say = (index: number, text: string, ms: number | null, filler = false) => {
    voice.sentence(index, text, filler);
    if (ms !== null) voice.audio(index, clip(text, ms), 16_000);
    voice.spoken(index, ms !== null);
  };
  return { ...on, voice, plays, say, abort: () => controller.abort() };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("a reply played while it is still being written", () => {
  it("starts on the first sentence and reports the end only when all of it was heard", async () => {
    const t = setup();
    const heard = vi.fn();
    t.say(0, "Two items need you.", 1_000);
    await settle();
    expect(t.plays).toHaveLength(1);
    expect(t.onAnswering).not.toHaveBeenCalled();
    t.plays[0]!.start();
    expect(t.onAnswering).toHaveBeenCalledOnce();

    t.say(1, "Both are quick.", 1_000);
    t.voice.finish(heard);
    await settle();
    expect(t.plays).toHaveLength(1);
    t.plays[0]!.end();
    await settle();
    t.plays[1]!.start();
    expect(heard).not.toHaveBeenCalled();
    t.plays[1]!.end();
    await settle();
    expect(heard).toHaveBeenCalledWith(true, "Two items need you. Both are quick.");
    expect(t.onDone).toHaveBeenCalledOnce();
    expect(t.onNote).not.toHaveBeenCalled();
  });

  it("keeps only the played words when it is interrupted", async () => {
    const t = setup();
    const heard = vi.fn();
    t.say(0, "One second.", 500, true);
    t.say(1, "Two items need you today.", 2_000);
    t.say(2, "Both are quick.", 1_000);
    t.voice.finish(heard);
    await settle();
    t.plays[0]!.start();
    t.plays[0]!.end();
    await settle();
    t.plays[1]!.start();
    vi.advanceTimersByTime(1_000);
    t.abort();

    const [played] = t.onCut.mock.calls[0]!;
    expect("Two items need you today.").toContain(played);
    expect(played).toMatch(/^Two items/);
    expect(played).not.toContain("today");
    t.plays[1]!.end();
    await settle();
    expect(t.plays).toHaveLength(2);
    expect(heard).not.toHaveBeenCalled();
    expect(t.onDone).not.toHaveBeenCalled();
  });

  it("reads the whole reply in the device's voice when the server has none", async () => {
    const t = setup();
    const heard = vi.fn();
    t.say(0, "One second.", null, true);
    t.say(1, "Two items need you.", null);
    await settle();
    expect(t.speakOnDevice).not.toHaveBeenCalled();
    t.say(2, "Both are quick.", null);
    t.voice.finish(heard);
    await settle();
    expect(t.speakOnDevice).toHaveBeenCalledExactlyOnceWith("Two items need you. Both are quick.");
    expect(t.onNote).toHaveBeenCalledExactlyOnceWith("device");
    expect(heard).toHaveBeenCalledWith(true, "Two items need you. Both are quick.");
  });

  it("leaves a reply the voice refused on screen, even when only a filler was refused", async () => {
    const t = setup();
    const heard = vi.fn();
    t.voice.sentence(0, "One second.", true);
    t.voice.spoken(0, false, true);
    t.say(1, "Two items need you.", null);
    t.voice.finish(heard);
    await settle();
    expect(t.speakOnDevice).not.toHaveBeenCalled();
    expect(t.onNote).toHaveBeenCalledExactlyOnceWith("text");
    expect(heard).toHaveBeenCalledExactlyOnceWith(false, "");
    expect(t.onDone).toHaveBeenCalledOnce();
  });

  it("leaves out a sentence the connection broke off, and plays the one that replaces it", async () => {
    const t = setup();
    const heard = vi.fn();
    t.voice.sentence(0, "Two items", false);
    await settle();
    t.voice.sentence(0, "", true);
    t.say(1, "Two items need you.", 1_000);
    t.voice.finish(heard);
    await settle();
    expect(t.plays).toHaveLength(1);
    t.plays[0]!.start();
    t.plays[0]!.end();
    await settle();
    expect(heard).toHaveBeenCalledExactlyOnceWith(true, "Two items need you.");
    expect(t.onDone).toHaveBeenCalledOnce();
  });

  it("plays on past a sentence that was said before the answer came again", async () => {
    const t = setup();
    const heard = vi.fn();
    t.say(0, "Two things.", 1_000);
    t.voice.sentence(1, "The export", false);
    await settle();
    t.voice.sentence(1, "", true);
    t.say(3, "The export waits.", 1_000);
    t.voice.finish(heard);
    await settle();
    t.plays[0]!.start();
    t.plays[0]!.end();
    await settle();
    expect(t.plays).toHaveLength(2);
    expect(heard).not.toHaveBeenCalled();
    t.plays[1]!.start();
    t.plays[1]!.end();
    await settle();
    expect(heard).toHaveBeenCalledExactlyOnceWith(true, "Two things. The export waits.");
  });

  it("does not count a clip that stopped partway as heard, and leaves the rest on screen", async () => {
    const t = setup();
    const heard = vi.fn();
    t.say(0, "The export is running.", 1_000);
    t.say(1, "Pause the export now?", 1_000);
    t.say(2, "Say yes or no.", 1_000);
    t.voice.finish(heard);
    await settle();
    t.plays[0]!.start();
    t.plays[0]!.end();
    await settle();
    t.plays[1]!.start();
    vi.advanceTimersByTime(600);
    t.plays[1]!.end(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.plays).toHaveLength(2);
    expect(t.onNote).toHaveBeenCalledExactlyOnceWith("text");
    expect(t.speakOnDevice).not.toHaveBeenCalled();
    expect(heard).toHaveBeenCalledExactlyOnceWith(false, "The export is running. Pause the");
    expect(t.onDone).toHaveBeenCalledOnce();
  });

  it("does not count a sentence as heard when the connection ended before it did", async () => {
    const t = setup();
    const heard = vi.fn();
    t.voice.sentence(0, "Pause it?", false);
    t.voice.audio(0, clip("Pause it?", 1_000), 16_000);
    t.voice.finish(heard);
    await settle();
    t.plays[0]!.start();
    vi.advanceTimersByTime(1_000);
    t.plays[0]!.end();
    await settle();
    expect(heard).toHaveBeenCalledExactlyOnceWith(false, "Pause");
  });

  it("does not count a reply the device failed to finish as heard", async () => {
    const t = setup();
    const heard = vi.fn();
    t.speakOnDevice.mockResolvedValue(false);
    t.say(0, "Pause it?", null);
    t.voice.finish(heard);
    await settle();
    expect(heard).toHaveBeenCalledExactlyOnceWith(false, "");
  });

  it("never changes voice after it has started", async () => {
    const t = setup();
    const heard = vi.fn();
    t.say(0, "Two items need you.", 1_000);
    t.say(1, "Both are quick.", null);
    t.voice.finish(heard);
    await settle();
    t.plays[0]!.start();
    t.plays[0]!.end();
    await settle();
    expect(t.speakOnDevice).not.toHaveBeenCalled();
    expect(t.onNote).toHaveBeenCalledWith("text");
    expect(heard).toHaveBeenCalledWith(false, "Two items need you.");
  });
});

describe("a reply queued into a phone call", () => {
  function phoneSetup() {
    const speeches: {
      pieces: string[];
      closed: boolean;
      start: () => void;
      end: (whole: boolean) => void;
    }[] = [];
    const silence = vi.fn();
    const play = vi.fn(async () => true);
    const speakOnDevice = vi.fn(async (_text: string) => true);
    const on = { onNote: vi.fn(), onAnswering: vi.fn(), onCut: vi.fn(), onDone: vi.fn() };
    const voice = createReplyVoice({
      signal: new AbortController().signal,
      phone: {
        silence,
        speak: (onStart) => {
          let end = (_whole: boolean) => {};
          const ended = new Promise<boolean>((resolve) => {
            end = resolve;
          });
          const speech = { pieces: [] as string[], closed: false, start: onStart, end };
          speeches.push(speech);
          return {
            add: (audio) => void speech.pieces.push(audio),
            done: () => {
              speech.closed = true;
              return ended;
            },
          };
        },
      },
      preparePlayback: async () => {},
      play,
      speakOnDevice,
      ...on,
    });
    return { ...on, voice, speeches, silence, play, speakOnDevice };
  }

  it("queues pieces as they come, and sentences behind each other without a gap", async () => {
    const t = phoneSetup();
    const heard = vi.fn();
    t.voice.sentence(0, "Two items need you.", false);
    t.voice.audio(0, "one", 24_000);
    await settle();
    t.voice.audio(0, "two", 24_000);
    expect(t.speeches).toMatchObject([{ pieces: ["one", "two"], closed: false }]);
    t.voice.spoken(0, true);
    t.voice.sentence(1, "Both are for today.", false);
    t.voice.audio(1, "three", 24_000);
    t.voice.spoken(1, true);
    t.voice.finish(heard);
    // The second sentence waits in the phone's queue while the first is still playing.
    expect(t.speeches).toMatchObject([{ closed: true }, { pieces: ["three"], closed: true }]);
    t.speeches[0]!.start();
    expect(t.onAnswering).toHaveBeenCalledOnce();
    t.speeches[0]!.end(true);
    await settle();
    expect(heard).not.toHaveBeenCalled();
    t.speeches[1]!.start();
    t.speeches[1]!.end(true);
    await settle();
    expect(heard).toHaveBeenCalledOnce();
    expect(t.onDone).toHaveBeenCalledOnce();
    expect(t.play).not.toHaveBeenCalled();
  });

  it("says nothing after a sentence that was not played whole, and reports it as not heard", async () => {
    const t = phoneSetup();
    const heard = vi.fn();
    t.voice.sentence(0, "Pause the export.", false);
    t.voice.audio(0, "one", 24_000);
    t.voice.spoken(0, true);
    t.voice.sentence(1, "Shall I?", false);
    t.voice.audio(1, "two", 24_000);
    t.voice.spoken(1, true);
    t.voice.finish(heard);
    await settle();
    t.speeches[0]!.start();
    t.speeches[0]!.end(false);
    await settle();
    expect(t.silence).toHaveBeenCalled();
    expect(t.onNote).toHaveBeenCalledWith("text");
    expect(heard).toHaveBeenCalledExactlyOnceWith(false, expect.not.stringContaining("Shall I"));
    // A locked phone shows nothing, so the caller is told where the rest is.
    expect(t.speakOnDevice).toHaveBeenCalledExactlyOnceWith(REST_ON_SCREEN);
  });

  it("never counts a question the iPhone's own voice read out as heard", async () => {
    const t = phoneSetup();
    const heard = vi.fn();
    t.voice.sentence(0, "Shall I pause the export?", false);
    t.voice.spoken(0, false);
    t.voice.finish(heard);
    await settle();
    expect(t.speakOnDevice).toHaveBeenCalledExactlyOnceWith("Shall I pause the export?");
    expect(heard).toHaveBeenCalledExactlyOnceWith(false, "Shall I pause the export?");
  });

  it("queues nothing behind a sentence the server lost", async () => {
    const t = phoneSetup();
    t.voice.sentence(0, "Two items need you.", false);
    t.voice.audio(0, "one", 24_000);
    await settle();
    t.voice.spoken(0, false);
    t.voice.sentence(1, "Both are for today.", false);
    t.voice.audio(1, "two", 24_000);
    t.voice.spoken(1, true);
    expect(t.speeches).toHaveLength(1);
  });
});
