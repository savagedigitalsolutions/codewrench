import { describe, expect, it } from "vite-plus/test";
import { editorStreamGate } from "./editorSamples.ts";

function block(amplitude: number, length = 128): Float32Array {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * 220 * i) / 16_000);
  }
  return out;
}

function concat(chunks: readonly Float32Array[]): Float32Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

describe("editorStreamGate", () => {
  it("streams incremental 200ms frames with 200ms lead-in and 150ms tail matching the utterance", () => {
    const gate = editorStreamGate();
    const emitted: Float32Array[] = [];
    let ended = false;

    // 500 ms quiet lead-in (62 blocks of 128 = 7936 samples)
    for (let i = 0; i < 62; i++) {
      expect(gate.push(block(0))).toBeNull();
    }

    // 600 ms speech (75 blocks of 128 = 9600 samples)
    for (let i = 0; i < 75; i++) {
      const result = gate.push(block(0.25));
      if (result && typeof result === "object" && result.kind === "frame") {
        emitted.push(result.frame);
      } else {
        expect(result).toBeNull();
      }
    }
    // Should already have emitted at least two streaming frames before endpointing
    expect(emitted.length).toBeGreaterThanOrEqual(2);

    // 1.1 s silence to trigger adaptive endpoint (span ~9600 -> 1000ms = 16000 samples)
    for (let i = 0; i < 140; i++) {
      const result = gate.push(block(0));
      if (result && typeof result === "object") {
        if (result.kind === "frame") {
          emitted.push(result.frame);
        } else if (result.kind === "end") {
          if (result.frame) emitted.push(result.frame);
          ended = true;
          break;
        }
      }
    }

    expect(ended).toBe(true);
    const merged = concat(emitted);
    // 200ms lead-in (3200) + 600ms speech (9600) + 150ms tail (2400) = 15200 samples
    expect(merged.length).toBe(15_200);
    // Lead-in starts quiet, speech mid-section is voiced, tail returns quiet
    expect(Math.abs(merged[0]!)).toBe(0);
    expect(Math.abs(merged[3200 + 32]!)).toBeGreaterThan(0.05);
    expect(Math.abs(merged[merged.length - 1]!)).toBe(0);
    expect(gate.ready()).toBe(true);
  });

  it("ends cleanly after 15 seconds of silence without stopping and can re-arm", () => {
    const gate = editorStreamGate();
    let endEvent: ReturnType<typeof gate.push> = null;
    for (let i = 0; i < 240_000 / 128; i++) {
      const result = gate.push(block(0));
      if (result !== null) {
        endEvent = result;
        break;
      }
    }
    expect(endEvent).toEqual({ kind: "end" });
    expect(gate.ready()).toBe(true);
  });

  it("fails closed with stop if speech is still unfinished at the 15-second cap", () => {
    const gate = editorStreamGate();
    let stopped = false;
    for (let i = 0; i < 240_000 / 128; i++) {
      const result = gate.push(block(0.25));
      if (result === "stop") {
        stopped = true;
        break;
      }
    }
    expect(stopped).toBe(true);
    expect(gate.ready()).toBe(false);
  });

  it("blocks rearming on brief overlap and stops on sustained speech during idle execution", () => {
    const gate = editorStreamGate();
    // Finish a short silent turn to enter idle phase
    for (let i = 0; i < 240_000 / 128; i++) {
      const result = gate.push(block(0));
      if (result !== null) break;
    }

    // 16 ms loud speech (2 blocks of 128 = 256 samples) blocks rearming until 450 ms quiet
    expect(gate.push(block(0.3))).toBeNull();
    expect(gate.push(block(0.3))).toBeNull();
    expect(gate.ready()).toBe(false);

    // 450 ms quiet clears overlap (57 blocks * 128 = 7296 >= 7200)
    for (let i = 0; i < 57; i++) {
      expect(gate.push(block(0))).toBeNull();
    }
    expect(gate.ready()).toBe(true);

    // Finish another silent turn then send 48 ms (6 blocks = 768 samples) sustained speech -> stop
    for (let i = 0; i < 240_000 / 128; i++) {
      if (gate.push(block(0)) !== null) break;
    }
    let outcome: ReturnType<typeof gate.push> = null;
    for (let i = 0; i < 6; i++) {
      outcome = gate.push(block(0.3));
    }
    expect(outcome).toBe("stop");
    expect(gate.ready()).toBe(false);
  });

  it("serializes cleanly with zero outer bindings for AudioWorklet execution", () => {
    const factory = new Function(
      `return (${editorStreamGate.toString()})()`,
    ) as typeof editorStreamGate;
    const gate = factory();
    expect(gate.push(block(0))).toBeNull();
  });
});
