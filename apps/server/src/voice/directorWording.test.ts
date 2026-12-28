import { assert, describe, it } from "@effect/vitest";

import {
  answerSentenceIsSafe,
  boardFacts,
  createAnswerReader,
  reportAndQuestion,
  sentenceKeepsFacts,
  unsaidSentences,
  withoutAssent,
} from "./directorWording.ts";

const NAMES = ["Booking page", "Import of old contacts", "Gallery upload"];
const REPORT =
  "The board is on, with 12 active items. 3 are running. Booking page is blocked. Nothing is waiting on you.";

describe("a reworded report", () => {
  it("may change the words around the facts", () => {
    for (const sentence of [
      "The board is on right now, with twelve active items.",
      "Three of them are running.",
      "Booking page is stuck.",
      "And there's nothing waiting on you.",
    ])
      assert.isTrue(sentenceKeepsFacts(sentence, REPORT, NAMES), sentence);
  });

  it("is refused when it adds a number, a name, a state or a claim", () => {
    for (const sentence of [
      "The board has 13 active items.",
      "Twenty-one items are active.",
      "Gallery upload is blocked.",
      "Booking page is with Dana now.",
      "Booking page is finished.",
      "All of them are running.",
      "Booking page is blocked because of the login.",
      "I'll restart the booking page.",
      "I paused the booking page.",
      "The board is looking good.",
      "Booking page is running and costs $40.",
      "Should I restart the booking page?",
      "See https://example.com for the board.",
    ])
      assert.isFalse(sentenceKeepsFacts(sentence, REPORT, NAMES), sentence);
  });

  it("cannot turn a no into a yes", () => {
    assert.isFalse(sentenceKeepsFacts("Something is waiting on you.", REPORT, NAMES));
    assert.isFalse(sentenceKeepsFacts("Booking page isn't blocked.", REPORT, NAMES));
    assert.isTrue(
      sentenceKeepsFacts("Booking page is blocked, and nothing's waiting on you.", REPORT, NAMES),
    );
    assert.isFalse(sentenceKeepsFacts("The board isn't on.", "The board is on.", NAMES));
  });

  it("is completed with the report's own sentences for whatever it left out", () => {
    assert.deepEqual(
      unsaidSentences(
        "The board is on, with twelve active items. Three are running.",
        REPORT,
        NAMES,
      ),
      ["Booking page is blocked.", "Nothing is waiting on you."],
    );
    assert.deepEqual(unsaidSentences("", "One. Two.", NAMES), ["One.", "Two."]);
  });

  it("leaves the closing question as it was written", () => {
    assert.deepEqual(reportAndQuestion("Booking page is blocked. Want to hear why?"), {
      report: "Booking page is blocked.",
      question: "Want to hear why?",
    });
  });
});

describe("an answer that is still being written", () => {
  const read = (json: string, size: number) => {
    const reader = createAnswerReader();
    const spoken: string[] = [];
    for (let at = 0; at < json.length; at += size)
      spoken.push(reader.add(json.slice(at, at + size)));
    return spoken.join("");
  };

  it("gives its words out whole, wherever the pieces are cut", () => {
    const json = JSON.stringify({
      kind: "answer",
      speech: 'She said "go".\nThen caf\u00e9 \u{1f600}.',
    });
    const escaped = json.replace("\u00e9", "\\u00e9");
    for (const size of [1, 2, 3, 7, 500]) {
      assert.equal(read(json, size), 'She said "go".\nThen caf\u00e9 \u{1f600}.');
      assert.equal(read(escaped, size), 'She said "go".\nThen caf\u00e9 \u{1f600}.');
    }
  });

  it("stays silent for anything that is not plainly an answer", () => {
    for (const json of [
      '{"kind":"proposal","speech":"I will pause the board."}',
      '{"kind":"tool","tool":"pause","speech":"Pausing."}',
      '{"speech":"Paused.","kind":"answer"}',
      '{"tool":"pause","kind":"answer","speech":"Paused."}',
      "Paused.",
    ])
      assert.equal(read(json, 4), "", json);
  });

  it("may not claim work or bring numbers of its own", () => {
    const board = '{"items":[{"title":"Booking page","state":"blocked"}],"running":3}';
    assert.isTrue(answerSentenceIsSafe("Three are running.", board, "how many?"));
    assert.isTrue(answerSentenceIsSafe("I'd start with the booking page.", board, "what first?"));
    for (const sentence of [
      "I paused the board.",
      "I'll send that to the client.",
      "The email was sent.",
      "That's all set.",
      "Would you like me to restart it?",
      "Four are running.",
    ])
      assert.isFalse(answerSentenceIsSafe(sentence, board, "how many?"), sentence);
    assert.isTrue(answerSentenceIsSafe("Yes, it's done.", board, "Is the sync finished?"));
    assert.isTrue(answerSentenceIsSafe("The sync is done.", board, "What about the sync?"));
    for (const question of ["Pause it and say when it's done", "Did you get it done?"])
      assert.isFalse(answerSentenceIsSafe("It's done.", board, question), question);
  });

  it("may not promise work, or agree to it, in an answer that starts none", () => {
    const board = "title Fixing the booking page\nstate running\nrunning 3";
    const asked = "Pause the board";
    for (const sentence of [
      "I'm pausing the board now.",
      "I’m just getting that started.",
      "We're on it.",
      "I'll look into it.",
      "Let me take care of that.",
      "Pausing everything.",
      "Pausing everything that is running.",
      "Quickly checking if anything is blocked.",
      "Will do.",
      "On it.",
      "Sure.",
      "Sure, three are running.",
      "Yes.",
    ])
      assert.isFalse(answerSentenceIsSafe(sentence, board, asked), sentence);
    for (const sentence of [
      "Three are running.",
      "Nothing is blocked.",
      "Fixing the booking page is still running.",
      "Looking at the board, three are running.",
      "I'm not seeing anything blocked.",
      "We're waiting on the booking page.",
    ])
      assert.isTrue(answerSentenceIsSafe(sentence, board, asked), sentence);
    assert.isTrue(answerSentenceIsSafe("Yes, it is.", board, "Is it running?"));
  });

  it("may say how it is, and nothing more on the back of it", () => {
    const board = "running 3";
    const asked = "I'm good, how are you?";
    for (const sentence of [
      "I'm doing well, thanks for asking.",
      "Doing well, thanks.",
      "I’m doing great!",
      "Doing fine, three are running.",
      "I'm doing great, how is it going with you?",
    ])
      assert.isTrue(answerSentenceIsSafe(sentence, board, asked), sentence);
    for (const sentence of [
      "I'm doing well, pausing everything.",
      "Doing great, I'm on it.",
      "I'm doing that now.",
      "Doing it now.",
      "I'm doing well, nine are running.",
      "Doing well. I'll look into it.",
      "I'm doing great and handling the deploy.",
      "I'm doing okay, running the tests on your branch.",
      "I'm doing great, wrapping up the migration.",
      "I'm doing well and keeping an eye on the deploy.",
      "I'm doing well, thanks, and working through the queue.",
      "I'm doing good - the fix is going out.",
    ])
      assert.isFalse(answerSentenceIsSafe(sentence, board, asked), sentence);
  });

  it("drops an opening that only agrees, and keeps the yes that answers a question", () => {
    assert.equal(withoutAssent("Sure, okay. three are running.", "Pause it"), "Three are running.");
    assert.equal(withoutAssent("Sure, will do.", "Pause it"), "");
    assert.equal(withoutAssent("Yes, it is.", "Can you pause it?"), "It is.");
    assert.equal(withoutAssent("Yes, it is.", "Is it running?"), "Yes, it is.");
    assert.equal(withoutAssent("Of course not.", "Pause it"), "Of course not.");
  });

  it("knows only the numbers and states a person could see on the board", () => {
    const facts = boardFacts({
      paused: false,
      counts: { running: 3 },
      items: [
        {
          id: "item_0417",
          title: "Invoice 88",
          updatedAt: "2026-12-23T19:45:00Z",
          lastError: "run 3f9a27cc1 failed at 2026-12-23T06:12:00Z after 5 tries",
        },
      ],
      conversation: { lastReferencedItemId: "42" },
    });
    for (const sentence of ["Three are running.", "Invoice 88 is open.", "It took five tries."])
      assert.isTrue(answerSentenceIsSafe(sentence, facts, "how is it?"), sentence);
    for (const sentence of [
      "417 are running.",
      "There are 42.",
      "It broke 12 times.",
      "It started at 19:45.",
      "The Director is paused.",
    ])
      assert.isFalse(answerSentenceIsSafe(sentence, facts, "how is it?"), sentence);
  });

  it("reads a long number said in words as the one number it is", () => {
    const facts = "340 rows had no email address, out of 12,500";
    const safe = (sentence: string) => answerSentenceIsSafe(sentence, facts, "how many?");
    assert.isTrue(safe("Three hundred forty rows."));
    assert.isTrue(safe("Three hundred and forty of twelve thousand five hundred."));
    for (const sentence of [
      "Three hundred rows.",
      "Three hundred forty-one rows.",
      "Forty rows.",
      "Twelve thousand rows.",
      "A hundred rows.",
    ])
      assert.isFalse(safe(sentence), sentence);
  });
});
