import { describe, expect, it } from "vite-plus/test";

import { applyDictatedText, withoutDictatedText } from "./dictationDraft";

describe("applyDictatedText", () => {
  it("appends to an existing draft and replaces its own earlier words", () => {
    const first = applyDictatedText(null, "1. guest camera", "council");
    expect(first.prompt).toBe("1. guest camera\ncouncil");
    expect(first.pendingFrom).toBe("1. guest camera\n".length);
    const second = applyDictatedText(first.session, first.prompt!, "council desk is next");
    expect(second.prompt).toBe("1. guest camera\ncouncil desk is next");
    expect(second.session.base).toBe("1. guest camera");
  });

  it("starts an empty draft without a leading line break", () => {
    const result = applyDictatedText(null, "", "hello there");
    expect(result.prompt).toBe("hello there");
    expect(result.pendingFrom).toBe(0);
  });

  it("keeps an edit made while recording and continues after it", () => {
    const first = applyDictatedText(null, "note", "one");
    const edited = "note!\none";
    const second = applyDictatedText(first.session, edited, "one two");
    expect(second.prompt).toBe("note!\none two");
  });

  it("detaches once the draft was sent, so sent words are not repeated", () => {
    const first = applyDictatedText(null, "", "send this");
    const afterSend = applyDictatedText(first.session, "", "send this and more");
    expect(afterSend.prompt).toBeNull();
    expect(afterSend.session.detached).toBe(true);
    expect(applyDictatedText(afterSend.session, "", "final words").prompt).toBeNull();
  });
});

describe("withoutDictatedText", () => {
  it("restores the earlier draft only while dictation still owns the text", () => {
    const { session, prompt } = applyDictatedText(null, "keep me", "drop me");
    expect(withoutDictatedText(session, prompt!)).toBe("keep me");
    expect(withoutDictatedText(session, `${prompt} edited`)).toBeNull();
  });
});

it("keeps a manual correction without replaying the recognized prefix", () => {
  const first = applyDictatedText(null, "", "fix teh bug");
  const corrected = applyDictatedText(first.session, "fix the bug", "fix the bug today");
  expect(corrected.prompt).toBe("fix the bug\ntoday");
  const more = applyDictatedText(corrected.session, corrected.prompt!, "fix the bug today please");
  expect(more.prompt).toBe("fix the bug\ntoday please");
});

it("does not restore speech the user undid while recording", () => {
  const first = applyDictatedText(null, "a note", "one two");
  const undone = applyDictatedText(first.session, "a note", "one two");
  expect(undone.prompt).toBe("a note");
  const next = applyDictatedText(undone.session, "a note", "one two three");
  expect(next.prompt).toBe("a note\nthree");
});

it("does not repeat a finalized transcript or erase edits made inside it", () => {
  const first = applyDictatedText(null, "", "first sentence. second sentence.");
  const edited = "First sentence! second sentence.";
  const final = applyDictatedText(first.session, edited, "first sentence. second sentence.");
  expect(final.prompt).toBe(edited);
});

it("does not append the whole report again after the user corrects dictated words", () => {
  const heard = "I asked her how her day was going and she said going well.";
  const first = applyDictatedText(null, "She still sounds like AI.", heard);
  const edited = first.prompt!.replace("said going well.", 'said "going well."');
  const next = applyDictatedText(first.session, edited, heard + " That sounds like AI.");
  // Preserve the correction and append only new speech, without replaying the edited passage.
  expect(next.prompt).toBe(edited + "\nThat sounds like AI.");
  expect(next.session.detached).toBe(false);
});
