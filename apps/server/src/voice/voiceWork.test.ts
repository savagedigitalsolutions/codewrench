import { assert, describe, it } from "@effect/vitest";

import { safeWorkTitle, workSentence } from "./voiceWork.ts";

describe("titles on a lock screen", () => {
  it.each(["Fix the proposal page", "Tidy the photo gallery menu", "Speed up the home page"])(
    "says an ordinary one: %s",
    (title) => assert.equal(safeWorkTitle(title), title),
  );

  it.each([
    "Collect the $4,500 deposit",
    "Refund 1200 dollars to a client",
    "Write to ann@example.com about the date",
    "Call 407 555 0134 back",
    "Check this month's payroll",
    "Rotate sk-ant-REDACTED",
    "Director voice session",
  ])("keeps back: %s", (title) => {
    assert.equal(safeWorkTitle(title), "");
    assert.equal(
      workSentence({ kind: "session", title: safeWorkTitle(title), state: "done", key: "k" }),
      "Something you asked for on a call is done.",
    );
  });
});

describe("how an ending is said", () => {
  it.each([
    ["session", "done", "completed:r", "The job you asked for, Menu, is done."],
    ["session", "failed", "failed:r", "The job you asked for, Menu, failed."],
    ["agent", "done", "completed:r", "The work you asked Menu for is done."],
    [
      "outcome",
      "failed",
      "cancelled:i",
      "The outcome you asked for, Menu, was cancelled before it finished.",
    ],
    [
      "session",
      "stuck",
      "asked:q",
      "The job you asked for, Menu, is stuck, waiting for your answer.",
    ],
    [
      "session",
      "stuck",
      "interrupted:r",
      "The job you asked for, Menu, stopped partway and needs a look.",
    ],
    [
      "session",
      "failed",
      "draft:failed",
      "The draft you asked for, Menu, was not finished. Its card has the reason.",
    ],
  ] as const)("%s %s %s", (kind, state, key, sentence) =>
    assert.equal(workSentence({ kind, title: "Menu", state, key }), sentence),
  );
});
