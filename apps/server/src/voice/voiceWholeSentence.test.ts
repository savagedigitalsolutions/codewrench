import { assert, describe, it } from "@effect/vitest";

import { laterStep, leftover, notDoneYet, stepNotDone } from "./voiceWholeSentence.ts";

describe("what a shortcut leaves over", () => {
  it.each([
    ["Can you open the gallery, please?", /^(?:open|gallery)$/, []],
    ["Open the gallery for the wedding", /^(?:open|gallery)$/, ["wedding"]],
    ["Okay, so what's the status?", /^(?:what's|status)$/, []],
  ] as const)("%s", (text, known, rest) => {
    assert.deepEqual(leftover(text, known), rest);
  });
});

describe("the second of two orders", () => {
  it.each([
    ["Pause the board and then tell Sam", "Pause the board", "tell Sam"],
    [
      "Open the gallery page, then draft a note to Kim.",
      "Open the gallery page",
      "draft a note to Kim",
    ],
    ["Check the logs and fix what's broken", "Check the logs", "fix what's broken"],
    ["Okay then, open the gallery page and tell Sam", "open the gallery page", "tell Sam"],
  ])("is found in: %s", (text, first, rest) => {
    assert.deepEqual(laterStep(text), { first, rest });
  });

  it.each([
    "Go and check the logs",
    "Can you go ahead and pause the board?",
    "Open the bride and groom gallery",
    "What do we have today and tomorrow?",
    "Okay then, open the gallery page",
    "Alright then, pause the board",
    "And then open the gallery page",
    "Right, then open the gallery page",
    "Yeah sure, then show me the album",
    "Oh well, then cancel the album",
    "Thanks, now then, check the logs",
  ])("is not made up from: %s", (text) => {
    assert.isNull(laterStep(text));
  });

  it("is named unless what was done or said covers it", () => {
    const text = "Pause the board and then tell Sam about the album";
    assert.equal(stepNotDone(text, "Paused the board."), "tell Sam about the album");
    assert.isNull(stepNotDone(text, "Paused the board. I'll tell Sam about the album next."));
    assert.isNull(stepNotDone("Pause the board", "Paused."));
  });

  it.each([
    "Cancel the gallery page and move on",
    "Cancel the gallery page and then move on to the next one",
    "Approve the album and go on",
    "Pause the board and call it a day",
    "Cancel the album and forget about it",
  ])("is not left undone in: %s", (text) => {
    assert.isNull(stepNotDone(text, "Done."));
  });

  it("is still named when moving on means something else to do", () => {
    assert.equal(
      stepNotDone("Cancel the album and move on to the invoice for Kim", "Cancelled."),
      "move on to the invoice for Kim",
    );
  });

  it("is never read back when it holds a password or runs on", () => {
    assert.equal(notDoneYet("tell Sam"), "I haven't done the other part yet: tell Sam.");
    for (const rest of [
      "send Sam the password hunter two",
      `tell Sam ${"a long story ".repeat(9)}`,
    ])
      assert.equal(notDoneYet(rest), "I haven't done the rest of what you asked yet.");
  });
});
