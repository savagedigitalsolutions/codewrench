import { assert, describe, it } from "@effect/vitest";

import { createLeadingSilenceTrim } from "./leadingSilence.ts";

const RATE = 24_000;
const pcm = (...parts: [ms: number, level: number][]) =>
  new Uint8Array(
    Int16Array.from(parts.flatMap(([ms, level]) => Array<number>((RATE * ms) / 1000).fill(level)))
      .buffer,
  );
const msOf = (bytes: Uint8Array) => (bytes.length / 2 / RATE) * 1000;

describe("createLeadingSilenceTrim", () => {
  it("drops the silence before a word, across pieces, and keeps a little of it", () => {
    const trim = createLeadingSilenceTrim();
    assert.equal(msOf(trim(pcm([80, 20]), RATE)), 30);
    const first = trim(pcm([40, -30], [60, 900]), RATE);
    assert.deepEqual(first, pcm([30, -30], [60, 900]));
    // A pause later in the sentence belongs to it.
    assert.equal(msOf(trim(pcm([200, 0]), RATE)), 200);
  });

  it("never cuts a quiet first sound, or one that comes at once", () => {
    assert.deepEqual(
      createLeadingSilenceTrim()(pcm([100, 10], [80, 70]), RATE),
      pcm([30, 10], [80, 70]),
    );
    assert.equal(msOf(createLeadingSilenceTrim()(pcm([50, 5_000]), RATE)), 50);
  });

  it("leaves an unusually long silence as it came", () => {
    assert.equal(msOf(createLeadingSilenceTrim()(pcm([500, 0]), RATE)), 500);
  });
});
