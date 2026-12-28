import { describe, expect, it } from "vite-plus/test";
import {
  createSegmentAccumulator,
  createTranscriptAccumulator,
  createUtteranceAccumulator,
} from "./transcriptAccumulator.ts";

describe("createTranscriptAccumulator", () => {
  it("replaces revisions, even when they become much shorter or change punctuation", () => {
    const transcript = createTranscriptAccumulator();
    transcript.update('She said "going well. What brings you in today?"', { start: 0.2, end: 5 });
    expect(transcript.update("Going well.", { start: 0.2, end: 1 })).toBe("Going well.");
    expect(
      transcript.update("She said going well. What brings you in today?", { start: 0.2, end: 5 }),
    ).toBe("She said going well. What brings you in today?");
  });

  it("preserves separate passages after pauses using their audio positions", () => {
    const transcript = createTranscriptAccumulator();
    transcript.update("The voice to text is not working correctly.", { start: 0, end: 4 });
    expect(transcript.update("Any", { start: 6, end: 6.3 })).toBe(
      "The voice to text is not working correctly. Any",
    );
    expect(transcript.update("Anytime I pause", { start: 6, end: 7 })).toBe(
      "The voice to text is not working correctly. Anytime I pause",
    );
    expect(transcript.update("Anytime I pause", { start: 10, end: 11 })).toBe(
      "The voice to text is not working correctly. Anytime I pause Anytime I pause",
    );
  });

  it("does not duplicate earlier passages when a cumulative final arrives", () => {
    const transcript = createTranscriptAccumulator();
    transcript.update("First sentence.", { start: 0, end: 2 });
    transcript.update("Next sentence.", { start: 4, end: 6 });
    expect(transcript.update("First sentence. Next sentence.", { start: 0, end: 6 })).toBe(
      "First sentence. Next sentence.",
    );
  });

  it("does not invent an utterance boundary from text length when timing is missing", () => {
    const transcript = createTranscriptAccumulator();
    transcript.update("I asked how her day was going and she said going well.");
    transcript.update("And");
    expect(
      transcript.update(
        "I asked how her day was going and she said going well. And it sounds weird.",
      ),
    ).toBe("I asked how her day was going and she said going well. And it sounds weird.");
  });

  it("keeps speech through empty reports and resets between recordings", () => {
    const transcript = createTranscriptAccumulator();
    transcript.update("Run the tests", { start: 0, end: 2 });
    expect(transcript.update("")).toBe("Run the tests");
    transcript.reset();
    expect(transcript.text()).toBe("");
    expect(transcript.update("Hello")).toBe("Hello");
  });
});

it("keeps speech sealed at a pause when the next passage has no usable timing", () => {
  const transcript = createTranscriptAccumulator();
  transcript.update("Keep the words before this break.");
  transcript.pause();
  expect(transcript.update("Then")).toBe("Keep the words before this break. Then");
  expect(transcript.update("Then continue speaking.")).toBe(
    "Keep the words before this break. Then continue speaking.",
  );
  transcript.pause();
  expect(transcript.update("Finally finish.", { start: 0, end: 1 })).toBe(
    "Keep the words before this break. Then continue speaking. Finally finish.",
  );
});

it("does not duplicate a cumulative report or erase sealed words when timing resets", () => {
  const transcript = createTranscriptAccumulator();
  transcript.update('She said "going well."', { start: 0, end: 2 });
  transcript.pause();
  expect(transcript.update("She said going well. And continued.", { start: 0, end: 3 })).toBe(
    'She said "going well." And continued.',
  );
  expect(transcript.update("She said")).toBe('She said "going well." And continued.');
});

it("preserves intentional repeated speech when distinct audio ranges prove a new passage", () => {
  const transcript = createTranscriptAccumulator();
  transcript.update("Repeat this.", { start: 0, end: 1 });
  transcript.pause();
  expect(transcript.update("Repeat this.", { start: 3, end: 4 })).toBe("Repeat this. Repeat this.");
});

describe("request utterances", () => {
  const event = (revision: number, text: string, startMs?: number, endMs?: number) => ({
    sessionId: "session",
    segmentId: "0",
    revision,
    text,
    final: false,
    ...(startMs === undefined ? {} : { startMs }),
    ...(endMs === undefined ? {} : { endMs }),
  });

  it("keeps disjoint passages, corrects overlapping speech, and accepts shorter corrections", () => {
    const transcript = createSegmentAccumulator();
    transcript.update(event(1, "Keep the first sentence.", 0, 2000));
    transcript.update(event(2, "An excessively long hypothesis", 3000, 6000));
    expect(transcript.update(event(3, "No.", 3100, 4000))).toBe("Keep the first sentence. No.");
    expect(transcript.update(event(4, "No.", 5000, 6000))).toBe("Keep the first sentence. No. No.");
    expect(
      transcript.update({ ...event(5, "Keep the first sentence. No. No.", 0, 6000), final: true }),
    ).toBe("Keep the first sentence. No. No.");
  });

  it("keeps later passages when a newer revision reports a delayed prefix", () => {
    const transcript = createSegmentAccumulator();
    transcript.update(event(1, "A", 0, 1000));
    transcript.update(event(2, "B", 5000, 6000));
    expect(transcript.update(event(3, "A", 0, 1000))).toBe("A B");
    expect(transcript.update(event(4, "A corrected", 0, 1000))).toBe("A corrected B");
    expect(transcript.update(event(5, "A corrected B", 0, 6000))).toBe("A corrected B");
  });

  it("preserves text for ambiguous overlaps that start inside a passage", () => {
    const transcript = createSegmentAccumulator();
    transcript.update(event(1, "Keep these earlier words.", 0, 3000));
    transcript.pause();
    expect(transcript.update(event(2, "words and more", 2000, 4000))).toBe(
      "Keep these earlier words.",
    );
    expect(transcript.update(event(3, "Keep these earlier words and more.", 0, 4000))).toBe(
      "Keep these earlier words and more.",
    );
  });

  it("rejects partial coverage of either edge of sealed speech but accepts full coverage", () => {
    const transcript = createSegmentAccumulator();
    transcript.update(event(1, "Keep the entire passage.", 1000, 4000));
    transcript.pause();
    expect(transcript.update(event(2, "Truncated", 1000, 2000))).toBe("Keep the entire passage.");
    expect(transcript.update(event(3, "Partial tail", 2000, 5000))).toBe(
      "Keep the entire passage.",
    );
    expect(transcript.update(event(4, "Partial opening", 0, 2000))).toBe(
      "Keep the entire passage.",
    );
    expect(transcript.update(event(5, "Corrected entire passage.", 1000, 4000))).toBe(
      "Corrected entire passage.",
    );
    expect(transcript.update(event(6, "Continue without timing."))).toBe(
      "Corrected entire passage. Continue without timing.",
    );
  });

  it("allows timing drift at both edges of the active phrase", () => {
    const transcript = createSegmentAccumulator();
    transcript.update(event(1, "Earlier.", 0, 1000));
    transcript.update(event(2, "A long current hypothesis", 3000, 6000));
    expect(transcript.update(event(3, "Short.", 3100, 4000))).toBe("Earlier. Short.");
    expect(transcript.update(event(4, "Short and continued.", 3200, 7000))).toBe(
      "Earlier. Short and continued.",
    );
  });

  it("seals disjoint speech against missing timestamps and deduplicates cumulative reports", () => {
    const transcript = createSegmentAccumulator();
    transcript.update(event(1, "First sentence.", 0, 2000));
    transcript.update(event(2, "Second sentence.", 3000, 5000));
    expect(transcript.update(event(3, "Second corrected."))).toBe(
      "First sentence. Second corrected.",
    );
    expect(transcript.update(event(4, "First sentence. Second corrected."))).toBe(
      "First sentence. Second corrected.",
    );
    expect(transcript.update(event(5, "First"))).toBe("First sentence. Second corrected.");
  });

  it("seals on pause, preserves repeated timed speech and does not duplicate an unchanged final", () => {
    const transcript = createSegmentAccumulator();
    transcript.update(event(1, "Yes.", 0, 1000));
    transcript.pause();
    transcript.update(event(2, "Yes.", 2000, 3000));
    transcript.pause();
    expect(transcript.update({ ...event(3, "Yes.", 2000, 3000), final: true })).toBe("Yes. Yes.");
  });

  it("keeps untimed sealed passages through later provisional and cumulative timestamps", () => {
    const transcript = createSegmentAccumulator();
    transcript.update(event(1, "Keep this."));
    transcript.pause();
    expect(transcript.update(event(2, "Continue"))).toBe("Keep this. Continue");
    expect(transcript.update(event(3, "Keep this. Continue now.", 0, 3000))).toBe(
      "Keep this. Continue now.",
    );
    expect(transcript.update(event(4, "", 0, 3000))).toBe("Keep this. Continue now.");
  });

  it("ignores stale revisions, retired requests and other sessions and resets cleanly", () => {
    const transcript = createSegmentAccumulator();
    transcript.update(event(2, "Current"));
    expect(transcript.update(event(1, "Stale"))).toBe("Current");
    expect(transcript.update(event(2, "Duplicate"))).toBe("Current");
    transcript.update({ ...event(1, "Next"), segmentId: "1" });
    expect(transcript.update(event(99, "Retired"))).toBe("Current Next");
    expect(transcript.update({ ...event(100, "Other"), sessionId: "old" })).toBe("Current Next");
    transcript.reset();
    expect(transcript.update({ ...event(1, "Fresh"), sessionId: "fresh" })).toBe("Fresh");
  });
});

it("reconciles rolling previews without removing intentional repetitions", () => {
  for (const transcript of [createTranscriptAccumulator(), createUtteranceAccumulator()]) {
    transcript.update("Hello. I was wondering");
    transcript.pause();
    expect(transcript.update("i was wondering if it works")).toBe(
      "Hello. I was wondering if it works",
    );
    expect(transcript.update("I was wondering if it works, works well.")).toBe(
      "Hello. I was wondering if it works, works well.",
    );
    transcript.pause();
    expect(transcript.update("Well, let's try again.")).toBe(
      "Hello. I was wondering if it works, works well. Well, let's try again.",
    );
  }
});
