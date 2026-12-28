import { expect, it } from "vite-plus/test";
import { collectEditorSamples, editorTurnGate } from "../hostControl/editorSamples.ts";
import { editorWave } from "./editorWave.ts";

it("retains the start of speech and waits for a full pause before trimming", () => {
  const collect = collectEditorSamples();
  const speech = new Float32Array(128).fill(0.25);
  const silence = new Float32Array(128);
  for (let n = 0; n < 400; n++) expect(collect(silence)).toBeNull();
  expect(collect(speech)).toBeNull();
  for (let n = 0; n < 50; n++) expect(collect(silence)).toBeNull();
  expect(collect(speech)).toBeNull();
  for (let n = 0; n < 56; n++) expect(collect(silence)).toBeNull();
  const turn = collect(silence)!;
  expect(turn.length).toBe(3200 + 52 * 128 + 2400);
  expect(turn[3200]).toBe(0.25);
  expect(turn[turn.length - 2401]).toBe(0.25);
});

it.each([0, 0.2])(
  "discards silence and unfinished commands at the ten second limit (%s)",
  (level) => {
    const collect = collectEditorSamples();
    const block = new Float32Array(128).fill(level);
    for (let n = 0; n < 1249; n++) expect(collect(block)).toBeNull();
    if (level) expect(() => collect(block)).toThrow("Unfinished speech");
    else expect(collect(block)).toHaveLength(0);
  },
);

it("encodes bounded mono PCM for Whisper without trusting supplied file headers", () => {
  const wav = editorWave(new Float32Array([-2, -0.5, 0, 0.5, 2]));
  const view = new DataView(wav.buffer);
  expect(new TextDecoder().decode(wav.slice(8, 16))).toBe("WAVEfmt ");
  expect(view.getUint32(4, true)).toBe(wav.length - 8);
  expect(view.getUint16(20, true)).toBe(1);
  expect(view.getUint16(22, true)).toBe(1);
  expect(view.getUint32(24, true)).toBe(16000);
  expect(view.getUint16(34, true)).toBe(16);
  expect(view.getUint32(40, true)).toBe(10);
  expect([0, 1, 2, 3, 4].map((i) => view.getInt16(44 + i * 2, true))).toEqual([
    -32768, -16384, 0, 16384, 32767,
  ]);
  for (const samples of [new Float32Array(), new Float32Array(160001), new Float32Array([NaN])])
    expect(() => editorWave(samples)).toThrow();
});

it("cancels on sustained input during processing without buffering a command", () => {
  const gate = editorTurnGate(collectEditorSamples);
  const loud = new Float32Array(128).fill(0.25);
  const quiet = new Float32Array(128);
  gate.push(loud);
  for (let i = 0; i < 56; i++) gate.push(quiet);
  expect(gate.push(quiet)).toBeInstanceOf(Float32Array);
  for (let i = 0; i < 5; i++) expect(gate.push(loud)).toBeNull();
  expect(gate.push(loud)).toBe("stop");
  expect(gate.ready()).toBe(false);
  expect(gate.push(quiet)).toBe("stop");
});

it("ignores isolated clicks and collects only the next fresh turn", () => {
  const gate = editorTurnGate(collectEditorSamples);
  const quiet = new Float32Array(128);
  const loud = new Float32Array(128).fill(0.5);
  for (let i = 0; i < 1250; i++) gate.push(quiet);
  expect(gate.push(loud)).toBeNull();
  expect(gate.push(quiet)).toBeNull();
  expect(gate.ready()).toBe(true);
  gate.push(new Float32Array(128).fill(0.25));
  for (let i = 0; i < 56; i++) gate.push(quiet);
  const result = gate.push(quiet);
  expect(result).toBeInstanceOf(Float32Array);
  expect(result?.[0]).toBe(0.25);
});

it("refuses to rearm in the middle of an overlapping utterance", () => {
  const gate = editorTurnGate(collectEditorSamples);
  const quiet = new Float32Array(128);
  for (let i = 0; i < 1250; i++) gate.push(quiet);
  gate.push(new Float32Array(128).fill(0.5));
  expect(gate.ready()).toBe(false);
});

it("keeps a short opening and trailing clause together without delaying short stops", () => {
  const collect = collectEditorSamples();
  const loud = new Float32Array(128).fill(0.25);
  const quiet = new Float32Array(128);
  for (let i = 0; i < 64; i++) collect(loud);
  for (let i = 0; i < 112; i++) expect(collect(quiet)).toBeNull();
  for (let i = 0; i < 100; i++) collect(loud);
  // An 848 ms mid-sentence pause (106 blocks) before a trailing cancellation stays in one turn.
  for (let i = 0; i < 106; i++) expect(collect(quiet)).toBeNull();
  for (let i = 0; i < 20; i++) expect(collect(loud)).toBeNull();
  for (let i = 0; i < 112; i++) expect(collect(quiet)).toBeNull();
  expect(collect(quiet)).toHaveLength((64 + 112 + 100 + 106 + 20) * 128 + 2400);
});

it("refuses to rearm across a brief quiet gap during an overlapping utterance until silence finishes", () => {
  const gate = editorTurnGate(collectEditorSamples);
  const quiet = new Float32Array(128);
  const loud = new Float32Array(128).fill(0.25);
  for (let i = 0; i < 1250; i++) gate.push(quiet);
  // Multi-block speech (3 blocks = 24 ms) followed by a brief 10-block quiet gap (80 ms).
  for (let i = 0; i < 3; i++) expect(gate.push(loud)).toBeNull();
  for (let i = 0; i < 10; i++) expect(gate.push(quiet)).toBeNull();
  expect(gate.ready()).toBe(false);
  // A single loud block during overlap resets the silence counter.
  for (let i = 0; i < 40; i++) expect(gate.push(quiet)).toBeNull();
  expect(gate.push(loud)).toBeNull();
  for (let i = 0; i < 10; i++) expect(gate.push(quiet)).toBeNull();
  expect(gate.ready()).toBe(false);
  // After uninterrupted silence (>= 450 ms / 57 blocks), ready() cleanly rearms.
  for (let i = 0; i < 47; i++) expect(gate.push(quiet)).toBeNull();
  expect(gate.ready()).toBe(true);
});
