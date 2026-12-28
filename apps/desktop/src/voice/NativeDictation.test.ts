import trace from "../../../../native/mac-speech/tests/transcript-trace.json" with { type: "json" };
import { describe, expect, it, vi } from "vite-plus/test";
import {
  createAppleAvailability,
  createNativeDictation,
  NativeDictationError,
  type HelperProcess,
  type NativeDictationEvent,
} from "./NativeDictation.ts";

function fakeHelper() {
  let stdout: (chunk: string) => void = () => undefined;
  let exit: () => void = () => undefined;
  const lines: string[] = [];
  const kill = vi.fn();
  const process: HelperProcess = {
    onStdout: (listener) => (stdout = listener),
    onExit: (listener) => (exit = listener),
    onError: () => undefined,
    writeLine: (line) => lines.push(line),
    kill,
  };
  return {
    process,
    lines,
    kill,
    say: (...events: object[]) => events.forEach((e) => stdout(`${JSON.stringify(e)}\n`)),
    raw: (chunk: string) => stdout(chunk),
    exit: () => exit(),
  };
}

function setup(path: string | null = "/helper") {
  const helpers: ReturnType<typeof fakeHelper>[] = [];
  const events: NativeDictationEvent[] = [];
  const dictation = createNativeDictation({
    spawn: () => {
      const helper = fakeHelper();
      helpers.push(helper);
      return helper.process;
    },
    helperPath: () => path ?? undefined,
    emit: (event) => events.push(event),
    startTimeoutMs: 1000,
    stopTimeoutMs: 1000,
  });
  return { dictation, helpers, events, helper: () => helpers[helpers.length - 1]! };
}

const code = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error: NativeDictationError) => error.code,
  );

describe("NativeDictation", () => {
  it("starts when the helper is ready, streams partials, and stops with the final text", async () => {
    const { dictation, events, helper } = setup();
    const started = dictation.start();
    helper().say({ type: "ready" });
    await started;
    helper().say({ type: "partial", text: "hello" }, { type: "silence" });
    expect(events).toEqual([{ type: "partial", text: "hello" }, { type: "silence" }]);
    const stopped = dictation.stop();
    expect(helper().lines).toEqual(["stop"]);
    helper().say({ type: "final", text: "hello world" });
    await expect(stopped).resolves.toBe("hello world");
    expect(helper().kill).toHaveBeenCalled();
    expect(dictation.isActive()).toBe(false);
    expect(await code(dictation.stop())).toBe("not_running");
  });

  it("keeps what was said before a pause when the recognizer starts its transcript over", async () => {
    const { dictation, events, helper } = setup();
    const started = dictation.start();
    helper().say({ type: "ready" });
    await started;
    helper().say(
      { type: "partial", text: "The voice to text is not working correctly.", start: 0, end: 4 },
      { type: "partial", text: "Any", start: 6, end: 6.3 },
      { type: "partial", text: "Anytime I pause", start: 6, end: 7 },
    );
    expect(events.at(-1)).toEqual({
      type: "partial",
      text: "The voice to text is not working correctly. Anytime I pause",
    });
    const stopped = dictation.stop();
    helper().say({ type: "final", text: "Anytime I pause it overrides.", start: 6, end: 8 });
    await expect(stopped).resolves.toBe(
      "The voice to text is not working correctly. Anytime I pause it overrides.",
    );
  });

  it("allows only one session at a time", async () => {
    const { dictation, helpers, helper } = setup();
    const first = dictation.start();
    expect(await code(dictation.start())).toBe("busy");
    helper().say({ type: "ready" });
    await first;
    expect(await code(dictation.start())).toBe("busy");
    expect(helpers).toHaveLength(1);
    dictation.cancel();
    const second = dictation.start();
    helper().say({ type: "ready" });
    await second;
    expect(helpers).toHaveLength(2);
  });

  it("reports a missing helper without spawning", async () => {
    const { dictation, helpers } = setup(null);
    expect(await code(dictation.start())).toBe("helper_missing");
    expect(helpers).toHaveLength(0);
  });

  it("rejects start with the helper's error code", async () => {
    const { dictation, helper } = setup();
    const started = dictation.start();
    helper().say({ type: "error", code: "on_device_unavailable", message: "no" });
    expect(await code(started)).toBe("on_device_unavailable");
    expect(dictation.isActive()).toBe(false);
  });

  it("rejects start when the helper exits early or never answers", async () => {
    vi.useFakeTimers();
    try {
      const early = setup();
      const a = early.dictation.start();
      early.helper().exit();
      expect(await code(a)).toBe("helper_exited");

      const slow = setup();
      const b = code(slow.dictation.start());
      await vi.advanceTimersByTimeAsync(1001);
      expect(await b).toBe("start_timeout");
      expect(slow.helper().kill).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("tolerates split lines, junk and unknown types", async () => {
    const { dictation, events, helper } = setup();
    const started = dictation.start();
    helper().raw('{"type":"rea');
    helper().raw('dy"}\nwarning: noise\n{"type":"mystery"}\n');
    await started;
    helper().raw('{"type":"partial","text":"a"}\n{"type":"par');
    expect(events).toEqual([{ type: "partial", text: "a" }]);
  });

  it("returns the last words when the helper exits during stop without a final", async () => {
    const { dictation, helper } = setup();
    const started = dictation.start();
    helper().say({ type: "ready" }, { type: "partial", text: "almost" });
    await started;
    const stopped = dictation.stop();
    helper().exit();
    await expect(stopped).resolves.toBe("almost");
  });

  it("gives up waiting for a final after the stop deadline", async () => {
    vi.useFakeTimers();
    try {
      const { dictation, helper } = setup();
      const started = dictation.start();
      helper().say({ type: "ready" }, { type: "partial", text: "words" });
      await started;
      const stopped = dictation.stop();
      await vi.advanceTimersByTimeAsync(1001);
      await expect(stopped).resolves.toBe("words");
      expect(helper().kill).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells the renderer when the helper dies mid-session and still hands over the words", async () => {
    const { dictation, events, helper } = setup();
    const started = dictation.start();
    helper().say({ type: "ready" }, { type: "partial", text: "kept" });
    await started;
    helper().exit();
    expect(events.at(-1)).toMatchObject({ type: "error", code: "helper_exited" });
    await expect(dictation.stop()).resolves.toBe("kept");
  });

  it("cancel discards everything and kills the helper", async () => {
    const { dictation, events, helper } = setup();
    const started = dictation.start();
    helper().say({ type: "ready" }, { type: "partial", text: "gone" });
    await started;
    dictation.cancel();
    expect(helper().kill).toHaveBeenCalled();
    expect(await code(dictation.stop())).toBe("not_running");
    helper().say({ type: "partial", text: "late" });
    expect(events).toEqual([{ type: "partial", text: "gone" }]);
  });
});

describe("createAppleAvailability", () => {
  const probe = '{"supported":true,"onDevice":true,"locale":"en-US","engine":"sfspeech"}';
  it("is false off macOS or without a helper, without probing", async () => {
    const runProbe = vi.fn(async () => probe);
    expect(
      await createAppleAvailability({ platform: "linux", helperPath: () => "/h", runProbe })(),
    ).toBe(false);
    expect(
      await createAppleAvailability({
        platform: "darwin",
        helperPath: () => undefined,
        runProbe,
      })(),
    ).toBe(false);
    expect(runProbe).not.toHaveBeenCalled();
  });

  it("probes once and caches the answer", async () => {
    const runProbe = vi.fn(async () => probe);
    const available = createAppleAvailability({
      platform: "darwin",
      helperPath: () => "/h",
      runProbe,
    });
    expect(await available()).toBe(true);
    expect(await available()).toBe(true);
    expect(runProbe).toHaveBeenCalledTimes(1);
  });

  it("retries after a probe that could not run", async () => {
    const runProbe = vi
      .fn<(path: string) => Promise<string>>()
      .mockRejectedValueOnce(new Error("x"))
      .mockResolvedValue(probe);
    const available = createAppleAvailability({
      platform: "darwin",
      helperPath: () => "/h",
      runProbe,
    });
    expect(await available()).toBe(false);
    expect(await available()).toBe(true);
  });
});

it("keeps short and repeated utterances with explicit segment revisions across pauses", async () => {
  const { dictation, events, helper } = setup();
  const started = dictation.start();
  helper().say({ type: "ready" });
  await started;
  const segment = (
    segmentId: string,
    revision: number,
    text: string,
    final = false,
    sessionId = "session",
  ) => ({ type: "segment", sessionId, segmentId, revision, text, final });
  helper().say(
    segment("0", 1, "Yes."),
    segment("0", 2, "Yes.", true),
    { type: "silence" },
    segment("1", 1, "Yes."),
    segment("1", 2, "Yes.", true),
    { type: "silence" },
    segment("2", 1, "I scream"),
    segment("2", 3, "Ice cream"),
    segment("2", 2, "obsolete"),
    segment("2", 3, "duplicate"),
    segment("0", 20, "cannot rewrite final"),
    segment("3", 1, "other session", false, "old-session"),
  );
  expect(events.at(-1)).toEqual({ type: "partial", text: "Yes. Yes. Ice cream" });
  expect(dictation.isActive()).toBe(true);
  const stopped = dictation.stop();
  helper().say(segment("2", 4, "Ice cream.", true), {
    type: "final",
    text: "Yes. Yes. Ice cream.",
  });
  await expect(stopped).resolves.toBe("Yes. Yes. Ice cream.");
});

it("isolates replaced helpers and ignores trailing output after a stop final", async () => {
  const { dictation, events, helper } = setup();
  const first = dictation.start();
  const old = helper();
  old.say({ type: "ready" });
  await first;
  const stopped = dictation.stop();
  old.raw('{"type":"final","text":"kept"}\n{"type":"partial","text":"late"}\n');
  await expect(stopped).resolves.toBe("kept");
  const second = dictation.start();
  helper().say({ type: "ready" });
  await second;
  old.say({ type: "partial", text: "old recording" });
  helper().say({
    type: "segment",
    sessionId: "new",
    segmentId: "0",
    revision: 1,
    text: "new recording",
    final: false,
  });
  expect(events).toEqual([{ type: "partial", text: "new recording" }]);
  dictation.cancel();
});

it("lets an error listener immediately recover the transcript without hanging stop", async () => {
  const helper = fakeHelper();
  let recovered: Promise<string> | undefined;
  const dictation = createNativeDictation({
    spawn: () => helper.process,
    helperPath: () => "/helper",
    emit: (event) => {
      if (event.type === "error") recovered = dictation.stop();
    },
  });
  const started = dictation.start();
  helper.say({ type: "ready" }, { type: "partial", text: "saved" });
  await started;
  helper.say({ type: "error", code: "recognition_failed", message: "microphone failed" });
  await expect(recovered).resolves.toBe("saved");
  expect(dictation.isActive()).toBe(false);
});

it("forwards measured levels only while the current helper is listening", async () => {
  const { dictation, events, helper } = setup();
  const started = dictation.start();
  helper().say({ type: "level", rms: 0.5 }, { type: "ready" });
  await started;
  helper().say({ type: "level", rms: 0.25 });
  const stopped = dictation.stop();
  helper().say({ type: "level", rms: 0.9 }, { type: "final", text: "" });
  await stopped;
  expect(events).toEqual([{ type: "level", rms: 0.25 }]);
});

it("finishes naturally with the final words, even when no partial was delivered", async () => {
  const { dictation, events, helper } = setup();
  const started = dictation.start();
  helper().say({ type: "ready" }, { type: "final", text: "Only final words" });
  await started;
  expect(events).toEqual([{ type: "final", text: "Only final words" }]);
  helper().exit();
  expect(dictation.isActive()).toBe(false);
  await expect(dictation.stop()).resolves.toBe("Only final words");
  expect(await code(dictation.stop())).toBe("not_running");
});

it("ends an empty listening session with an actionable error and permits retry", async () => {
  vi.useFakeTimers();
  try {
    const { dictation, events, helper } = setup();
    const started = dictation.start();
    helper().say({ type: "ready" });
    await started;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "no_speech" });
    expect(dictation.isActive()).toBe(false);
    const next = dictation.start();
    helper().say({ type: "ready" }, { type: "partial", text: "Retry works" });
    await next;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(dictation.isActive()).toBe(true);
    dictation.cancel();
  } finally {
    vi.useRealTimers();
  }
});

it("an early manual stop cancels the no-speech deadline while awaiting a final", async () => {
  vi.useFakeTimers();
  try {
    const { dictation, helper, events } = setup();
    const start = dictation.start();
    helper().say({ type: "ready" });
    await start;
    await vi.advanceTimersByTimeAsync(14_500);
    const stop = dictation.stop();
    await vi.advanceTimersByTimeAsync(600);
    helper().say({ type: "final", text: "Late recognition" });
    await expect(stop).resolves.toBe("Late recognition");
    expect(events).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the complete recording when Apple resets text and timestamps after a pause", async () => {
  const { dictation, helper, events } = setup();
  const started = dictation.start();
  helper().say(
    { type: "ready" },
    { type: "partial", text: "Keep this sentence." },
    { type: "silence" },
  );
  await started;
  helper().say({ type: "partial", text: "Now" }, { type: "partial", text: "Now continue." });
  expect(events.at(-1)).toEqual({ type: "partial", text: "Keep this sentence. Now continue." });
  const stopped = dictation.stop();
  helper().say({ type: "final", text: "Now continue.", start: 0, end: 2 });
  await expect(stopped).resolves.toBe("Keep this sentence. Now continue.");
});

it("normalizes same-request passages identically live, across rollover, and at stop", async () => {
  const { dictation, helper, events } = setup();
  const started = dictation.start();
  helper().say({ type: "ready" });
  await started;
  const segment = (
    segmentId: string,
    revision: number,
    text: string,
    startMs?: number,
    endMs?: number,
    final = false,
  ) => ({ type: "segment", sessionId: "s", segmentId, revision, text, startMs, endMs, final });
  helper().say(
    segment("0", 1, "First.", 0, 1000),
    segment("0", 2, "Second draft.", 2000, 4000),
    segment("0", 3, "Second.", 2000, 3000),
    segment("0", 4, "First. Second.", 0, 3000, true),
    segment("1", 1, "Keep this."),
    { type: "silence" },
    segment("1", 2, "Continue"),
    segment("1", 3, "Continue now."),
  );
  const expected = "First. Second. Keep this. Continue now.";
  expect(events.at(-1)).toEqual({ type: "partial", text: expected });
  const stopped = dictation.stop();
  helper().say(segment("1", 4, "Continue now.", undefined, undefined, true), {
    type: "final",
    text: expected,
  });
  await expect(stopped).resolves.toBe(expected);
});

it("matches the native cumulative transcript at every step of the shared Apple trace", async () => {
  const { dictation, helper, events } = setup();
  const started = dictation.start();
  helper().say({ type: "ready" });
  await started;
  for (const step of trace) {
    helper().say({ ...step, type: "segment", sessionId: "trace", final: step.final ?? false });
    expect(events.at(-1)).toEqual({ type: "partial", text: step.expected });
    if (step.pause) helper().say({ type: "silence" });
  }
  const stopped = dictation.stop();
  helper().say({ type: "final", text: trace.at(-1)!.expected });
  await expect(stopped).resolves.toBe(trace.at(-1)!.expected);
});

it("keeps untimed speech when Apple resets after a short breath before the silence signal", async () => {
  const { dictation, helper, events } = setup();
  const started = dictation.start();
  helper().say({ type: "ready" });
  await started;
  const segment = (revision: number, text: string) => ({
    type: "segment",
    sessionId: "s",
    segmentId: "0",
    revision,
    text,
    final: false,
  });
  const voiced = { type: "level", rms: 0.09 };
  helper().say(voiced, segment(1, "Keep this sentence."));
  for (let i = 0; i < 7; i++) helper().say({ type: "level", rms: 0.001 });
  helper().say(voiced, segment(2, "Now"));
  expect(events.at(-1)).toEqual({ type: "partial", text: "Keep this sentence. Now" });
  helper().say(
    segment(3, "Now continue."),
    segment(4, "Keep this sentence. Now continue."),
    segment(5, "Now continue please."),
  );
  expect(events.at(-1)).toEqual({
    type: "partial",
    text: "Keep this sentence. Now continue please.",
  });
  expect(events.some((e) => e.type === "silence")).toBe(false);
  const stopped = dictation.stop();
  helper().say({ type: "final", text: "Now continue please." });
  await expect(stopped).resolves.toBe("Keep this sentence. Now continue please.");
});
