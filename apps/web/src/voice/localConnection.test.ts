import { describe, expect, it, vi } from "vite-plus/test";
import type { ElevenAudio } from "./elevenAudio";
import {
  bytesToBase64,
  createLocalVoiceConnection,
  isBlankLocalTranscript,
  pcm16Rms,
} from "./localConnection";
import type { VoiceConnectionState } from "./liveConnection";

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

    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledTimes(1));
    expect(utterances).toEqual(["What is blocked right now?"]);
    expect(transcripts).toEqual([{ role: "User", text: "What is blocked right now?" }]);

    conn.append("Two items are waiting on you.", true);
    await vi.waitFor(() => expect(speak).toHaveBeenCalledWith("Two items are waiting on you."));
    expect(fake.played).toHaveLength(1);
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
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledTimes(1));
    expect(utterances).toEqual([]);

    conn.dispose();
  });
});
