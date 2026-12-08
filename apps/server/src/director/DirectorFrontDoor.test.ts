import { describe, expect, it } from "@effect/vitest";

import { classifyDirectorMessage, outcomeFingerprint } from "./DirectorFrontDoor.ts";

describe("classifyDirectorMessage", () => {
  it.each([
    "Draft three blog ideas for Savage Digital Solutions and fix the Pinterest link",
    "Get this week's client emails answered by Friday",
    "Can you fix the Pinterest link?",
    "Could you please look into why the gallery is slow?",
    "Please clean up the old preview deployments",
    "What's left on the board? Also draft the newsletter.",
    "Here is what I need:\nThree blog ideas\nWhat do you think?",
    "fix the portal login",
  ])("treats %j as work", (text) => {
    expect(classifyDirectorMessage(text)).toBe("work");
  });

  it.each([
    "What's running right now?",
    "How's the Pinterest fix going?",
    "Is anything blocked",
    "Why did the gallery item fail?",
    "who is working on the newsletter?",
  ])("treats %j as a question", (text) => {
    expect(classifyDirectorMessage(text)).toBe("question");
  });

  it.each([
    "thanks!",
    "Thank you so much",
    "ok",
    "Good morning, Director",
    "  ",
    "👍",
    "nice work",
  ])("treats %j as chit-chat", (text) => {
    expect(classifyDirectorMessage(text)).toBe("chat");
  });
});

describe("outcomeFingerprint", () => {
  it("matches the same request however it was spaced, cased or ended", () => {
    expect(outcomeFingerprint("Fix the  Pinterest link.", "")).toBe(
      outcomeFingerprint("fix the pinterest link", null),
    );
  });

  it("reads the full text from the detail when there is one", () => {
    expect(outcomeFingerprint("Answer the emails", "Answer the emails\nBy Friday")).toBe(
      "answer the emails by friday",
    );
    expect(outcomeFingerprint("Answer the emails", "Answer the emails\nBy Friday")).not.toBe(
      outcomeFingerprint("Answer the emails", ""),
    );
  });
});
