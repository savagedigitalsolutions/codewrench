import { describe, expect, it } from "vite-plus/test";

import {
  asksToStop,
  heardText,
  soundsUnfinished,
  speakablePieces,
  splitSentences,
  takeSentences,
} from "./spokenTurn.ts";

describe("takeSentences", () => {
  it("releases a sentence only once what follows shows it has ended", () => {
    expect(takeSentences("It costs $4.")).toEqual({ sentences: [], rest: "It costs $4." });
    expect(takeSentences("It costs $4.20 today. And")).toEqual({
      sentences: ["It costs $4.20 today."],
      rest: "And",
    });
  });

  it("gives the same sentences however the text is cut up on arrival", () => {
    const text =
      'Dr. J. Ellis said "stop!" Then v1.2 shipped to https://example.org/a.b today... Ready?';
    const whole = splitSentences(text);
    expect(whole).toEqual([
      'Dr. J. Ellis said "stop!"',
      "Then v1.2 shipped to https://example.org/a.b today...",
      "Ready?",
    ]);
    const pieces: string[] = [];
    let pending = "";
    for (const character of text) {
      const taken = takeSentences(pending + character);
      pieces.push(...taken.sentences);
      pending = taken.rest;
    }
    expect([...pieces, ...splitSentences(pending)]).toEqual(whole);
  });

  it("never cuts a long sentence", () => {
    const long = `Three tasks need attention, ${"including the release, ".repeat(20)}and that is all.`;
    expect(splitSentences(long)).toEqual([long]);
  });
});

describe("soundsUnfinished", () => {
  it("hears a sentence that stops partway", () => {
    for (const text of ["Can you tell me about the", "I think we should, um", "Move it to.", "So,"])
      expect(soundsUnfinished(text), text).toBe(true);
  });

  it("lets complete speech end", () => {
    for (const text of ["What's blocked?", "Yes, confirm.", "Read me the first one.", "Go on"])
      expect(soundsUnfinished(text), text).toBe(false);
  });
});

describe("heardText", () => {
  const first = { text: "Two items need you.", playedMs: 1200, audioMs: 1200, complete: true };
  it("keeps finished sentences and cuts the current one at a whole word", () => {
    expect(
      heardText([
        first,
        { text: "The export is waiting on music.", playedMs: 1000, audioMs: 2000, complete: true },
        { text: "Nothing else.", playedMs: 0, audioMs: 700, complete: true },
      ]),
    ).toBe("Two items need you. The export is");
  });
  it("does not count a sentence as heard while its audio is still arriving", () => {
    expect(heardText([{ ...first, complete: false, playedMs: 600, audioMs: 600 }])).toBe(
      "Two items",
    );
    expect(heardText([{ ...first, playedMs: 0 }])).toBe("");
  });
});

describe("asksToStop", () => {
  it("is a request to be quiet and nothing else", () => {
    for (const text of [
      "Stop.",
      "Director, stop.",
      "hold on",
      "Wait a minute!",
      "Okay, never mind.",
    ])
      expect(asksToStop(text), text).toBe(true);
    for (const text of [
      "",
      "Stop the export.",
      "Wait for the export.",
      "Don't stop.",
      "Yes, stop it all.",
    ])
      expect(asksToStop(text), text).toBe(false);
  });
});

describe("speakablePieces", () => {
  it("never cuts inside a sentence that fits", () => {
    const text = "The album is ready, and so is the film. The invoice went out.";
    expect(speakablePieces(text, 2400)).toEqual([text]);
    expect(speakablePieces(text, 40)).toEqual([
      "The album is ready, and so is the film.",
      "The invoice went out.",
    ]);
  });

  it("cuts a sentence that is too long at a clause, or between words without one", () => {
    expect(speakablePieces("The album is ready, and so is the film.", 30)).toEqual([
      "The album is ready,",
      "and so is the film.",
    ]);
    expect(speakablePieces("The album is ready now", 12)).toEqual(["The album is", "ready now"]);
    expect(speakablePieces("a".repeat(25), 10).join("")).toBe("a".repeat(25));
  });
});
