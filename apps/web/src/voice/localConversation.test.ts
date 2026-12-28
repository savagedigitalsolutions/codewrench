import { VoiceConversationError, type VoiceTurnEndAnswer } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const device = vi.hoisted(() => ({
  read: null as null | ((text: string, speed: number, signal: AbortSignal) => Promise<void>),
}));
vi.mock("./deviceSpeech", () => ({ localReader: () => device.read }));

import { DEVICE_CANNOT_LISTEN } from "./callSpeech";
import type { ElevenAudio } from "./elevenAudio";
import { bytesToBase64, createLocalVoiceConnection } from "./localConnection";

const FRAME_MS = 64;
const pcm = (amplitude: number, samples: number) => {
  const view = new DataView(new ArrayBuffer(samples * 2));
  for (let i = 0; i < samples; i++)
    view.setInt16(i * 2, (i % 2 ? -1 : 1) * Math.round(amplitude * 32767), true);
  return bytesToBase64(new Uint8Array(view.buffer));
};
const LOUD = pcm(0.2, 1024);
const QUIET = pcm(0, 1024);

beforeEach(() => {
  vi.useFakeTimers();
  device.read = null;
});
afterEach(() => vi.useRealTimers());

async function call(confirming = false, natural = false, locked = false, deviceListens = false) {
  let mic: (chunk: string) => void = () => {};
  const ended: (() => void)[] = [];
  const audio: ElevenAudio = {
    start: async (onChunk, frameSamples) => {
      expect(frameSamples).toBe(1024);
      mic = onChunk;
    },
    play: (_base64, _rate, onComplete) => void ended.push(onComplete!),
    interrupt: vi.fn(),
    mute: vi.fn(),
    resume: async () => {},
    dispose: vi.fn(),
  };
  const turnEnd = vi.fn(async (): Promise<VoiceTurnEndAnswer> => ({
    text: "What needs me?",
    scored: true,
    complete: true,
    silenceMs: 350,
  }));
  const transcribe = vi.fn(async () => "Yes.");
  const onUtterance = vi.fn();
  const onVoiceNote = vi.fn();
  const onSpeechStart = vi.fn();
  const onSoundStarted = vi.fn();
  const onUnclear = vi.fn();
  const onState = vi.fn();
  const conn = createLocalVoiceConnection({
    transcribe,
    speak: vi.fn(async () => ({ audioBase64: LOUD, sampleRate: 16000 })),
    onUtterance,
    onSpeechStart,
    onSoundStarted,
    onUnclear,
    onTranscript: () => {},
    onState,
    deviceListens,
    useDeviceSpeech: () => true,
    audio: () => audio,
    conversation: { turnEnd, confirming: () => confirming, locked: () => locked },
    oneVoice: { natural, onVoiceNote },
  });
  await conn.start();
  const hear = async (chunk: string, count: number) => {
    for (let i = 0; i < count; i++) {
      await vi.advanceTimersByTimeAsync(FRAME_MS);
      mic(chunk);
    }
  };
  return {
    conn,
    hear,
    ended,
    audio,
    turnEnd,
    transcribe,
    onUtterance,
    onVoiceNote,
    onSpeechStart,
    onSoundStarted,
    onUnclear,
    onState,
  };
}

describe("a conversation on the local connection", () => {
  it("takes the turn at the advised pause and reports when speech ended", async () => {
    const t = await call();
    await t.hear(LOUD, 8);
    const lastSound = Date.now();
    await t.hear(QUIET, 5);
    expect(t.turnEnd).toHaveBeenCalledOnce();
    expect(t.onUtterance).not.toHaveBeenCalled();
    await t.hear(QUIET, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.onUtterance.mock.calls[0]![1]).toBe("What needs me?");
    expect(t.onUtterance.mock.calls[0]![2].endedAt).toBe(lastSound);
    expect(t.transcribe).not.toHaveBeenCalled();
  });

  it("keeps listening longer when advised, and asks again after more speech", async () => {
    const t = await call();
    t.turnEnd.mockResolvedValueOnce({
      text: "Move it to",
      scored: true,
      complete: false,
      silenceMs: 1800,
    });
    await t.hear(LOUD, 8);
    await t.hear(QUIET, 20);
    expect(t.onUtterance).not.toHaveBeenCalled();
    await t.hear(LOUD, 4);
    await t.hear(QUIET, 6);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.turnEnd).toHaveBeenCalledTimes(2);
    expect(t.onUtterance.mock.calls.map(([, text]) => text)).toEqual(["What needs me?"]);
  });

  it("falls back to the timer without advice", async () => {
    const t = await call();
    t.turnEnd.mockRejectedValue(new Error("down"));
    await t.hear(LOUD, 8);
    await t.hear(QUIET, 15);
    expect(t.transcribe).not.toHaveBeenCalled();
    await t.hear(QUIET, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.onUtterance).toHaveBeenCalledOnce();
  });

  it("gives an answer to a read-back the full pause and a fresh transcript", async () => {
    const t = await call(true);
    await t.hear(LOUD, 6);
    await t.hear(QUIET, 15);
    expect(t.onUtterance).not.toHaveBeenCalled();
    await t.hear(QUIET, 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.turnEnd).not.toHaveBeenCalled();
    expect(t.transcribe).toHaveBeenCalledOnce();
    expect(t.onUtterance.mock.calls[0]![1]).toBe("Yes.");
  });

  it("stops within 250 ms of the person speaking and says what was heard", async () => {
    const t = await call();
    const onCut = vi.fn();
    const reply = t.conn.openReply(onCut)!;
    reply.sentence(0, "Two items need you today.", false);
    reply.audio(0, pcm(0.1, 44100), 44100); // One second.
    reply.audio(0, pcm(0.1, 44100), 44100);
    reply.spoken(0, true);
    await vi.advanceTimersByTimeAsync(1030);
    const spoke = Date.now();
    while (!onCut.mock.calls.length && Date.now() - spoke < 1000) await t.hear(LOUD, 1);
    expect(Date.now() - spoke).toBeLessThanOrEqual(250);
    expect(t.audio.interrupt).toHaveBeenCalled();
    expect(onCut).toHaveBeenCalledWith("Two items");
  });

  it("says what was heard of an answer that came in two halves, one sentence of it skipped", async () => {
    const t = await call();
    const onCut = vi.fn();
    const reply = t.conn.openReply(onCut)!;
    const second = pcm(0.1, 44100);
    const say = (index: number, text: string) => {
      reply.sentence(index, text, false);
      reply.audio(index, second, 44100);
      reply.audio(index, second, 44100);
      reply.spoken(index, true);
    };
    say(0, "Two items need you.");
    // The connection dropped here. Sentence 1 is the first one again, so it is never handed over.
    say(2, "One of them is a sign in.");
    say(3, "The other can wait.");
    await vi.advanceTimersByTimeAsync(3030);
    for (let i = 0; i < 10 && !onCut.mock.calls.length; i++) await t.hear(LOUD, 1);
    expect(onCut).toHaveBeenCalledExactlyOnceWith("Two items need you. One of them");
  });

  it("knows its own loud, late echo, and still hears a person over it at once", async () => {
    const t = await call();
    const samples = (seed: number, length: number) => {
      let value = 0;
      return Float32Array.from({ length }, () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return (value = value * 0.8 + (seed / 2147483648 - 0.5) * 0.3);
      });
    };
    const chunk = (sound: Float32Array) =>
      bytesToBase64(
        new Uint8Array(Int16Array.from(sound, (v) => Math.max(-1, Math.min(1, v)) * 32767).buffer),
      );
    const reply = samples(1, 16_000 * 4);
    const person = samples(2, 16_000 * 4);
    const onCut = vi.fn();
    const voice = t.conn.openReply(onCut)!;
    voice.sentence(0, "Two items need you today, and one of them is a sign in.", false);
    voice.audio(0, chunk(reply), 16_000);
    const starts = Date.now() + 30;
    const delay = 400;
    const frame = (withPerson: boolean) => {
      const from = Math.round((Date.now() + FRAME_MS - starts - delay) * 16) - 1024;
      return chunk(
        Float32Array.from(
          { length: 1024 },
          (_, i) =>
            0.6 * (reply[from + i] ?? 0) + (withPerson ? (person[Math.max(0, from) + i] ?? 0) : 0),
        ),
      );
    };
    for (let i = 0; i < 40; i++) await t.hear(frame(false), 1);
    expect(onCut).not.toHaveBeenCalled();
    const began = Date.now();
    while (!onCut.mock.calls.length && Date.now() - began < 1000) await t.hear(frame(true), 1);
    expect(onCut).toHaveBeenCalledOnce();
    expect(Date.now() - began).toBeLessThanOrEqual(250);
  });

  it("tells when words over a reply sounded just like it, and never takes a stop for that", async () => {
    const said = async (text: string) => {
      const t = await call();
      const reply = t.conn.openReply(vi.fn())!;
      reply.sentence(0, "The export can stop today.", false);
      for (let i = 0; i < 4; i++) reply.audio(0, pcm(0.02, 44100), 44100);
      await vi.advanceTimersByTimeAsync(1000);
      t.turnEnd.mockResolvedValue({ text, scored: true, complete: true, silenceMs: 350 });
      await t.hear(LOUD, 20);
      await t.hear(QUIET, 8);
      return t;
    };
    const same = await said("The export can stop today.");
    expect(same.onUtterance).not.toHaveBeenCalled();
    expect(same.onUnclear).toHaveBeenCalledOnce();
    expect(same.onUnclear.mock.calls[0]![0]).toBeGreaterThan(1000);
    for (const text of ["Stop.", "Which export?"]) {
      const t = await said(text);
      expect(t.onUtterance.mock.calls[0]![1]).toBe(text);
      expect(t.onUnclear).not.toHaveBeenCalled();
    }
  });

  it("does not drop an answer on its way because of a cough", async () => {
    const t = await call();
    const onCut = vi.fn();
    t.conn.openReply(onCut);
    await t.hear(LOUD, 3);
    await t.hear(QUIET, 20);
    expect(onCut).not.toHaveBeenCalled();
    await t.hear(LOUD, 4);
    expect(onCut).toHaveBeenCalledWith("");
  });

  it("counts a reply as heard only once its audio has really ended", async () => {
    const t = await call();
    const done = vi.fn();
    const reply = t.conn.openReply(vi.fn())!;
    reply.sentence(0, "Pause it?", false);
    reply.audio(0, LOUD, 16000);
    reply.audio(0, LOUD, 16000);
    reply.spoken(0, true);
    reply.finish(done);
    await vi.advanceTimersByTimeAsync(1000);
    t.ended[0]!();
    expect(done).not.toHaveBeenCalled();
    t.ended[1]!();
    expect(done).toHaveBeenCalledExactlyOnceWith(true, "Pause it?");
    await vi.advanceTimersByTimeAsync(5000);
    expect(done).toHaveBeenCalledOnce();
  });

  it("does not count a sentence as heard when the connection ended before it did", async () => {
    const t = await call();
    const done = vi.fn();
    const reply = t.conn.openReply(vi.fn())!;
    reply.sentence(0, "Pause the export now?", false);
    reply.audio(0, pcm(0.1, 16000), 16000);
    reply.finish(done);
    await vi.advanceTimersByTimeAsync(1100);
    t.ended[0]!();
    expect(done).toHaveBeenCalledExactlyOnceWith(false, expect.any(String));
    expect(done.mock.calls[0]![1]).not.toContain("now?");
  });

  it("lets the call go on when the speaker never reports an end, without calling it heard", async () => {
    const t = await call();
    const done = vi.fn();
    const reply = t.conn.openReply(vi.fn())!;
    reply.sentence(0, "It is paused.", false);
    reply.audio(0, pcm(0.1, 16000), 16000);
    reply.spoken(0, true);
    reply.sentence(1, "Start it again?", false);
    reply.audio(1, pcm(0.1, 16000), 16000);
    reply.spoken(1, true);
    reply.finish(done);
    const later = vi.fn();
    t.conn.append("Then a notice.", true, "notice", later);
    await vi.advanceTimersByTimeAsync(1000);
    t.ended[0]!();
    await vi.advanceTimersByTimeAsync(2900);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(done).toHaveBeenCalledExactlyOnceWith(false, "It is paused.");
    expect(t.audio.interrupt).toHaveBeenCalled();
    expect(t.ended).toHaveLength(3); // The notice waiting behind it is played.
    t.ended[1]!();
    expect(done).toHaveBeenCalledOnce();
  });

  it("uses the device's voice for a whole reply or not at all", async () => {
    const t = await call();
    device.read = vi.fn(async () => {});
    const whole = t.conn.openReply(vi.fn())!;
    whole.sentence(0, "First.", false);
    whole.spoken(0, false);
    whole.sentence(1, "Second.", false);
    whole.spoken(1, false);
    whole.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(device.read).toHaveBeenCalledExactlyOnceWith("First. Second.", 1, expect.anything());
    expect(t.onVoiceNote).toHaveBeenLastCalledWith("device");

    const done = vi.fn();
    const broken = t.conn.openReply(vi.fn())!;
    broken.sentence(0, "First.", false);
    broken.audio(0, LOUD, 16000);
    broken.spoken(0, true);
    broken.sentence(1, "Pause it?", false);
    broken.spoken(1, false);
    broken.finish(done);
    await vi.advanceTimersByTimeAsync(100);
    t.ended.at(-1)!();
    expect(device.read).toHaveBeenCalledOnce();
    expect(t.onVoiceNote).toHaveBeenLastCalledWith("text");
    expect(done).toHaveBeenCalledWith(false, "First.");
  });

  it("says once when an answer can be heard, whichever voice speaks it", async () => {
    const t = await call();
    const reply = t.conn.openReply(vi.fn())!;
    reply.sentence(0, "One second.", true);
    reply.audio(0, LOUD, 16000);
    expect(t.onSoundStarted).not.toHaveBeenCalled();
    reply.sentence(1, "Two are waiting.", false);
    reply.audio(1, LOUD, 16000);
    reply.audio(1, LOUD, 16000);
    expect(t.onSoundStarted).toHaveBeenCalledOnce();

    device.read = vi.fn(async () => {});
    const silent = t.conn.openReply(vi.fn())!;
    silent.sentence(0, "The board is quiet.", false);
    silent.spoken(0, false);
    expect(t.onSoundStarted).toHaveBeenCalledOnce();
    silent.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.onSoundStarted).toHaveBeenCalledTimes(2);

    t.conn.append("Good morning. Two things.", true, "greeting");
    await vi.advanceTimersByTimeAsync(500);
    expect(t.onSoundStarted).toHaveBeenCalledTimes(3);
  });

  it("leaves a reply the voice refused on screen", async () => {
    const t = await call(false, true);
    device.read = vi.fn(async () => {});
    const done = vi.fn();
    const reply = t.conn.openReply(vi.fn())!;
    reply.sentence(0, "First.", false);
    reply.spoken(0, false, true);
    reply.sentence(1, "Pause it?", false);
    reply.spoken(1, false);
    reply.finish(done);
    await vi.advanceTimersByTimeAsync(100);
    expect(device.read).not.toHaveBeenCalled();
    expect(t.onVoiceNote).toHaveBeenLastCalledWith("text");
    expect(done).toHaveBeenCalledExactlyOnceWith(false, "");
  });

  it("says the answer is in text when the device's voice fails too", async () => {
    const t = await call(false, true);
    device.read = () => Promise.reject(new Error("no voice"));
    const done = vi.fn();
    const reply = t.conn.openReply(vi.fn())!;
    reply.sentence(0, "Pause it?", false);
    reply.spoken(0, false);
    reply.finish(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.onVoiceNote).toHaveBeenLastCalledWith("text");
    expect(done).toHaveBeenCalledWith(false, "");
  });
});

describe("the natural voice on the local connection", () => {
  type Clip = { audioBase64: string; sampleRate: number };
  const clip: Clip = { audioBase64: LOUD, sampleRate: 16000 };
  const never = new Promise<Clip>(() => {});

  async function speaker(answers: (text: string) => Promise<Clip>) {
    const asked: { text: string; reply: string }[] = [];
    const ended: (() => void)[] = [];
    const onVoiceNote = vi.fn();
    const onState = vi.fn();
    const onTranscript = vi.fn();
    const audio: ElevenAudio = {
      start: async () => {},
      play: (_base64, _rate, onComplete) => void ended.push(onComplete ?? (() => {})),
      interrupt: vi.fn(),
      mute: vi.fn(),
      resume: async () => {},
      dispose: vi.fn(),
    };
    const conn = createLocalVoiceConnection({
      transcribe: async () => "",
      speak: (text, _signal, reply) => {
        asked.push({ text, reply });
        return answers(text);
      },
      onUtterance: () => {},
      onTranscript,
      onState,
      useDeviceSpeech: () => true,
      audio: () => audio,
      oneVoice: { natural: true, onVoiceNote },
    });
    return { conn, asked, ended, onVoiceNote, onState, onTranscript };
  }
  const failsWith = (reason: "provider" | "invalid_input") =>
    Promise.reject(new Error("No speech.", { cause: new VoiceConversationError({ reason }) }));
  const fails = () => failsWith("provider");

  it("asks for every sentence of a reply under one name, and a new one for the next", async () => {
    const t = await speaker(async () => clip);
    await t.conn.start("Hello. The board is quiet.");
    await vi.advanceTimersByTimeAsync(500);
    t.conn.prepareSpeech("Two albums went out. Nothing is stuck.");
    t.conn.append("Two albums went out. Nothing is stuck.", true, "two");
    await vi.advanceTimersByTimeAsync(500);
    expect(t.asked.map(({ text }) => text)).toEqual([
      "Hello.",
      "The board is quiet.",
      "Two albums went out.",
      "Nothing is stuck.",
    ]);
    const [a, b, c, d] = t.asked.map(({ reply }) => reply);
    expect([a, c]).toEqual([b, d]);
    expect(a).not.toBe(c);
  });

  it("waits past the old limits for the first sound", async () => {
    device.read = vi.fn(async () => {});
    let arrive: (clip: Clip) => void = () => {};
    const t = await speaker(() => new Promise((resolve) => (arrive = resolve)));
    await t.conn.start();
    t.conn.append("The board is quiet.", true, "one");
    await vi.advanceTimersByTimeAsync(5500);
    expect(device.read).not.toHaveBeenCalled();
    arrive(clip);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.ended).toHaveLength(1);
    expect(t.onVoiceNote).toHaveBeenLastCalledWith(null);
  });

  it("uses the device for the whole reply when the server says nothing at all", async () => {
    const read = vi.fn(async () => {});
    device.read = read;
    const t = await speaker(() => never);
    await t.conn.start();
    const readBack = vi.fn();
    t.conn.append("I'm pausing the board. Should I?", true, "one", readBack);
    await vi.advanceTimersByTimeAsync(6000);
    expect(read).toHaveBeenCalledWith(
      "I'm pausing the board. Should I?",
      1,
      expect.any(AbortSignal),
    );
    expect(t.onVoiceNote).toHaveBeenLastCalledWith("device");
    expect(readBack).toHaveBeenCalledOnce();
  });

  it("uses the device when the voice is down, and only then", async () => {
    const read = vi.fn(async () => {});
    device.read = read;
    let reason: "provider" | "invalid_input" = "provider";
    const t = await speaker(() => failsWith(reason));
    await t.conn.start();
    t.conn.append("The board is quiet.", true, "one");
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledOnce();
    expect(t.onVoiceNote).toHaveBeenLastCalledWith("device");

    reason = "invalid_input";
    const readBack = vi.fn();
    t.conn.append("I'm pausing the board. Should I?", true, "two", readBack);
    await vi.advanceTimersByTimeAsync(8000);
    expect(read).toHaveBeenCalledOnce();
    expect(readBack).not.toHaveBeenCalled();
    expect(t.onVoiceNote).toHaveBeenLastCalledWith("text");
    expect(t.onTranscript).toHaveBeenLastCalledWith("Voice", "I'm pausing the board. Should I?");
  });

  it.each([
    ["refused", () => fails()],
    ["never came", () => never],
  ])("stops, and opens no confirmation, when a later sentence %s", async (_, later) => {
    const read = vi.fn(async () => {});
    device.read = read;
    const t = await speaker((text) => (text === "Should I?" ? later() : Promise.resolve(clip)));
    await t.conn.start();
    const readBack = vi.fn();
    t.conn.append("I'm pausing the board. Should I?", true, "one", readBack);
    await vi.advanceTimersByTimeAsync(8000);
    for (const end of t.ended) end();
    expect(t.ended).toHaveLength(1);
    expect(read).not.toHaveBeenCalled();
    expect(readBack).not.toHaveBeenCalled();
    expect(t.onVoiceNote).toHaveBeenLastCalledWith("text");
    // One try only, and the call goes on.
    expect(t.asked).toHaveLength(2);
    t.conn.append("Still here.", true, "two");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.ended).toHaveLength(2);
  });

  it("keeps the call going in text when neither voice can speak", async () => {
    const t = await speaker(fails);
    await t.conn.start();
    const readBack = vi.fn();
    t.conn.append("I'm pausing the board. Should I?", true, "one", readBack);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.onVoiceNote).toHaveBeenLastCalledWith("text");
    device.read = () => Promise.reject(new Error("no voice"));
    t.conn.append("Still here.", true, "two", readBack);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.onVoiceNote).toHaveBeenLastCalledWith("text");
    expect(readBack).not.toHaveBeenCalled();
    expect(t.onState).not.toHaveBeenCalledWith(expect.objectContaining({ phase: "error" }));
  });
});

describe("a conversation that listens to one enrolled voice", () => {
  const answer = (
    speaker: VoiceTurnEndAnswer["speaker"],
    more: Partial<VoiceTurnEndAnswer> = {},
  ): VoiceTurnEndAnswer => ({
    text: speaker === "other" || speaker === "none" ? "" : "What needs me?",
    scored: true,
    complete: true,
    silenceMs: 350,
    ...(speaker ? { speaker } : {}),
    ...more,
  });
  /** A locked call in which the Director is in the middle of a long reply. */
  const speaking = async () => {
    const t = await call(false, false, true);
    const onCut = vi.fn();
    const reply = t.conn.openReply(onCut)!;
    reply.sentence(0, "Two items need you today.", false);
    for (let i = 0; i < 8; i++) reply.audio(0, pcm(0.02, 44100), 44100);
    reply.spoken(0, true);
    await vi.advanceTimersByTimeAsync(1030);
    return { ...t, onCut };
  };

  it("keeps talking over someone else, and never takes their words", async () => {
    const t = await speaking();
    t.turnEnd.mockResolvedValue(answer("other"));
    await t.hear(LOUD, 50);
    await t.hear(QUIET, 30);
    expect(t.turnEnd).toHaveBeenCalled();
    expect(t.onCut).not.toHaveBeenCalled();
    expect(t.onSpeechStart).not.toHaveBeenCalled();
    expect(t.onUtterance).not.toHaveBeenCalled();
    expect(t.transcribe).not.toHaveBeenCalled();
  });

  it("stops for the owner as soon as the voice is known", async () => {
    const t = await speaking();
    t.turnEnd.mockResolvedValueOnce(answer("unsure")).mockResolvedValue(answer("owner"));
    const spoke = Date.now();
    while (!t.onCut.mock.calls.length && Date.now() - spoke < 3000) await t.hear(LOUD, 1);
    expect(t.onCut).toHaveBeenCalledOnce();
    expect(Date.now() - spoke).toBeLessThanOrEqual(900);
    expect(t.onSpeechStart).toHaveBeenCalledOnce();
  });

  it("stops at the first answer when anyone says stop", async () => {
    const t = await speaking();
    t.turnEnd.mockResolvedValue(answer("unsure", { text: "Stop." }));
    await t.hear(LOUD, 8);
    expect(t.onCut).toHaveBeenCalledOnce();
  });

  it("goes quiet when somebody else says stop, and takes it for nothing more", async () => {
    for (const thinking of [false, true]) {
      const t = thinking ? await call(false, false, true) : await speaking();
      const onCut = vi.fn();
      if (thinking) t.conn.openReply(onCut);
      t.turnEnd.mockResolvedValue(answer("other", { stop: true }));
      await t.hear(LOUD, 6);
      await t.hear(QUIET, 20);
      expect("onCut" in t ? t.onCut : onCut).toHaveBeenCalledOnce();
      expect(t.onUtterance).not.toHaveBeenCalled();
      expect(t.onUnclear).not.toHaveBeenCalled();
    }
  });

  it("never takes somebody else's words when the two looks at the voice disagree", async () => {
    for (const text of ["Wait.", "Never mind.", "Delete it."]) {
      const t = await call(false, false, true);
      t.turnEnd.mockResolvedValue(answer("other", { text, quietMs: 600 }));
      await t.hear(LOUD, 20);
      expect(t.turnEnd).toHaveBeenCalled();
      expect(t.onUtterance).not.toHaveBeenCalled();
    }
  });

  it("does not ask somebody else to say it again", async () => {
    const t = await speaking();
    t.turnEnd.mockResolvedValue(answer("other", { text: "Two items need you today." }));
    await t.hear(LOUD, 20);
    await t.hear(QUIET, 20);
    expect(t.onUnclear).not.toHaveBeenCalled();
    expect(t.onUtterance).not.toHaveBeenCalled();
  });

  it("gives a voice it can't place the benefit of the doubt after two seconds", async () => {
    const t = await speaking();
    t.turnEnd.mockResolvedValue(answer("unsure"));
    await t.hear(LOUD, 28);
    expect(t.onCut).not.toHaveBeenCalled();
    await t.hear(LOUD, 8);
    expect(t.onCut).toHaveBeenCalledOnce();
  });

  it("needs a clear match to stop, but takes the words of a doubtful one", async () => {
    const t = await speaking();
    t.turnEnd.mockResolvedValue(answer("owner", { clear: false }));
    await t.hear(LOUD, 50);
    expect(t.onCut).not.toHaveBeenCalled();
    await t.hear(QUIET, 18);
    expect(t.onUtterance).toHaveBeenCalledOnce();
    expect(t.onCut).toHaveBeenCalledOnce();
  });

  it("does not let someone it has recognized in through a doubtful moment", async () => {
    const t = await speaking();
    t.turnEnd.mockResolvedValueOnce(answer("other")).mockResolvedValue(answer("unsure"));
    await t.hear(LOUD, 60);
    expect(t.onCut).not.toHaveBeenCalled();
    t.turnEnd.mockResolvedValue(answer("owner", { clear: true }));
    await t.hear(LOUD, 17);
    expect(t.onCut).toHaveBeenCalledOnce();
  });

  it("works as if there were no lock when the voice can't be checked", async () => {
    const t = await speaking();
    t.turnEnd.mockRejectedValue(new Error("down"));
    await t.hear(LOUD, 8);
    expect(t.onCut).toHaveBeenCalledOnce();
  });

  it("can still be stopped when the check never answers", async () => {
    const t = await speaking();
    t.turnEnd.mockReturnValue(new Promise(() => {}));
    await t.hear(LOUD, 36);
    expect(t.onCut).not.toHaveBeenCalled();
    await t.hear(LOUD, 10);
    expect(t.onCut).toHaveBeenCalledOnce();
    expect(t.onSpeechStart).toHaveBeenCalledOnce();
  });

  it("keeps what is said while it learns that a turn has ended", async () => {
    const t = await call(false, false, true);
    let reply!: (answer: VoiceTurnEndAnswer) => void;
    t.turnEnd.mockReturnValueOnce(new Promise((resolve) => (reply = resolve)));
    await t.hear(LOUD, 6);
    expect(t.turnEnd).toHaveBeenCalledOnce();
    await t.hear(LOUD, 10);
    t.turnEnd.mockResolvedValue(answer("owner", { text: "And tomorrow?", quietMs: 0 }));
    reply(answer("owner", { quietMs: 600 }));
    await t.hear(LOUD, 1);
    expect(t.onUtterance).toHaveBeenCalledOnce();
    expect(t.onUtterance.mock.calls[0]![1]).toBe("What needs me?");
    await t.hear(QUIET, 18);
    expect(t.onUtterance).toHaveBeenCalledTimes(2);
    const sent = t.turnEnd.mock.calls.at(-1) as unknown as [string];
    // Ten frames came during the check, and one after it.
    expect(atob(sent[0]).length / 2048).toBeGreaterThanOrEqual(11);
  });

  it("ends the owner's turn while other people talk on", async () => {
    const t = await call(false, false, true);
    t.turnEnd.mockResolvedValue(answer("owner", { quietMs: 0 }));
    await t.hear(LOUD, 20);
    expect(t.onUtterance).not.toHaveBeenCalled();
    t.turnEnd.mockResolvedValue(answer("owner", { quietMs: 600 }));
    await t.hear(LOUD, 20);
    expect(t.onUtterance).toHaveBeenCalledOnce();
    expect(t.onUtterance.mock.calls[0]![1]).toBe("What needs me?");
    const { endedAt, transcriptAt } = t.onUtterance.mock.calls[0]![2];
    expect(transcriptAt - endedAt).toBeGreaterThanOrEqual(600);
  });

  it("transcribes a confirming answer afresh after the full pause", async () => {
    const t = await call(true, false, true);
    t.turnEnd.mockResolvedValue(answer("owner", { quietMs: 600 }));
    await t.hear(LOUD, 30);
    expect(t.onUtterance).not.toHaveBeenCalled();
    t.turnEnd
      .mockResolvedValueOnce(answer("owner", { quietMs: 1100 }))
      .mockResolvedValue(answer("other"));
    await t.hear(LOUD, 20);
    expect(t.transcribe).toHaveBeenCalledOnce();
    expect(t.onUtterance.mock.calls[0]![1]).toBe("Yes.");
  });

  it("starts its reply while someone else is talking", async () => {
    const t = await call(false, false, true);
    t.turnEnd.mockResolvedValue(answer("other"));
    await t.hear(LOUD, 20);
    const onCut = vi.fn();
    const reply = t.conn.openReply(onCut)!;
    reply.sentence(0, "Two items need you today.", false);
    reply.audio(0, LOUD, 16000);
    await t.hear(LOUD, 20);
    expect(t.ended.length).toBeGreaterThan(0);
    expect(onCut).not.toHaveBeenCalled();
  });

  it("takes a turn too short to check once its words are known", async () => {
    const t = await speaking();
    t.turnEnd.mockResolvedValue(answer("unsure", { text: "Yes." }));
    await t.hear(LOUD, 5);
    await t.hear(QUIET, 18);
    expect(t.onUtterance).toHaveBeenCalledOnce();
    expect(t.onCut).toHaveBeenCalledOnce();
  });
});

describe("a conversation this device listens to, on a server that cannot", () => {
  const bridge = (
    words: string | null,
    start: () => Promise<string | null> = async () => "one",
  ) => ({
    startNativeCallSpeech: vi.fn(start),
    appendNativeCallSpeech: vi.fn(async (_id: string, _bytes: Uint8Array) => words ?? ""),
    finishNativeCallSpeech: vi.fn(async () => words),
    cancelNativeCallSpeech: vi.fn(async () => {}),
  });
  const say = async (t: Awaited<ReturnType<typeof call>>) => {
    await t.hear(LOUD, 8);
    await t.hear(QUIET, 20);
    await vi.advanceTimersByTimeAsync(5000);
  };
  const withBridge = (helper: ReturnType<typeof bridge>) =>
    vi.stubGlobal("window", { desktopBridge: helper });
  afterEach(() => vi.unstubAllGlobals());

  it.each([false, true])(
    "hears every turn itself and asks the server for nothing (a question waits: %s)",
    async (confirming) => {
      const helper = bridge("Director, confirm");
      withBridge(helper);
      const t = await call(confirming, false, false, true);
      await say(t);
      await say(t);
      expect(t.onUtterance.mock.calls.map(([, text]) => text)).toEqual([
        "Director, confirm",
        "Director, confirm",
      ]);
      expect(t.transcribe).not.toHaveBeenCalled();
      expect(t.turnEnd).not.toHaveBeenCalled();
      expect(helper.startNativeCallSpeech).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps every word while the helper takes its time to start", async () => {
    const helper = bridge(
      "What needs me?",
      () => new Promise((resolve) => setTimeout(() => resolve("one"), 2000)),
    );
    withBridge(helper);
    const t = await call(false, false, false, true);
    await say(t);
    expect(t.onUtterance.mock.calls[0]![1]).toBe("What needs me?");
    const sent = helper.appendNativeCallSpeech.mock.calls.reduce((n, [, b]) => n + b.length, 0);
    expect(sent).toBeGreaterThanOrEqual(20 * 1024 * 2);
  });

  it("asks once to say it again, then says that it cannot listen", async () => {
    withBridge(bridge(null, async () => null));
    const t = await call(false, false, false, true);
    await say(t);
    expect(t.onUnclear).toHaveBeenCalledOnce();
    expect(t.onUtterance).not.toHaveBeenCalled();
    await say(t);
    expect(t.onState.mock.lastCall![0]).toMatchObject({
      phase: "error",
      message: DEVICE_CANNOT_LISTEN,
    });
    expect(t.transcribe).not.toHaveBeenCalled();
  });

  it("stays unused while the server listens", async () => {
    const helper = bridge("From the device");
    withBridge(helper);
    const t = await call();
    await say(t);
    expect(helper.startNativeCallSpeech).not.toHaveBeenCalled();
    expect(t.onUtterance.mock.calls[0]![1]).toBe("What needs me?");
  });
});
