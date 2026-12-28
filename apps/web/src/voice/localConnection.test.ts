import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ElevenAudio } from "./elevenAudio";
import {
  bytesToBase64,
  createLocalVoiceConnection,
  isBlankLocalTranscript,
  pcm16Rms,
  type LocalVoiceMeter,
} from "./localConnection";
import type { VoiceConnectionState } from "./liveConnection";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function makePcmChunk(amplitude: number, samples = 2048): string {
  const bytes = new Uint8Array(samples * 2);
  const view = new DataView(bytes.buffer);
  const value = Math.max(-32768, Math.min(32767, Math.round(amplitude * 32767)));
  for (let i = 0; i < samples; i++) {
    view.setInt16(i * 2, i % 2 === 0 ? value : -value, true);
  }
  return bytesToBase64(bytes);
}

function createFakeAudio() {
  let onChunk: ((base64: string) => void) | null = null;
  const played: Array<{ base64: string; sampleRate: number | undefined }> = [];
  const interrupt = vi.fn();
  const mute = vi.fn();
  const resume = vi.fn(async () => {});
  const dispose = vi.fn();
  const audio: ElevenAudio = {
    start: async (cb) => {
      onChunk = cb;
    },
    play: (base64, sampleRate) => {
      played.push({ base64, sampleRate });
    },
    interrupt,
    mute,
    resume,
    dispose,
  };
  return {
    audio,
    emit: (chunk: string) => onChunk?.(chunk),
    played,
    interrupt,
    mute,
    resume,
    dispose,
  };
}

describe("localConnection", () => {
  it("computes PCM16 RMS and filters blank Whisper artifacts", () => {
    const quiet = new Uint8Array(40);
    expect(pcm16Rms(quiet)).toBe(0);
    const loud = new Uint8Array(4);
    new DataView(loud.buffer).setInt16(0, 16384, true);
    new DataView(loud.buffer).setInt16(2, -16384, true);
    expect(pcm16Rms(loud)).toBeCloseTo(0.5, 2);

    expect(isBlankLocalTranscript("")).toBe(true);
    expect(isBlankLocalTranscript("   ... ")).toBe(true);
    expect(isBlankLocalTranscript("[BLANK_AUDIO]")).toBe(true);
    expect(isBlankLocalTranscript("(silence)")).toBe(true);
    expect(isBlankLocalTranscript("What is blocked?")).toBe(false);
  });

  it("captures hands-free speech via VAD, transcribes locally, and plays Kokoro TTS", async () => {
    const fake = createFakeAudio();
    const utterances: string[] = [];
    const transcripts: Array<{ role: string; text: string }> = [];
    const states: VoiceConnectionState[] = [];
    const meters: LocalVoiceMeter[] = [];
    const transcribe = vi.fn(async () => "What is blocked right now?");
    const speak = vi.fn(async () => ({
      audioBase64: makePcmChunk(0.1, 4800),
      sampleRate: 24000,
    }));

    const conn = createLocalVoiceConnection({
      transcribe,
      speak,
      onUtterance: (_id, text) => utterances.push(text),
      onTranscript: (role, text) => transcripts.push({ role, text }),
      onState: (next) => states.push(next),
      onMeter: (meter) => meters.push(meter),
      audio: () => fake.audio,
    });

    await conn.start();
    expect(states.at(-1)?.phase).toBe("connected");

    // Pre-roll quiet chunk + 3 speech chunks + 8 silence chunks => commits utterance.
    fake.emit(makePcmChunk(0));
    fake.emit(makePcmChunk(0.08));
    fake.emit(makePcmChunk(0.09));
    fake.emit(makePcmChunk(0.07));
    for (let i = 0; i < 8; i++) fake.emit(makePcmChunk(0));

    await vi.waitFor(() => expect(utterances).toEqual(["What is blocked right now?"]));
    expect(transcribe).toHaveBeenCalledOnce();
    expect(transcripts).toEqual([{ role: "User", text: "What is blocked right now?" }]);
    expect(meters.some((m) => m.audioLevel > 0.3)).toBe(true);
    expect(meters.some((m) => m.silenceProgress > 0.5)).toBe(true);

    conn.append("Two items are waiting on you.", true);
    await vi.waitFor(() =>
      expect(speak).toHaveBeenCalledWith(
        "Two items are waiting on you.",
        expect.any(AbortSignal),
        expect.any(String),
      ),
    );
    await vi.waitFor(() => expect(fake.played).toHaveLength(1));
    expect(fake.played[0]?.sampleRate).toBe(24000);
    expect(transcripts.at(-1)).toEqual({
      role: "Voice",
      text: "Two items are waiting on you.",
    });

    conn.end();
    expect(fake.dispose).toHaveBeenCalledTimes(1);
    expect(states.at(-1)?.phase).toBe("ended");
  });

  it("supports barge-in interruption while Kokoro speech is playing", async () => {
    const fake = createFakeAudio();
    let resolveSpeak!: (v: { audioBase64: string; sampleRate: number }) => void;
    const speak = vi.fn(
      () =>
        new Promise<{ audioBase64: string; sampleRate: number }>((resolve) => {
          resolveSpeak = resolve;
        }),
    );
    const transcribe = vi.fn(async () => "[BLANK_AUDIO]");
    const utterances: string[] = [];

    const conn = createLocalVoiceConnection({
      transcribe,
      speak,
      onUtterance: (_id, text) => utterances.push(text),
      onTranscript: () => {},
      onState: () => {},
      audio: () => fake.audio,
    });

    await conn.start();
    conn.append("Long answer starting now.", true);
    expect(speak).toHaveBeenCalledTimes(1);

    // User speaks loudly enough to barge in while TTS is in flight.
    fake.emit(makePcmChunk(0.12));
    expect(fake.interrupt).toHaveBeenCalled();

    // Late TTS response is discarded and never played.
    resolveSpeak({ audioBase64: makePcmChunk(0.1, 1000), sampleRate: 24000 });
    await Promise.resolve();
    expect(fake.played).toHaveLength(0);

    // Finishing the barge-in speech with blank transcript does not emit an utterance.
    fake.emit(makePcmChunk(0.1));
    for (let i = 0; i < 8; i++) fake.emit(makePcmChunk(0));
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledTimes(2));
    expect(utterances).toEqual([]);

    conn.dispose();
  });

  it("prefetches multi-sentence replies in chunks and logs a single cohesive transcript entry", async () => {
    const fake = createFakeAudio();
    const transcripts: Array<{ role: string; text: string }> = [];
    const speak = vi.fn(async () => ({
      audioBase64: makePcmChunk(0.1, 2400),
      sampleRate: 24000,
    }));

    const conn = createLocalVoiceConnection({
      transcribe: async () => "",
      speak,
      onUtterance: () => {},
      onTranscript: (role, text) => transcripts.push({ role, text }),
      onState: () => {},
      audio: () => fake.audio,
    });

    await conn.start();
    const longReply =
      "First sentence explains that two deploys completed cleanly on the production server. Second sentence asks whether you want to review the pending approvals next.";
    conn.append(longReply, true);

    await vi.waitFor(() => expect(fake.played).toHaveLength(2));
    expect(speak).toHaveBeenCalledTimes(2);
    expect(transcripts).toEqual([{ role: "Voice", text: longReply }]);

    conn.dispose();
  });
});

describe("local call resilience", () => {
  const reply =
    "First sentence explains that two deploys completed cleanly on the production server. Second sentence asks whether you want to review the pending approvals next.";
  const pcm = { audioBase64: makePcmChunk(0.1, 24000), sampleRate: 24000 };
  function fixture(local = true, director = false) {
    vi.useFakeTimers();
    const fake = createFakeAudio();
    class Line extends EventTarget {
      constructor(readonly text: string) {
        super();
      }
      voice?: { localService: boolean };
      rate?: number;
    }
    const lines: Line[] = [];
    const cancel = vi.fn();
    const engine = {
      speak: (line: Line) => lines.push(line),
      cancel,
      speaking: false,
      pending: false,
      getVoices: () => [
        { lang: "en-US", localService: false },
        { lang: "en-US", localService: local },
      ],
    };
    vi.stubGlobal("window", { speechSynthesis: engine });
    vi.stubGlobal("SpeechSynthesisUtterance", Line);
    const request = deferred<typeof pcm>();
    const speak = vi.fn(async (_text: string, _signal: AbortSignal) => request.promise);
    const transcribe = vi.fn(
      async (_input: string, _rate: number, _signal: AbortSignal): Promise<string> => "",
    );
    const onSpeechStart = vi.fn();
    const onTranscript = vi.fn(),
      onUtterance = vi.fn(),
      onState = vi.fn();
    const conn = createLocalVoiceConnection({
      speak,
      transcribe,
      onTranscript,
      onUtterance,
      onState,
      onSpeechStart,
      ...(director ? { useDeviceSpeech: () => true, speechSpeed: () => 1.15 } : {}),
      audio: () => fake.audio,
    });
    const quiet = (count: number) => {
      for (let i = 0; i < count; i++) fake.emit(makePcmChunk(0));
    };
    const say = (pause = 8) => {
      fake.emit(makePcmChunk(0.12));
      fake.emit(makePcmChunk(0.12));
      quiet(pause);
    };
    return {
      conn,
      request,
      speak,
      fake,
      lines,
      cancel,
      onTranscript,
      onUtterance,
      onState,
      onSpeechStart,
      say,
      quiet,
      transcribe,
      engine,
    };
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(["mute", "cancel"] as const)(
    "invalidates committed speech and buffered successors on %s",
    async (action) => {
      const { conn, say, transcribe, onTranscript, onUtterance, onState } = fixture(true, true);
      const slow = deferred<string>();
      transcribe
        .mockReturnValueOnce(slow.promise)
        .mockResolvedValueOnce("Yes")
        .mockResolvedValueOnce("New destination");
      await conn.start();
      say();
      say();
      await vi.advanceTimersByTimeAsync(0);
      expect(onUtterance).not.toHaveBeenCalled();
      if (action === "mute") {
        conn.mute(true);
        conn.mute(false);
      } else conn.cancelPending();
      expect(transcribe.mock.calls[0]![2].aborted).toBe(true);
      expect(onState.mock.calls.at(-1)?.[0]).toMatchObject({
        transcribing: false,
        userSpeaking: false,
      });
      say();
      await vi.advanceTimersByTimeAsync(0);
      expect(onUtterance).toHaveBeenCalledExactlyOnceWith(expect.any(String), "New destination");
      slow.resolve("Open the first one");
      await vi.advanceTimersByTimeAsync(0);
      expect(onTranscript.mock.calls).toEqual([["User", "New destination"]]);
      expect(onUtterance).toHaveBeenCalledOnce();
      conn.end();
    },
  );

  it("drops a long Director turn without truncating its cancellation", async () => {
    const { conn, say, transcribe, onUtterance } = fixture(true, true);
    transcribe.mockResolvedValueOnce("Director, confirm".padEnd(4000) + "no, stop");
    await conn.start();
    say();
    await vi.advanceTimersByTimeAsync(0);
    expect(transcribe).toHaveBeenCalled();
    expect(onUtterance).not.toHaveBeenCalled();
    conn.end();
  });

  it("ignores failed full recognition after cancellation without ending the next call destination", async () => {
    const { conn, say, transcribe, onState, onUtterance } = fixture(true, true);
    const full = deferred<string>();
    transcribe.mockResolvedValueOnce("").mockReturnValueOnce(full.promise);
    await conn.start();
    say();
    await vi.advanceTimersByTimeAsync(0);
    expect(transcribe).toHaveBeenCalledTimes(2);
    conn.cancelPending();
    full.reject(new Error("offline"));
    await vi.advanceTimersByTimeAsync(0);
    expect(onState.mock.calls.at(-1)?.[0]).toMatchObject({
      phase: "connected",
      transcribing: false,
    });
    expect(onUtterance).not.toHaveBeenCalled();
    conn.end();
  });

  it("doesn't retry an invalidated blank clip or dispatch after a transcript callback cancels", async () => {
    const { conn, say, transcribe, onTranscript, onUtterance } = fixture(true, true);
    transcribe.mockResolvedValueOnce("").mockResolvedValueOnce("Go back");
    await conn.start();
    say();
    conn.mute(true);
    conn.mute(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(transcribe).toHaveBeenCalledOnce();
    onTranscript.mockImplementationOnce(() => conn.cancelPending());
    say();
    await vi.advanceTimersByTimeAsync(0);
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith("User", "Go back");
    expect(onUtterance).not.toHaveBeenCalled();
    conn.end();
  });

  it.each(["Any blockers?", "What’s   running?!", "Brief me.", "What did you say?"])(
    "commits a delayed complete clip between frames only once for %s",
    async (words) => {
      const { conn, say, quiet, transcribe, onUtterance } = fixture(true, true);
      const slow = deferred<string>();
      transcribe.mockReturnValueOnce(slow.promise);
      await conn.start();
      say(4);
      expect(onUtterance).not.toHaveBeenCalled();
      slow.resolve(words);
      await vi.advanceTimersByTimeAsync(0);
      expect(onUtterance).toHaveBeenCalledExactlyOnceWith(expect.any(String), words);
      quiet(6);
      expect(transcribe).toHaveBeenCalledOnce();
      conn.end();
    },
  );

  it("prepares only the first phrase silently, then streams a matching reply and cancels the next phrase", async () => {
    const { conn, speak, fake, request, onTranscript } = fixture(true, true);
    speak.mockResolvedValueOnce(pcm);
    await conn.start();
    conn.prepareSpeech("Two builds passed. Old prediction.");
    conn.prepareSpeech("Two builds passed.");
    await vi.advanceTimersByTimeAsync(1000);
    expect(speak).toHaveBeenCalledExactlyOnceWith(
      "Two builds passed.",
      expect.any(AbortSignal),
      expect.any(String),
    );
    expect(fake.played).toHaveLength(0);
    expect(onTranscript).not.toHaveBeenCalled();
    conn.append("Two builds passed. One failed.", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(speak.mock.calls.map(([text]) => text)).toEqual(["Two builds passed.", "One failed."]);
    expect(fake.played).toHaveLength(1);
    conn.cancelPending();
    request.resolve(pcm);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fake.played).toHaveLength(1);
    conn.end();
  });

  it("cancels abandoned predictions and slow synthesis when device speech takes over", async () => {
    const { conn, speak, lines } = fixture(true, true);
    await conn.start();
    conn.prepareSpeech("Old.");
    conn.prepareSpeech("New.");
    expect(speak.mock.calls[0]![1].aborted).toBe(true);
    conn.append("New.", true);
    await vi.advanceTimersByTimeAsync(649);
    expect(speak.mock.calls[1]![1].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(speak.mock.calls[1]![1].aborted).toBe(true);
    expect(lines[0]?.text).toBe("New.");
    conn.end();
  });

  it("does not reuse a prediction across a destination change", async () => {
    const { conn, speak, request, fake } = fixture(true, true);
    await conn.start();
    conn.prepareSpeech("Welcome.");
    conn.cancelPending();
    speak.mockResolvedValueOnce(pcm);
    conn.append("Welcome.", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(speak).toHaveBeenCalledTimes(2);
    expect(fake.played).toHaveLength(1);
    request.reject(new Error("old request"));
    await vi.advanceTimersByTimeAsync(0);
    conn.end();
  });

  it("suppresses a single echoed confirmation but accepts it after the acoustic tail", async () => {
    const { conn, say, speak, transcribe, onUtterance } = fixture(true, true);
    speak.mockResolvedValue(pcm);
    transcribe.mockResolvedValue("Yes.");
    await conn.start();
    conn.append("Say yes to confirm.", true);
    await vi.advanceTimersByTimeAsync(100);
    say();
    await vi.advanceTimersByTimeAsync(300);
    expect(onUtterance).not.toHaveBeenCalled();
    say();
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance).toHaveBeenCalledExactlyOnceWith(expect.any(String), "Yes.");
    conn.end();
  });

  it("keeps a barge-in matching the next buffered phrase before it is audible", async () => {
    const { conn, say, speak, fake, transcribe, onUtterance } = fixture(true, true);
    speak.mockResolvedValue(pcm);
    transcribe.mockResolvedValue("Go back.");
    await conn.start();
    conn.append("Two builds passed. Go back.", true);
    await vi.advanceTimersByTimeAsync(940);
    expect(fake.played).toHaveLength(2);
    say();
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance).toHaveBeenCalledExactlyOnceWith(expect.any(String), "Go back.");
    conn.end();
  });

  it("lets the new destination preview immediately while the old command is still in flight", async () => {
    const { conn, say, transcribe, onUtterance } = fixture(true, true);
    const old = deferred<string>();
    transcribe.mockReturnValueOnce(old.promise).mockResolvedValueOnce("Brief me");
    await conn.start();
    say(4);
    conn.cancelPending();
    say(4);
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance).toHaveBeenCalledExactlyOnceWith(expect.any(String), "Brief me");
    old.resolve("Go back");
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance).toHaveBeenCalledOnce();
    conn.end();
  });

  it("prepares the greeting while the microphone starts and plays once when connected", async () => {
    const { conn, fake, speak, request, onTranscript, lines } = fixture(true, true);
    const mic = deferred<void>();
    fake.audio.start = () => mic.promise;
    const connecting = conn.start("Hi Sam! Two builds passed.");
    await vi.advanceTimersByTimeAsync(50);
    expect(speak).toHaveBeenCalledExactlyOnceWith(
      "Hi Sam!",
      expect.any(AbortSignal),
      expect.any(String),
    );
    request.resolve(pcm);
    await vi.advanceTimersByTimeAsync(800);
    expect(fake.played).toHaveLength(0);
    expect(onTranscript).not.toHaveBeenCalled();
    expect(lines).toHaveLength(0);
    mic.resolve();
    await connecting;
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.played).toHaveLength(1);
    expect(onTranscript.mock.calls).toEqual([["Voice", "Hi Sam! Two builds passed."]]);
    expect(speak.mock.calls.map(([text]) => text)).toEqual(["Hi Sam!", "Two builds passed."]);
    conn.end();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("discards an opening request after microphone startup fails", async () => {
    const { conn, fake, request, onTranscript, onState, lines } = fixture(true, true);
    fake.audio.start = async () => {
      throw new Error("denied");
    };
    await conn.start("Hello.");
    request.reject(new Error("late failure"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.played).toHaveLength(0);
    expect(lines).toHaveLength(0);
    expect(onTranscript).not.toHaveBeenCalled();
    expect(onState.mock.calls.at(-1)?.[0].phase).toBe("error");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("doesn't replay an interrupted reply id but accepts an explicit repeat", async () => {
    const { conn, speak, request, fake, onTranscript } = fixture(true, true);
    await conn.start();
    conn.append("Two builds passed.", true, "first");
    conn.interrupt();
    conn.append("Two builds passed.", true, "first");
    request.resolve(pcm);
    await vi.advanceTimersByTimeAsync(0);
    expect(speak).toHaveBeenCalledOnce();
    expect(fake.played).toHaveLength(0);
    conn.append("Two builds passed.", true, "repeat");
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.played).toHaveLength(1);
    expect(onTranscript).toHaveBeenCalledOnce();
    conn.end();
  });

  it("signals readback only when the final PCM phrase finishes", async () => {
    const { conn, speak, fake } = fixture(true, true);
    const play = vi.spyOn(fake.audio, "play");
    const complete = vi.fn();
    speak.mockResolvedValue(pcm);
    await conn.start();
    conn.append("Pause the board. Say Director, confirm.", true, "proposal", complete);
    await vi.advanceTimersByTimeAsync(3000);
    expect(play).toHaveBeenCalledTimes(2);
    expect(play.mock.calls[0]![2]).toBeUndefined();
    expect(complete).not.toHaveBeenCalled();
    play.mock.calls[1]![2]?.();
    expect(complete).toHaveBeenCalledOnce();
    conn.end();
  });

  it("streams a Director answer from a finished web command before the next phrase is ready", async () => {
    const { conn, say, quiet, transcribe, onUtterance, speak, request, fake, onTranscript } =
      fixture(true, true);
    transcribe.mockResolvedValueOnce("Status?");
    speak.mockResolvedValueOnce(pcm);
    const answer = "Two builds passed. One is still waiting for review.";
    onUtterance.mockImplementation(() => conn.append(answer, true));
    await conn.start();
    say(0);
    for (let i = 1; i <= 4; i++) {
      await vi.advanceTimersByTimeAsync(128);
      quiet(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(transcribe).toHaveBeenCalledTimes(i < 2 ? 0 : 1);
      expect(fake.played).toHaveLength(i < 4 ? 0 : 1);
    }
    expect(speak.mock.calls.map(([text]) => text)).toEqual([
      "Two builds passed.",
      "One is still waiting for review.",
    ]);
    request.resolve(pcm);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fake.played).toHaveLength(2);
    expect(onTranscript.mock.calls).toEqual([
      ["User", "Status?"],
      ["Voice", answer],
    ]);
    conn.end();
  });

  it("discards a fast command preview if the speaker continues before the endpoint", async () => {
    const { conn, say, quiet, transcribe, onUtterance } = fixture(true, true);
    transcribe.mockResolvedValueOnce("Status").mockResolvedValueOnce("Status of the release?");
    await conn.start();
    say(3);
    await vi.advanceTimersByTimeAsync(0);
    say(7);
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance).not.toHaveBeenCalled();
    expect(transcribe).toHaveBeenCalledOnce();
    quiet(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance.mock.calls.map(([, text]) => text)).toEqual(["Status of the release?"]);
    expect(transcribe).toHaveBeenCalledTimes(2);
    conn.end();
  });

  it("uses the installed voice at 650 ms with the chosen rate and discards late Kokoro audio", async () => {
    const { conn, lines, fake, request, onTranscript, cancel } = fixture(true, true);
    await conn.start();
    const complete = vi.fn();
    conn.append(reply, true, "proposal", complete);
    await vi.advanceTimersByTimeAsync(649);
    expect(lines).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(lines[0]).toMatchObject({ text: reply, rate: 1.15 });
    request.resolve(pcm);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.played).toHaveLength(0);
    conn.interrupt();
    lines[0]!.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(0);
    expect(complete).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(onTranscript.mock.calls).toEqual([["Voice", reply]]);
    conn.end();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores a spike and speaker leakage, then cancels queued PCM on the second voiced frame", async () => {
    const { conn, fake, speak, quiet, onSpeechStart, transcribe, onUtterance, lines } = fixture(
      true,
      true,
    );
    speak.mockResolvedValue(pcm);
    transcribe.mockResolvedValue("Show me the other one.");
    await conn.start();
    conn.append("Two builds passed. Want the details?", true);
    conn.append("Queued notice.", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(speak).toHaveBeenCalledTimes(2);
    fake.emit(makePcmChunk(0.09));
    quiet(1);
    fake.emit(makePcmChunk(0.02));
    fake.emit(makePcmChunk(0.02));
    fake.emit(makePcmChunk(0.09));
    expect(fake.interrupt).not.toHaveBeenCalled();
    fake.emit(makePcmChunk(0.03));
    expect(fake.interrupt).toHaveBeenCalledOnce();
    expect(onSpeechStart).toHaveBeenCalledOnce();
    quiet(8);
    await vi.advanceTimersByTimeAsync(3000);
    expect(atob(transcribe.mock.calls[0]![0])).toBe(
      atob(makePcmChunk(0.09)) + atob(makePcmChunk(0.03)) + atob(makePcmChunk(0)).repeat(2),
    );
    expect(onUtterance.mock.calls.map(([, text]) => text)).toEqual(["Show me the other one."]);
    expect(fake.played).toHaveLength(1);
    expect(speak).toHaveBeenCalledTimes(2);
    expect(lines).toHaveLength(0);
    conn.end();
  });

  it("accepts quiet speech during synthesis and never plays the interrupted result", async () => {
    const { conn, fake, request, onSpeechStart, lines, onTranscript } = fixture(true, true);
    await conn.start();
    conn.append(reply, true);
    fake.emit(makePcmChunk(0.022));
    fake.emit(makePcmChunk(0.018));
    expect(onSpeechStart).toHaveBeenCalledOnce();
    request.resolve(pcm);
    await vi.advanceTimersByTimeAsync(2000);
    expect(onTranscript).not.toHaveBeenCalled();
    expect(fake.played).toHaveLength(0);
    expect(lines).toHaveLength(0);
    conn.end();
  });

  it("drops matching playback in the echo tail but keeps intentional repetition after it", async () => {
    const { conn, say, quiet, fake, speak, transcribe, onUtterance, onTranscript } = fixture(
      true,
      true,
    );
    speak.mockResolvedValue(pcm);
    transcribe.mockResolvedValue("two builds passed");
    await conn.start();
    conn.append("Two builds passed!", true);
    await vi.advanceTimersByTimeAsync(1200);
    fake.emit(makePcmChunk(0.12));
    await vi.advanceTimersByTimeAsync(128);
    fake.emit(makePcmChunk(0.12));
    quiet(8);
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance).not.toHaveBeenCalled();
    expect(onTranscript).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(300);
    say();
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance.mock.calls.map(([, text]) => text)).toEqual(["two builds passed"]);
    conn.end();
  });

  it("keeps corrections intact when they quote part of the reply", async () => {
    const { conn, say, speak, transcribe, onUtterance } = fixture(true, true);
    speak.mockResolvedValue(pcm);
    transcribe.mockResolvedValue("Two builds passed, but what failed?");
    await conn.start();
    conn.append("Two builds passed!", true);
    await vi.advanceTimersByTimeAsync(0);
    say();
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance).toHaveBeenCalledWith(
      expect.any(String),
      "Two builds passed, but what failed?",
    );
    conn.end();
  });

  it("starts the first sentence alone and switches to a local voice once after a stall", async () => {
    const { conn, request, speak, fake, lines, onTranscript, cancel } = fixture();
    await conn.start();
    conn.append(reply, true);
    expect(speak).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1799);
    expect(lines).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(lines[0]?.text).toBe(reply);
    expect(lines[0]?.voice?.localService).toBe(true);
    request.resolve(pcm);
    await vi.advanceTimersByTimeAsync(20);
    expect(fake.played).toHaveLength(0);
    expect(onTranscript.mock.calls).toEqual([["Voice", reply]]);
    lines[0]!.dispatchEvent(new Event("end"));
    await vi.advanceTimersByTimeAsync(0);
    conn.end();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("falls back for just the remaining words after queued audio ends", async () => {
    const { conn, speak, lines, onTranscript, cancel } = fixture();
    speak.mockResolvedValueOnce(pcm).mockRejectedValueOnce(new Error("offline"));
    await conn.start();
    conn.append(reply, true);
    await vi.advanceTimersByTimeAsync(900);
    expect(lines).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(250);
    expect(lines[0]?.text).toBe(speak.mock.calls[1]![0]);
    expect(onTranscript.mock.calls).toEqual([["Voice", reply]]);
    conn.end();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("stops local speech on interruption and ignores stale callbacks", async () => {
    const { conn, request, lines, cancel, say, fake, onState } = fixture();
    await conn.start();
    conn.append("Please review.", true);
    await vi.advanceTimersByTimeAsync(1800);
    expect(lines).toHaveLength(1);
    say();
    request.resolve(pcm);
    lines[0]!.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(cancel).toHaveBeenCalledOnce();
    expect(fake.played).toHaveLength(0);
    expect(onState.mock.calls.at(-1)?.[0].phase).toBe("connected");
    conn.end();
  });

  it("keeps waiting for the server when only cloud voices are offered", async () => {
    const { conn, request, lines, fake, cancel } = fixture(false);
    await conn.start();
    conn.append("Private.", true);
    await vi.advanceTimersByTimeAsync(2500);
    expect(lines).toHaveLength(0);
    request.resolve(pcm);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.played).toHaveLength(1);
    conn.end();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("never starts speech for an ended call and leaves other readers alone", async () => {
    const { conn, request, lines, cancel, engine } = fixture();
    engine.speaking = true;
    await conn.start();
    conn.append("Private.", true);
    await vi.advanceTimersByTimeAsync(2000);
    conn.end();
    request.reject(new Error("offline"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(cancel).not.toHaveBeenCalled();
    expect(lines).toHaveLength(0);
  });

  it("starts transcription during a pause and commits a clear command only once", async () => {
    const { conn, say, quiet, transcribe, onState, onTranscript, onUtterance } = fixture();
    transcribe.mockResolvedValueOnce("  Status update?  ");
    await conn.start();
    say(2);
    expect(transcribe).not.toHaveBeenCalled();
    quiet(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(transcribe).toHaveBeenCalledOnce();
    expect(onState.mock.calls.at(-1)?.[0]).toMatchObject({
      userSpeaking: true,
      transcribing: false,
    });
    expect(onTranscript).not.toHaveBeenCalled();
    expect(onUtterance).not.toHaveBeenCalled();
    quiet(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance).toHaveBeenCalledWith(expect.any(String), "Status update?");
    quiet(8);
    await vi.advanceTimersByTimeAsync(0);
    expect(onTranscript.mock.calls).toEqual([["User", "Status update?"]]);
    expect(onUtterance).toHaveBeenCalledOnce();
    expect(transcribe).toHaveBeenCalledOnce();
    conn.end();
  });

  it.each(["Status update on", "Continue", "Yes", "Stop"])(
    "keeps the full pause for %s and reuses the result at commit",
    async (text) => {
      const { conn, say, quiet, transcribe, onUtterance } = fixture();
      transcribe.mockResolvedValueOnce(text);
      await conn.start();
      say(3);
      await vi.advanceTimersByTimeAsync(0);
      expect(transcribe).toHaveBeenCalledOnce();
      quiet(4);
      await vi.advanceTimersByTimeAsync(0);
      expect(onUtterance).not.toHaveBeenCalled();
      quiet(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(onUtterance).toHaveBeenCalledWith(expect.any(String), text);
      expect(transcribe).toHaveBeenCalledOnce();
      conn.end();
    },
  );

  it("avoids sending a long recording twice when speech resumes after a pause", async () => {
    const { conn, fake, quiet, say, transcribe, onUtterance } = fixture();
    transcribe.mockResolvedValueOnce("The whole recording.");
    await conn.start();
    const speech = makePcmChunk(0.08);
    for (let i = 0; i < 96; i++) fake.emit(speech);
    quiet(5);
    expect(transcribe.mock.calls.length).toBe(0);
    say();
    await vi.advanceTimersByTimeAsync(0);
    expect(transcribe).toHaveBeenCalledOnce();
    expect(onUtterance).toHaveBeenCalledWith(expect.any(String), "The whole recording.");
    conn.end();
  });

  it("invalidates a ready command on resumed speech and limits repeated pauses to one preview", async () => {
    const { conn, say, transcribe, onUtterance, onTranscript } = fixture();
    transcribe.mockResolvedValueOnce("Status").mockResolvedValueOnce("Status of the build?");
    await conn.start();
    say(3);
    await vi.advanceTimersByTimeAsync(0);
    say(6);
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance).not.toHaveBeenCalled();
    expect(transcribe).toHaveBeenCalledOnce();
    say();
    await vi.advanceTimersByTimeAsync(0);
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(atob(transcribe.mock.calls[1]![0])).toHaveLength(23 * 4096);
    expect(onTranscript.mock.calls).toEqual([["User", "Status of the build?"]]);
    expect(onUtterance).toHaveBeenCalledOnce();
    conn.end();
  });

  it("ignores late partial speech even if it resolves after the full turn", async () => {
    const { conn, say, transcribe, onUtterance } = fixture();
    const partial = deferred<string>();
    transcribe.mockReturnValueOnce(partial.promise).mockResolvedValueOnce("Read the notes.");
    await conn.start();
    say(4);
    say();
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance).toHaveBeenCalledWith(expect.any(String), "Read the notes.");
    expect(transcribe.mock.calls[0]![2].aborted).toBe(true);
    expect(transcribe.mock.calls[1]![2].aborted).toBe(false);
    partial.resolve("Read");
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance).toHaveBeenCalledOnce();
    conn.end();
  });

  it.each(["blank", "failed"])("retries a %s preview only at the full endpoint", async (kind) => {
    const { conn, say, quiet, transcribe, onUtterance, onState } = fixture();
    if (kind === "blank") transcribe.mockResolvedValueOnce("[BLANK_AUDIO]");
    else transcribe.mockRejectedValueOnce(new Error("busy"));
    transcribe.mockResolvedValueOnce("Recovered.");
    await conn.start();
    say(3);
    await vi.advanceTimersByTimeAsync(0);
    expect(transcribe).toHaveBeenCalledOnce();
    expect(onState.mock.calls.at(-1)?.[0].phase).toBe("connected");
    quiet(5);
    await vi.advanceTimersByTimeAsync(0);
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(atob(transcribe.mock.calls[1]![0])).toHaveLength(10 * 4096);
    expect(onUtterance.mock.calls.map((c) => c[1])).toEqual(["Recovered."]);
    conn.end();
  });

  it("drops muted speech and skips new previews while the old request is outstanding", async () => {
    const { conn, say, quiet, transcribe, onUtterance } = fixture();
    const partial = deferred<string>();
    transcribe.mockReturnValueOnce(partial.promise).mockResolvedValueOnce("New turn.");
    await conn.start();
    say(3);
    conn.mute(true);
    conn.mute(false);
    say(3);
    expect(transcribe).toHaveBeenCalledOnce();
    partial.resolve("Status");
    await vi.advanceTimersByTimeAsync(0);
    quiet(4);
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance).not.toHaveBeenCalled();
    quiet(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance.mock.calls.map((c) => c[1])).toEqual(["New turn."]);
    conn.end();
  });

  it("delivers consecutive user turns in speech order even when the second finishes first", async () => {
    const { conn, transcribe, say, onUtterance } = fixture();
    const first = deferred<string>();
    transcribe.mockReturnValueOnce(first.promise).mockResolvedValueOnce("Then show the tests.");
    await conn.start();
    say();
    say();
    await vi.advanceTimersByTimeAsync(0);
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(onUtterance).not.toHaveBeenCalled();
    first.resolve("Read the notes.");
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance.mock.calls.map((c) => c[1])).toEqual([
      "Read the notes.",
      "Then show the tests.",
    ]);
    conn.end();
  });

  it("clears the stall timer immediately when a call ends while generating", async () => {
    const { conn, lines, request } = fixture();
    await conn.start();
    conn.append("Pending.", true);
    conn.end();
    expect(vi.getTimerCount()).toBe(0);
    request.resolve(pcm);
    await vi.advanceTimersByTimeAsync(2000);
    expect(lines).toHaveLength(0);
  });
  it("reports unavailable speech when both local paths fail", async () => {
    const { conn, lines, request, onState } = fixture();
    await conn.start();
    conn.append("Unavailable.", true);
    request.reject(new Error("offline"));
    await vi.advanceTimersByTimeAsync(0);
    lines[0]!.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(0);
    expect(onState.mock.calls.at(-1)?.[0].phase).toBe("error");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not retry a failed preview after hangup", async () => {
    const { conn, say, transcribe, onUtterance, onState } = fixture();
    const pending = deferred<string>();
    transcribe.mockReturnValueOnce(pending.promise);
    await conn.start();
    say();
    conn.end();
    pending.reject(new Error("offline"));
    await vi.advanceTimersByTimeAsync(0);
    expect(transcribe).toHaveBeenCalledOnce();
    expect(onUtterance).not.toHaveBeenCalled();
    expect(onState.mock.calls.at(-1)?.[0].phase).toBe("ended");
  });

  it("keeps the call through a drop shorter than half a minute and still hears the words", async () => {
    const { conn, say, transcribe, onUtterance, onState, fake } = fixture();
    await conn.start();
    transcribe.mockRejectedValue(new Error("offline"));
    say();
    await vi.advanceTimersByTimeAsync(0);
    expect(onState.mock.calls.at(-1)?.[0]).toMatchObject({
      phase: "connected",
      reconnecting: true,
    });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(onState.mock.calls.at(-1)?.[0]).toMatchObject({
      phase: "connected",
      reconnecting: true,
    });
    expect(fake.dispose).not.toHaveBeenCalled();
    transcribe.mockResolvedValue("Read the notes.");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onUtterance.mock.calls.map((c) => c[1])).toEqual(["Read the notes."]);
    expect(onState.mock.calls.at(-1)?.[0].reconnecting).toBeFalsy();
    conn.end();
  });

  it("reports an error once transcription has failed for half a minute", async () => {
    const { conn, say, transcribe, onUtterance, onState } = fixture();
    transcribe.mockRejectedValue(new Error("offline"));
    await conn.start();
    say();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(onState.mock.calls.at(-1)?.[0].phase).toBe("connected");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onUtterance).not.toHaveBeenCalled();
    expect(onState.mock.calls.at(-1)?.[0].phase).toBe("error");
    expect(onState.mock.calls.at(-1)?.[0].reconnecting).toBeFalsy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops everything at once when the call is hung up while reconnecting", async () => {
    const { conn, say, transcribe, onState, fake } = fixture();
    transcribe.mockRejectedValue(new Error("offline"));
    await conn.start();
    say();
    await vi.advanceTimersByTimeAsync(3_000);
    const sent = transcribe.mock.calls.length;
    conn.end();
    expect(onState.mock.calls.at(-1)?.[0].phase).toBe("ended");
    expect(onState.mock.calls.at(-1)?.[0].reconnecting).toBeFalsy();
    expect(fake.dispose).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transcribe).toHaveBeenCalledTimes(sent);
  });

  it("does not ask again once the sign-in is refused", async () => {
    const { conn, say, transcribe, onState } = fixture();
    transcribe.mockRejectedValue(
      new Error("Could not transcribe speech.", {
        cause: Object.assign(new Error("Sign in again."), { _tag: "EnvironmentAuthInvalidError" }),
      }),
    );
    await conn.start();
    say();
    await vi.advanceTimersByTimeAsync(1);
    // One preview while speaking, and one for the whole turn.
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(onState.mock.calls.at(-1)?.[0].phase).toBe("error");
    expect(onState.mock.calls.some(([next]) => next.reconnecting)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops late transcriptions on hangup", async () => {
    const { conn, say, transcribe, onUtterance } = fixture();
    const pending = deferred<string>();
    transcribe.mockReturnValueOnce(pending.promise);
    await conn.start();
    say();
    conn.end();
    pending.resolve("Late.");
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance).not.toHaveBeenCalled();
  });
  it("discards unfinished speech and pre-roll on mute", async () => {
    const { conn, fake, transcribe, say } = fixture();
    await conn.start();
    fake.emit(makePcmChunk(0.12));
    fake.emit(makePcmChunk(0.12));
    conn.mute(true);
    expect(transcribe).not.toHaveBeenCalled();
    conn.mute(false);
    fake.emit(makePcmChunk(0.01));
    conn.mute(true);
    conn.mute(false);
    say();
    expect(atob(transcribe.mock.calls[0]![0])).toBe(
      atob(makePcmChunk(0.12)).repeat(2) + atob(makePcmChunk(0)).repeat(3),
    );
    conn.end();
  });
});

describe("Director on-device speech", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  async function setup(allowed = true, stall?: "start" | "append") {
    vi.useFakeTimers();
    const fake = createFakeAudio(),
      final = deferred<string | null>();
    const delayed = deferred<string>();
    const bridge = {
      startNativeCallSpeech: vi.fn(async () => (stall === "start" ? delayed.promise : "call-1")),
      appendNativeCallSpeech: vi.fn(async (_id: string, _chunk: Uint8Array) =>
        stall === "append" ? delayed.promise : "Status update?",
      ),
      finishNativeCallSpeech: vi.fn(async () => final.promise),
      cancelNativeCallSpeech: vi.fn(async () => {}),
    };
    vi.stubGlobal("window", { desktopBridge: bridge });
    const transcribe = vi.fn(async () => "Full server transcript");
    const onUtterance = vi.fn();
    const conn = createLocalVoiceConnection({
      transcribe,
      onUtterance,
      useDeviceSpeech: () => allowed,
      onState: () => {},
      onTranscript: () => {},
      audio: () => fake.audio,
      speak: async () => ({ audioBase64: "", sampleRate: 24000 }),
    });
    await conn.start();
    const emit = async (count: number, amplitude = 0) => {
      for (let i = 0; i < count; i++) {
        fake.emit(makePcmChunk(amplitude));
        await vi.advanceTimersByTimeAsync(128);
      }
    };
    await emit(2);
    await emit(3, 0.12);
    return { bridge, conn, emit, onUtterance, transcribe, final, delayed, fake };
  }
  it.each(["start", "append"] as const)(
    "previews Whisper during a stalled native %s and releases a late helper",
    async (stall) => {
      const { conn, bridge, transcribe, emit, onUtterance, delayed } = await setup(true, stall);
      transcribe.mockResolvedValue("Status");
      await emit(2);
      expect(transcribe).toHaveBeenCalledOnce();
      expect(onUtterance).not.toHaveBeenCalled();
      delayed.resolve("call-1");
      await emit(2);
      expect(bridge.cancelNativeCallSpeech).toHaveBeenCalledExactlyOnceWith("call-1");
      expect(bridge.appendNativeCallSpeech).toHaveBeenCalledTimes(stall === "start" ? 0 : 1);
      expect(bridge.finishNativeCallSpeech).not.toHaveBeenCalled();
      expect(onUtterance.mock.calls.map(([, text]) => text)).toEqual(["Status"]);
      expect(transcribe).toHaveBeenCalledOnce();
      conn.end();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("previews a clip once if an otherwise responsive helper has no words", async () => {
    const { conn, bridge, transcribe, emit, onUtterance } = await setup();
    bridge.appendNativeCallSpeech.mockResolvedValue("");
    await emit(2);
    expect(transcribe).not.toHaveBeenCalled();
    await emit(1);
    expect(transcribe).toHaveBeenCalledOnce();
    expect(bridge.cancelNativeCallSpeech).toHaveBeenCalledOnce();
    expect(onUtterance).not.toHaveBeenCalled();
    await emit(5);
    expect(bridge.finishNativeCallSpeech).not.toHaveBeenCalled();
    expect(transcribe).toHaveBeenCalledOnce();
    expect(onUtterance.mock.calls.map(([, text]) => text)).toEqual(["Full server transcript"]);
    conn.end();
  });

  it.each(["Show me that one.", "Who owns it?", "What would you do?", "Go back."])(
    "responds to a complete follow-up after a short pause: %s",
    async (phrase) => {
      const { conn, bridge, transcribe, emit, onUtterance, final } = await setup();
      bridge.appendNativeCallSpeech.mockResolvedValue(phrase);
      await emit(4);
      expect(bridge.finishNativeCallSpeech).not.toHaveBeenCalled();
      final.resolve(phrase);
      await emit(1);
      expect(transcribe).not.toHaveBeenCalled();
      expect(onUtterance.mock.calls.map(([, text]) => text)).toEqual([phrase]);
      conn.end();
    },
  );

  it("bounds the native final wait at 180 ms after the command endpoint", async () => {
    const { conn, bridge, transcribe, emit, onUtterance, fake } = await setup();
    await emit(4);
    fake.emit(makePcmChunk(0));
    await vi.advanceTimersByTimeAsync(179);
    expect(bridge.finishNativeCallSpeech).toHaveBeenCalledOnce();
    expect(transcribe).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(transcribe).toHaveBeenCalledOnce();
    expect(onUtterance.mock.calls.map(([, text]) => text)).toEqual(["Full server transcript"]);
    conn.end();
  });

  it("aborts native finalization on mute without retrying Whisper after unmute", async () => {
    const { conn, bridge, transcribe, emit, onUtterance, final } = await setup();
    await emit(5);
    expect(bridge.finishNativeCallSpeech).toHaveBeenCalledOnce();
    conn.mute(true);
    conn.mute(false);
    final.resolve("Yes");
    await vi.advanceTimersByTimeAsync(500);
    expect(bridge.cancelNativeCallSpeech).toHaveBeenCalledOnce();
    expect(transcribe).not.toHaveBeenCalled();
    expect(onUtterance).not.toHaveBeenCalled();
    conn.end();
  });

  it("uses a short native hypothesis for timing only when the final changes", async () => {
    const { conn, emit, final, onUtterance } = await setup();
    await emit(5);
    expect(onUtterance).not.toHaveBeenCalled();
    final.resolve("What needs me?");
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance).toHaveBeenCalledExactlyOnceWith(expect.any(String), "What needs me?");
    conn.end();
  });

  it("cancels a hanging native final on hangup without starting Whisper", async () => {
    const { conn, bridge, transcribe, emit, onUtterance, final } = await setup();
    await emit(5);
    expect(bridge.finishNativeCallSpeech).toHaveBeenCalledOnce();
    conn.end();
    expect(vi.getTimerCount()).toBe(0);
    final.resolve("Late final");
    await vi.advanceTimersByTimeAsync(500);
    expect(bridge.cancelNativeCallSpeech).toHaveBeenCalledOnce();
    expect(transcribe).not.toHaveBeenCalled();
    expect(onUtterance).not.toHaveBeenCalled();
  });

  it("streams the pre-roll and live PCM in order but sends only finalized words", async () => {
    const { bridge, conn, emit, onUtterance, transcribe, final } = await setup();
    expect(bridge.appendNativeCallSpeech.mock.calls.map(([, pcm]) => pcm.length)).toEqual([
      4 * 4096,
      4096,
    ]);
    await emit(4);
    await emit(3, 0.12);
    expect(bridge.finishNativeCallSpeech).not.toHaveBeenCalled();
    expect(onUtterance).not.toHaveBeenCalled();
    await emit(5);
    expect(bridge.finishNativeCallSpeech).not.toHaveBeenCalled();
    await emit(3);
    final.resolve("Status update on the launch?");
    await vi.advanceTimersByTimeAsync(0);
    expect(onUtterance.mock.calls.map(([, words]) => words)).toEqual([
      "Status update on the launch?",
    ]);
    expect(transcribe).not.toHaveBeenCalled();
    conn.end();
  });
  it("ignores a late Apple final and falls back to the same whole clip once", async () => {
    const { bridge, conn, emit, onUtterance, transcribe, final } = await setup();
    await emit(9);
    expect(bridge.cancelNativeCallSpeech).toHaveBeenCalledWith("call-1");
    final.resolve("Stale words");
    await vi.advanceTimersByTimeAsync(0);
    expect(transcribe).toHaveBeenCalledOnce();
    expect(onUtterance.mock.calls.map(([, words]) => words)).toEqual(["Full server transcript"]);
    conn.end();
  });
  it("aborts an unfinished capture on mute without forwarding anything", async () => {
    const { bridge, conn, emit, onUtterance, transcribe } = await setup();
    conn.mute(true);
    await emit(10);
    expect(bridge.cancelNativeCallSpeech).toHaveBeenCalledOnce();
    expect(onUtterance).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
    conn.end();
  });
  it.each(["Yes", "Status"])(
    "keeps the server and full pause for %s during pending confirmation",
    async (words) => {
      const { bridge, conn, emit, transcribe, onUtterance } = await setup(false);
      transcribe.mockResolvedValue(words);
      await emit(7);
      expect(bridge.startNativeCallSpeech).not.toHaveBeenCalled();
      expect(onUtterance).not.toHaveBeenCalled();
      await emit(1);
      expect(transcribe).toHaveBeenCalledOnce();
      expect(onUtterance.mock.calls.map(([, text]) => text)).toEqual([words]);
      conn.end();
    },
  );
});
