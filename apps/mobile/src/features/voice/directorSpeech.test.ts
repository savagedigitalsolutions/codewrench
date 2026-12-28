import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createDirectorSpeechTurn,
  playDirectorSpeech,
  transcribeDirectorSpeech,
} from "./directorSpeech";

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const playback = () => ({
  chunks: ["First.", "Second.", "Third."],
  current: () => true,
  preview: false,
  preparePlayback: vi.fn(async () => {}),
  synthesize: vi.fn(
    async (text: string, _signal: AbortSignal): Promise<string | null | false> => text,
  ),
  play: vi.fn(async (_clip: string, _length: number) => true),
  speakOnDevice: vi.fn(async (_text: string) => true),
});

describe("Director playback", () => {
  it("falls back once without queuing extra speech or playing a late clip", async () => {
    const slow = deferred<string>();
    const audio = playback();
    audio.synthesize.mockReturnValueOnce(slow.promise);
    const run = playDirectorSpeech(audio);
    await vi.advanceTimersByTimeAsync(1099);
    expect(audio.speakOnDevice).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(audio.synthesize.mock.calls[0]![1].aborted).toBe(true);
    slow.resolve("late");
    await vi.advanceTimersByTimeAsync(100);
    expect(audio.synthesize).toHaveBeenCalledTimes(1);
    expect(audio.speakOnDevice.mock.calls).toEqual([["First. Second. Third."]]);
    expect(audio.play).not.toHaveBeenCalled();
  });
  it("counts setup against the wait budget and gates fallback on the released mic", async () => {
    const audio = playback();
    const ready = deferred<void>();
    audio.preparePlayback.mockReturnValueOnce(ready.promise);
    audio.synthesize.mockReturnValueOnce(deferred<string>().promise);
    const run = playDirectorSpeech(audio);
    await vi.advanceTimersByTimeAsync(1200);
    expect(audio.speakOnDevice).not.toHaveBeenCalled();
    ready.resolve();
    await run;
    expect(audio.speakOnDevice).toHaveBeenCalledOnce();
    expect(audio.play).not.toHaveBeenCalled();
  });

  it("keeps one voice in a conversation: waits longer, and never changes part way", async () => {
    const audio = { ...playback(), onUnspoken: vi.fn() };
    const slow = deferred<string>();
    audio.synthesize.mockReturnValueOnce(slow.promise);
    audio.synthesize.mockRejectedValueOnce(new Error("offline"));
    const run = playDirectorSpeech(audio);
    await vi.advanceTimersByTimeAsync(3000);
    slow.resolve("late");
    await vi.advanceTimersByTimeAsync(20_000);
    await run;
    expect(audio.play).toHaveBeenCalledWith("late", expect.anything());
    expect(audio.speakOnDevice).not.toHaveBeenCalled();
    expect(audio.onUnspoken).toHaveBeenCalled();
  });

  it("counts a reply as heard only when every clip played to its end", async () => {
    const whole = playback();
    expect(await playDirectorSpeech(whole)).toBe(true);

    // The second clip starts, then breaks off.
    const broken = playback();
    broken.play.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await playDirectorSpeech(broken)).toBe(false);
    expect(broken.play).toHaveBeenCalledTimes(3);
    expect(broken.speakOnDevice).not.toHaveBeenCalled();

    const unread = playback();
    unread.synthesize.mockRejectedValueOnce(new Error("offline"));
    unread.speakOnDevice.mockResolvedValueOnce(false);
    expect(await playDirectorSpeech(unread)).toBe(false);
  });

  it("reads nothing on the device when the voice refused the first words", async () => {
    const audio = { ...playback(), onUnspoken: vi.fn() };
    audio.synthesize.mockResolvedValueOnce(false);
    expect(await playDirectorSpeech(audio)).toBe(false);
    expect(audio.speakOnDevice).not.toHaveBeenCalled();
    expect(audio.play).not.toHaveBeenCalled();
    expect(audio.onUnspoken).toHaveBeenCalledOnce();

    const away = { ...playback(), onUnspoken: vi.fn() };
    away.synthesize.mockResolvedValueOnce(null);
    expect(await playDirectorSpeech(away)).toBe(true);
    expect(away.speakOnDevice).toHaveBeenCalledOnce();
    expect(away.onUnspoken).not.toHaveBeenCalled();
  });

  it("stops a one-voice reply when a clip breaks off, or when no voice can read it", async () => {
    const broken = { ...playback(), onUnspoken: vi.fn() };
    broken.play.mockResolvedValueOnce(false);
    expect(await playDirectorSpeech(broken)).toBe(false);
    expect(broken.play).toHaveBeenCalledOnce();
    expect(broken.speakOnDevice).not.toHaveBeenCalled();
    expect(broken.onUnspoken).toHaveBeenCalledOnce();

    const silent = { ...playback(), onUnspoken: vi.fn() };
    silent.synthesize.mockRejectedValueOnce(new Error("offline"));
    silent.speakOnDevice.mockResolvedValueOnce(false);
    expect(await playDirectorSpeech(silent)).toBe(false);
    expect(silent.onUnspoken).toHaveBeenCalledOnce();
  });

  it("cancels during the extra opening wait without playing either voice", async () => {
    const audio = playback();
    const controller = new AbortController();
    const late = deferred<string>();
    audio.synthesize.mockReturnValueOnce(late.promise);
    const run = playDirectorSpeech({
      ...audio,
      signal: controller.signal,
      basicVoiceOnly: () => true,
    });
    await vi.advanceTimersByTimeAsync(1250);
    controller.abort();
    expect(audio.synthesize.mock.calls[0]![1].aborted).toBe(true);
    await run;
    late.resolve("late");
    await vi.advanceTimersByTimeAsync(500);
    expect(audio.speakOnDevice).not.toHaveBeenCalled();
    expect(audio.play).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not discard a ready opening clip while waiting for the mic to close", async () => {
    const audio = playback();
    const ready = deferred<void>();
    const late = deferred<string>();
    audio.preparePlayback.mockReturnValueOnce(ready.promise);
    audio.synthesize.mockReturnValueOnce(late.promise);
    const run = playDirectorSpeech({ ...audio, basicVoiceOnly: () => true });
    await vi.advanceTimersByTimeAsync(1250);
    late.resolve("First.");
    await vi.advanceTimersByTimeAsync(600);
    expect(audio.play).not.toHaveBeenCalled();
    ready.resolve();
    await run;
    expect(audio.speakOnDevice).not.toHaveBeenCalled();
    expect(audio.play.mock.calls.map(([clip]) => clip)).toEqual(audio.chunks);
  });

  it("does not extend the preview deadline even with only basic speech available", async () => {
    const audio = playback();
    audio.synthesize.mockReturnValueOnce(deferred<string>().promise);
    const run = playDirectorSpeech({ ...audio, preview: true, basicVoiceOnly: () => true });
    await vi.advanceTimersByTimeAsync(8000);
    expect(audio.speakOnDevice).toHaveBeenCalledOnce();
    await run;
  });

  it("interrupts a pending preview without waiting for synthesis", async () => {
    const audio = playback();
    const controller = new AbortController();
    audio.synthesize.mockReturnValueOnce(deferred<string>().promise);
    const run = playDirectorSpeech({ ...audio, preview: true, signal: controller.signal });
    controller.abort();
    await run;
    expect(audio.play).not.toHaveBeenCalled();
    expect(audio.speakOnDevice).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("falls back from the first unplayed clip without repeating completed speech", async () => {
    const audio = playback();
    audio.play.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("player"));
    await playDirectorSpeech(audio);
    expect(audio.speakOnDevice.mock.calls).toEqual([["Second. Third."]]);
  });

  it("cancels the prefetched clip before reading the remainder on device", async () => {
    const audio = playback();
    audio.synthesize
      .mockResolvedValueOnce("First.")
      .mockReturnValueOnce(deferred<string>().promise);
    audio.play.mockRejectedValueOnce(new Error("device error"));
    audio.speakOnDevice.mockImplementationOnce(async () => {
      expect(audio.synthesize.mock.calls[1]![1].aborted).toBe(true);
      return true;
    });
    await playDirectorSpeech(audio);
    expect(audio.speakOnDevice).toHaveBeenCalledOnce();
  });
  it("prefetches during playback and limits only the silence between clips", async () => {
    const audio = playback();
    const speaking = deferred<boolean>();
    const next = deferred<string>();
    audio.play.mockReturnValueOnce(speaking.promise);
    audio.synthesize.mockResolvedValueOnce("First.").mockReturnValueOnce(next.promise);
    const run = playDirectorSpeech(audio);
    await vi.advanceTimersByTimeAsync(5000);
    expect(audio.synthesize).toHaveBeenCalledTimes(2);
    speaking.resolve(true);
    await vi.advanceTimersByTimeAsync(800);
    next.resolve("Second.");
    await run;
    expect(audio.play.mock.calls.map(([text]) => text)).toEqual(audio.chunks);
    expect(audio.speakOnDevice).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("speaks only the remainder after a synthesis failure", async () => {
    const audio = playback();
    audio.synthesize.mockResolvedValueOnce("first").mockRejectedValueOnce(new Error("offline"));
    await playDirectorSpeech(audio);
    expect(audio.speakOnDevice.mock.calls).toEqual([["Second. Third."]]);
  });
  it("respects interruptions and preserves selected voice previews", async () => {
    const slow = deferred<string>();
    const audio = playback();
    audio.preview = true;
    audio.synthesize.mockReturnValueOnce(slow.promise);
    const run = playDirectorSpeech(audio);
    await vi.advanceTimersByTimeAsync(4000);
    audio.current = () => false;
    slow.resolve("late");
    await run;
    expect(audio.play).not.toHaveBeenCalled();
    expect(audio.speakOnDevice).not.toHaveBeenCalled();
  });
});

describe("Director transcription", () => {
  it("starts recognition alongside server encoding and ignores late server results", async () => {
    const slow = deferred<string>();
    const device = vi.fn(async () => "on device");
    const received = vi.fn();
    const server = vi.fn((_signal: AbortSignal) => slow.promise);
    const run = transcribeDirectorSpeech({
      server,
      device,
      serverFirst: false,
    }).then(received);
    await vi.advanceTimersByTimeAsync(0);
    expect(received.mock.calls).toEqual([["on device"]]);
    expect(server.mock.calls[0]?.[0].aborted).toBe(true);
    await run;
    slow.resolve("late");
    await vi.advanceTimersByTimeAsync(100);
    expect(received.mock.calls).toEqual([["on device"]]);
  });
  it("does not treat a stalled confirmation as permission to use local recognition", async () => {
    const slow = deferred<string>();
    const server = vi.fn((_signal: AbortSignal) =>
      slow.promise.then(() => {
        throw new Error("late");
      }),
    );
    const device = vi.fn(async () => "yes");
    const result = transcribeDirectorSpeech({ server, device, serverFirst: true });
    const check = expect(result).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(12_000);
    await check;
    expect(server.mock.calls[0]?.[0].aborted).toBe(true);
    slow.resolve("");
    await vi.advanceTimersByTimeAsync(0);
    expect(device).not.toHaveBeenCalled();
  });

  it("gives a dropped request longer, once, and still does not take the phone's word", async () => {
    const device = vi.fn(async () => "yes");
    const late = deferred<string>();
    const run = transcribeDirectorSpeech({
      server: (_signal, onDropped) => {
        onDropped();
        return late.promise;
      },
      device,
      serverFirst: true,
    });
    await vi.advanceTimersByTimeAsync(40_000);
    late.resolve("no");
    expect(await run).toBe("no");

    let drop = () => {};
    const never = transcribeDirectorSpeech({
      server: (_signal, onDropped) => {
        drop = onDropped;
        drop();
        return deferred<string>().promise;
      },
      device,
      serverFirst: true,
    });
    const check = expect(never).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(30_000);
    drop();
    await vi.advanceTimersByTimeAsync(15_000);
    await check;
    expect(device).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not take the phone's word when a dropped request was given up", async () => {
    const device = vi.fn(async () => "Director, confirm");
    await expect(
      transcribeDirectorSpeech({
        server: async (_signal, onDropped) => {
          onDropped();
          throw new Error("No answer in time.");
        },
        device,
        serverFirst: true,
      }),
    ).rejects.toThrow("timed out");
    expect(device).not.toHaveBeenCalled();
  });

  it("cancels a stalled server and device together on discard", async () => {
    const turn = createDirectorSpeechTurn(() => null);
    const server = vi.fn((_signal: AbortSignal) => deferred<string>().promise);
    const device = vi.fn((_signal: AbortSignal) => deferred<string>().promise);
    const result = transcribeDirectorSpeech({
      server,
      device,
      serverFirst: false,
      signal: turn.signal,
    });
    turn.cancel();
    expect(await result).toBe("");
    expect(server.mock.calls[0]?.[0].aborted).toBe(true);
    expect(device.mock.calls[0]?.[0].aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for server recognition during confirmation", async () => {
    const slow = deferred<string>();
    const device = vi.fn(async () => "yes");
    const run = transcribeDirectorSpeech({
      server: () => slow.promise,
      device,
      serverFirst: true,
    });
    await vi.advanceTimersByTimeAsync(3000);
    expect(device).not.toHaveBeenCalled();
    slow.resolve("no");
    expect(await run).toBe("no");
  });
  it("falls back on device only after a confirmation server error", async () => {
    const server = deferred<string>();
    const device = vi.fn(async () => "no");
    const run = transcribeDirectorSpeech({
      server: () =>
        server.promise.then(() => {
          throw new Error("offline");
        }),
      device,
      serverFirst: true,
    });
    await vi.advanceTimersByTimeAsync(3000);
    expect(device).not.toHaveBeenCalled();
    server.resolve("");
    expect(await run).toBe("no");
  });
  it("stops local recognition when the server detects silence", async () => {
    const slow = deferred<string>();
    const device = vi.fn((_signal: AbortSignal) => deferred<string>().promise);
    const run = transcribeDirectorSpeech({
      server: () => slow.promise,
      device,
      serverFirst: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    slow.resolve("");
    expect(await run).toBe("");
    expect(device.mock.calls[0]?.[0].aborted).toBe(true);
  });
  it.each(["  ", "...", "[silence]"])("ignores a fast blank device result %j", async (text) => {
    const slow = deferred<string>();
    const run = transcribeDirectorSpeech({
      server: () => slow.promise,
      device: async () => text,
      serverFirst: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    slow.resolve("keep going");
    expect(await run).toBe("keep going");
  });
  it("uses the server if the native recognizer is unavailable", async () => {
    const slow = deferred<string>();
    const run = transcribeDirectorSpeech({
      server: () => slow.promise,
      device: async () => null,
      serverFirst: false,
    });
    await vi.advanceTimersByTimeAsync(2100);
    slow.resolve("server");
    expect(await run).toBe("server");
  });
  it("preserves the original error when both routes fail", async () => {
    await expect(
      transcribeDirectorSpeech({
        server: async () => {
          throw new Error("offline");
        },
        device: async () => {
          throw new Error("unsupported");
        },
        serverFirst: false,
      }),
    ).rejects.toThrow("offline");
  });
});

describe("Director speech turns", () => {
  it("warms once on sustained speech and reuses preparation without reading audio", async () => {
    const prepared = { locale: "en-US", transcribe: vi.fn(async () => "hello") };
    const prepare = vi.fn(async () => prepared);
    const turn = createDirectorSpeechTurn(() => ({ prepare }));
    expect(turn.silenceProgress(5000, false)).toBeNull();
    turn.noteSpeech(5100, false);
    expect(prepare).not.toHaveBeenCalled();
    turn.noteSpeech(5190, false);
    turn.noteSpeech(5280, false);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(await turn.prepare()).toBe(prepared);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepared.transcribe).not.toHaveBeenCalled();
  });

  it("skips speculative preparation during approval and tolerates unavailable assets", async () => {
    const prepare = vi.fn(async () => {
      throw new Error("unsupported locale");
    });
    const turn = createDirectorSpeechTurn(() => ({ prepare }));
    turn.noteSpeech(0, true);
    turn.noteSpeech(90, true);
    expect(prepare).not.toHaveBeenCalled();
    expect(turn.silenceProgress(1090, false)).toBeLessThan(1);
    expect(turn.silenceProgress(1140, false)).toBe(1);
    expect(await turn.prepare()).toBeNull();
  });

  it("waits for the rest of an unfinished sentence, but never hurries an approval", () => {
    const after = (partial: string, pendingApproval = false, askedMs?: number) => {
      const turn = createDirectorSpeechTurn(() => null);
      turn.noteSpeech(0, pendingApproval);
      for (let at = 90; at <= 2000; at += 90) turn.noteSpeech(at, pendingApproval);
      turn.noteSpeech(2000, pendingApproval);
      return (ms: number) => turn.silenceProgress(2000 + ms, false, false, partial, askedMs);
    };
    expect(after("Move the export to")(1799)).toBeLessThan(1);
    expect(after("Move the export to")(1800)).toBe(1);
    expect(after("What needs me today?")(600)).toBe(1);
    expect(after("Is that all right?", true)(1049)).toBeLessThan(1);
    expect(after("Is that all right?", true)(1050)).toBe(1);
    // The server listened to the turn itself, so its advice goes before the words alone.
    expect(after("Move the export to", false, 350)(350)).toBe(1);
    expect(after("What needs me today?", false, 1800)(1799)).toBeLessThan(1);
    expect(after("Is that all right?", true, 350)(1049)).toBeLessThan(1);
  });

  it("cancels preparation for discarded recordings", async () => {
    const prepare = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      await Promise.resolve();
      if (signal.aborted) throw new Error("cancelled");
      return { locale: "en-US", transcribe: async () => "discarded" };
    });
    const turn = createDirectorSpeechTurn(() => ({ prepare }));
    turn.noteSpeech(0, false);
    turn.noteSpeech(90, false);
    turn.cancel();
    expect(prepare.mock.calls[0]?.[0].signal.aborted).toBe(true);
    expect(await turn.prepare()).toBeNull();
  });

  it.each([true, false])(
    "finishes a short reply sooner after a long initial wait (work=%s)",
    (work) => {
      const turn = createDirectorSpeechTurn(() => null);
      for (const at of [8000, 8090, 8180, 8270]) turn.noteSpeech(at, false);
      expect(turn.silenceProgress(8809, work)).toBeLessThan(1);
      expect(turn.silenceProgress(8810, work)).toBe(1);
    },
  );

  it("resets on resumed speech and restores room for natural pauses", () => {
    const turn = createDirectorSpeechTurn(() => null);
    for (const at of [0, 90, 180]) turn.noteSpeech(at, false);
    expect(turn.silenceProgress(630, false)).toBeLessThan(1);
    turn.noteSpeech(720, false);
    expect(turn.silenceProgress(720, false)).toBe(0);
    expect(turn.silenceProgress(1620, false)).toBeLessThan(1);
    expect(turn.silenceProgress(1800, false)).toBe(1);
  });

  it("keeps the usual windows for extended speech and isolated noise", () => {
    const turn = createDirectorSpeechTurn(() => null);
    turn.noteSpeech(0, false);
    expect(turn.silenceProgress(630, true)).toBeLessThan(1);
    turn.noteSpeech(90, false);
    expect(turn.silenceProgress(720, true)).toBeLessThan(1);
    for (let at = 180; at <= 1800; at += 90) turn.noteSpeech(at, false);
    expect(turn.silenceProgress(2430, true)).toBeLessThan(1);
    expect(turn.silenceProgress(2520, true)).toBe(1);
    expect(turn.silenceProgress(2700, false)).toBeLessThan(1);
    expect(turn.silenceProgress(2880, false)).toBe(1);
  });
});

it("shortens only uninterrupted navigation questions, never confirmation or resumed speech", () => {
  const turn = createDirectorSpeechTurn(() => null);
  turn.noteSpeech(0, false);
  turn.noteSpeech(90, false);
  expect(turn.silenceProgress(509, false, true)).toBeLessThan(1);
  expect(turn.silenceProgress(510, false, true)).toBe(1);
  expect(turn.silenceProgress(510, true, true)).toBeLessThan(1);
  turn.noteSpeech(520, false);
  expect(turn.silenceProgress(950, false, true)).toBeLessThan(1);
  const approval = createDirectorSpeechTurn(() => null);
  approval.noteSpeech(0, true);
  expect(approval.silenceProgress(1000, false, true)).toBeLessThan(1);
});
