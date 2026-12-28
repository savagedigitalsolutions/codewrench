import { describe, expect, it } from "vite-plus/test";
import {
  STREAMING_SAMPLE_RATE,
  createStreamingSpeech,
  isStreamingCancelPhrase,
  isUsablePreview,
  type StreamingPreview,
} from "./streamingSpeech.ts";

function voicedFrame(seconds: number, amplitude = 0.25): Float32Array {
  const len = Math.round(seconds * STREAMING_SAMPLE_RATE);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = Math.sin((2 * Math.PI * 220 * i) / STREAMING_SAMPLE_RATE) * amplitude;
  }
  return out;
}

describe("streamingSpeech", () => {
  it("filters unusable preview hallucinations and detects cancel phrases", () => {
    expect(isUsablePreview("Director move red")).toBe(true);
    expect(isUsablePreview("...")).toBe(false);
    expect(isUsablePreview("thank you thank you thank you thank you")).toBe(false);
    expect(isUsablePreview("a".repeat(81))).toBe(false);

    for (const phrase of [
      "stop",
      "stop it.",
      "Stop listening!",
      "Director, cancel",
      "please stop",
      "Actually, stop it",
    ]) {
      expect(isStreamingCancelPhrase(phrase)).toBe(true);
    }
    expect(isStreamingCancelPhrase("Director type stop sign")).toBe(false);
  });

  it("emits display-only previews and never reuses previews when final decode fails or is empty", async () => {
    const previews: StreamingPreview[] = [];
    let finalCalls = 0;
    const stream = createStreamingSpeech({
      transcribe: async (_audio, kind) => {
        if (kind === "preview") return "Director move red to the top";
        finalCalls++;
        return "";
      },
    });
    stream.selectDestination("doc-1");
    stream.beginTurn({ onPreview: (p) => previews.push(p) });
    stream.push(voicedFrame(0.9));
    await Promise.resolve();
    await Promise.resolve();
    expect(previews).toEqual([{ kind: "partial", text: "Director move red to the top" }]);

    const result = await stream.finish();
    expect(finalCalls).toBe(1);
    expect(result).toEqual({ kind: "empty" });
  });

  it("guarantees cancellation, focus loss, and same-id remount beat delayed final results", async () => {
    let resolveDelayed!: (text: string) => void;
    let finalSignal: AbortSignal | undefined;
    const stream = createStreamingSpeech({
      transcribe: (_audio, kind, signal) => {
        if (kind === "preview") return Promise.resolve("partial");
        finalSignal = signal;
        return new Promise<string>((resolve) => {
          resolveDelayed = resolve;
        });
      },
    });

    // 1. Explicit cancel beats delayed final.
    stream.selectDestination("doc-1");
    stream.beginTurn();
    stream.push(voicedFrame(0.5));
    const pendingCancel = stream.finish();
    stream.cancel();
    expect(finalSignal?.aborted).toBe(true);
    resolveDelayed("Director type exactly stale text");
    expect(await pendingCancel).toEqual({ kind: "stale" });

    // 2. Focus loss (null destination) beats delayed final.
    stream.selectDestination("doc-1");
    stream.beginTurn();
    stream.push(voicedFrame(0.5));
    const pendingBlur = stream.finish();
    stream.selectDestination(null);
    resolveDelayed("Director type exactly after blur");
    expect(await pendingBlur).toEqual({ kind: "stale" });

    // 3. Same-ID remount bumps generation and invalidates delayed final.
    const g1 = stream.selectDestination("doc-1");
    stream.beginTurn();
    stream.push(voicedFrame(0.5));
    const pendingRemount = stream.finish();
    const g2 = stream.selectDestination("doc-1");
    expect(g2).toBeGreaterThan(g1);
    resolveDelayed("Director type exactly after remount");
    expect(await pendingRemount).toEqual({ kind: "stale" });
  });

  it("returns silent when no speech onset occurred and cancel for spoken stop phrases", async () => {
    let calls = 0;
    const stream = createStreamingSpeech({
      transcribe: async () => {
        calls++;
        return "Stop listening.";
      },
    });
    const gen = stream.selectDestination("doc-1");
    stream.beginTurn();
    stream.push(new Float32Array(8000));
    expect(await stream.finish()).toEqual({ kind: "silent" });
    expect(calls).toBe(0);

    stream.beginTurn();
    stream.push(voicedFrame(0.5));
    expect(await stream.finish()).toEqual({ kind: "cancel", text: "Stop listening." });
    expect(stream.state().generation).toBe(gen);
  });

  it("cancels and throws on invalid or oversized PCM input", () => {
    const stream = createStreamingSpeech({ transcribe: async () => "ok" });
    stream.selectDestination("doc-1");
    stream.beginTurn();
    expect(() => stream.push(new Float32Array([Number.NaN]))).toThrow(/out of range/i);
    expect(stream.state().phase).toBe("cancelled");

    stream.beginTurn();
    expect(() => stream.push(new Float32Array(15 * STREAMING_SAMPLE_RATE + 1))).toThrow(
      /15 second/i,
    );
    expect(stream.state().phase).toBe("cancelled");
  });

  it("recovers cleanly if a preview transcribe callback throws synchronously", async () => {
    const previews: StreamingPreview[] = [];
    let previewAttempt = 0;
    const stream = createStreamingSpeech({
      transcribe: (_audio, kind) => {
        if (kind === "preview") {
          previewAttempt++;
          if (previewAttempt === 1) throw new Error("transient preview error");
          return Promise.resolve("Director move blue");
        }
        return Promise.resolve("Director move blue to the top");
      },
    });
    stream.selectDestination("doc-1");
    stream.beginTurn({ onPreview: (p) => previews.push(p) });
    expect(() => stream.push(voicedFrame(0.85))).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    stream.push(voicedFrame(0.7));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(previews).toEqual([{ kind: "partial", text: "Director move blue" }]);
    expect(await stream.finish()).toEqual({
      kind: "final",
      text: "Director move blue to the top",
      target: "doc-1",
      generation: 1,
    });
  });
});
