import { assert, describe, it } from "@effect/vitest";

import { parseRecallIntent } from "./voiceRecallIntent.ts";

const now = Date.parse("2026-12-23T18:00:00.000Z");
const scoped = (text: string) => {
  const intent = parseRecallIntent(text, now);
  return intent && "scope" in intent
    ? [intent.kind, intent.scope.topic, intent.scope.range?.label ?? intent.scope.call]
    : intent;
};
const topicOf = (text: string) => {
  const intent = parseRecallIntent(text, now);
  return intent && "topic" in intent ? [intent.kind, intent.topic] : intent;
};

describe("parseRecallIntent", () => {
  it("reads questions about past calls", () => {
    assert.deepStrictEqual(scoped("What did I decide about the gallery launch last week?"), [
      "recall",
      "the gallery launch",
      "last week",
    ]);
    assert.deepStrictEqual(scoped("Director, what did we decide yesterday?"), [
      "recall",
      "",
      "yesterday",
    ]);
    assert.deepStrictEqual(scoped("What did we leave open last time?"), ["recall", "", "last"]);
    assert.deepStrictEqual(scoped("What are my preferences?"), ["recall", "", null]);
  });

  it("tells the note just heard from a named one and from a whole day", () => {
    for (const text of ["Forget that.", "Forget that please", "Delete that memory"])
      assert.deepStrictEqual(parseRecallIntent(text, now), { kind: "forget_last" }, text);
    assert.deepStrictEqual(scoped("Forget what I said about the gallery launch"), [
      "forget",
      "the gallery launch",
      null,
    ]);
    assert.deepStrictEqual(scoped("Forget everything from today's call"), ["forget", "", "today"]);
    assert.deepStrictEqual(scoped("Forget everything from this call"), ["forget", "", "this"]);
    assert.deepStrictEqual(scoped("Forget everything"), ["forget", "", null]);
  });

  it("keeps the owner's own words in a note", () => {
    assert.deepStrictEqual(parseRecallIntent("Remember that I prefer short answers.", now), {
      kind: "remember",
      text: "I prefer short answers.",
    });
    assert.isNull(parseRecallIntent("The client said remember to smile", now));
  });

  it("reads page, thread and calendar questions", () => {
    assert.deepStrictEqual(topicOf("What does the knowledge base say about refunds?"), [
      "knowledge",
      "refunds",
    ]);
    assert.strictEqual(parseRecallIntent("What's our refund policy?", now)?.kind, "knowledge");
    assert.deepStrictEqual(topicOf("What did the gallery launch thread say?"), [
      "thread",
      "gallery launch",
    ]);
    assert.strictEqual(parseRecallIntent("What's on my calendar today?", now)?.kind, "calendar");
  });

  it("leaves orders, board questions and never mind alone", () => {
    for (const text of [
      "Forget it",
      "Never mind",
      "Approve it",
      "Approve everything",
      "Director, confirm",
      "Pause everything",
      "Delete the gallery item",
      "Start the gallery item",
      "Tell the gallery thread to use blue",
      "Stop the voice thread",
      "Open the calendar",
      "What's running?",
      "What's waiting on me?",
      "Is the gallery launch blocked?",
      "Which threads are running?",
      "What's the status of the calendar job?",
      "What did I say?",
      "What do I need to decide?",
      "Have the desk chase the Kim album",
    ])
      assert.isNull(parseRecallIntent(text, now), text);
  });

  it("knows whose knowledge base or policy it is, whatever the business is called", () => {
    for (const whose of [
      "our",
      "the",
      "Example Studio's",
      "the Smiths'",
      "our Acme's",
      "O'Reilly's",
    ]) {
      assert.deepStrictEqual(topicOf(`What does ${whose} wiki say about refunds?`), [
        "knowledge",
        "refunds",
      ]);
    }
    assert.deepStrictEqual(topicOf("What's Example Studio's policy on refunds?"), [
      "knowledge",
      "refunds policy",
    ]);
  });
});
