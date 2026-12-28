import { describe, expect, it } from "vite-plus/test";

import { directorActionKey, splitSpeechIntoChunks } from "./speechChunks";

describe("splitSpeechIntoChunks", () => {
  it("keeps empty or short replies as a single chunk", () => {
    expect(splitSpeechIntoChunks("   ")).toEqual([]);
    expect(splitSpeechIntoChunks("Hey, Director here. Your plate is clear right now.")).toEqual([
      "Hey, Director here. Your plate is clear right now.",
    ]);
  });

  it("lets complete conversational openers play before the follow-up question", () => {
    for (const [opener, followUp] of [
      [
        "I’d start with the gallery.",
        "The client is waiting for a reply, and the team has already uploaded the final edits.",
      ],
      ["You have two items on your agenda.", "Want to talk through the first one?"],
      ["That’s already taken care of.", "Is there anything else I can help you with?"],
    ]) {
      expect(splitSpeechIntoChunks(opener + " " + followUp)).toEqual([opener, followUp]);
    }
  });

  it("keeps titles, initials and short fragments in the same spoken thought", () => {
    const sentence = "Your next meeting is with Dr. J. Ellis at the U.S. office.";
    const next = "Would you like to review the agenda?";
    expect(splitSpeechIntoChunks(sentence + " " + next)).toEqual([sentence, next]);
  });

  it("starts medium responses with the first complete thought", () => {
    const first = "The first review is complete.";
    const next = "Would you like to hear what changed before we move to the next one?";
    expect(splitSpeechIntoChunks(first + " " + next)).toEqual([first, next]);
  });

  it("keeps a long opener whole, because a cut mid-sentence sounds like two voices", () => {
    const first = "While the report covering all 3,200 requests at https://example.org loads,";
    const rest = "we can go through the last two questions in your inbox together.";
    expect(splitSpeechIntoChunks(first + " " + rest)).toEqual([first + " " + rest]);
  });

  it("splits longer multi-sentence replies so the first sentence starts quickly", () => {
    const text =
      "Hey, Director here. Three things could use a quick look, starting with Sign in to Codex. Want to knock that out first, or walk through them one by one?";
    const chunks = splitSpeechIntoChunks(text);
    expect(chunks.length).toBe(2);
    expect(chunks[0]).toBe(
      "Hey, Director here. Three things could use a quick look, starting with Sign in to Codex.",
    );
    expect(chunks[1]).toBe("Want to knock that out first, or walk through them one by one?");
  });

  it("does not split on decimal amounts or common abbreviations", () => {
    const text =
      "Spent $4.20 of $20.00 today across three lanes, e.g. Client Delivery and Platform Engineering. Everything else is moving smoothly in the background right now.";
    const chunks = splitSpeechIntoChunks(text);
    expect(chunks).toEqual([
      "Spent $4.20 of $20.00 today across three lanes, e.g. Client Delivery and Platform Engineering.",
      "Everything else is moving smoothly in the background right now.",
    ]);
  });

  it("merges tiny trailing fragments into the preceding chunk", () => {
    const text =
      "Item 1 of 3 is ready for review on the board with a clear pull request summary attached for your inspection. Ready?";
    const chunks = splitSpeechIntoChunks(text);
    expect(chunks).toEqual([text]);
  });
});

describe("directorActionKey", () => {
  it("creates a stable key distinguishing actions", () => {
    const a = directorActionKey({
      kind: "open_provider_auth",
      label: "Open Codex Sign-In",
      providerId: "codex",
    });
    const b = directorActionKey({
      kind: "open_provider_auth",
      label: "Open Claude Sign-In",
      providerId: "claude",
    });
    expect(a).not.toBe(b);
  });
});
