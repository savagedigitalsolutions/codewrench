import { assert, describe, it } from "vite-plus/test";
import { asksAboutOwnVoice, clipMs, saysTheSame, trimQuiet } from "./voiceClips.ts";

/** A steady tone, or near silence, at 16 kHz. */
const sound = (ms: number, level: number) => {
  const pcm = Buffer.alloc(ms * 32);
  for (let at = 0; at < pcm.byteLength; at += 2)
    pcm.writeInt16LE(Math.round(level * Math.sin(at / 9)), at);
  return pcm;
};

describe("voiceClips", () => {
  it("keeps the words and drops the quiet around them", () => {
    const clip = trimQuiet(Buffer.concat([sound(3000, 20), sound(2000, 6000), sound(4000, 20)]));
    assert.isAtLeast(clipMs(clip), 2000);
    assert.isAtMost(clipMs(clip), 2600);
  });

  it("keeps nothing of silence or a single short word", () => {
    assert.strictEqual(trimQuiet(sound(5000, 20)).byteLength, 0);
    assert.strictEqual(
      trimQuiet(Buffer.concat([sound(1000, 20), sound(400, 6000), sound(1000, 20)])).byteLength,
      0,
    );
    assert.strictEqual(trimQuiet(Buffer.alloc(0)).byteLength, 0);
  });

  it("knows which turn a recording belongs to", () => {
    assert.isTrue(
      saysTheSame("what is on my calendar", "What's going on? What is on my calendar?"),
    );
    assert.isTrue(saysTheSame("Show me the blocked jobs", "show me the blocked job"));
    assert.isFalse(saysTheSame("and now the weather for today", "What is on my calendar?"));
    assert.isFalse(saysTheSame("", "What is on my calendar?"));
  });

  it.each([
    ["Forget my voice.", "forget"],
    ["Okay Director, please delete my voiceprint", "forget"],
    ["Learn my voice again, please.", "learn"],
    ["Relearn my voice", "learn"],
    ["Don't forget my voice mail", null],
    ["Tell the sales team to learn my voice and tone", null],
    ["Never forget my voice", null],
  ] as const)("reads %j as %j", (text, wanted) => {
    assert.strictEqual(asksAboutOwnVoice(text), wanted);
  });
});
