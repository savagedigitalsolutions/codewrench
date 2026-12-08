import { describe, expect, it } from "vite-plus/test";

import {
  buildBtwSideQuestionPrompt,
  buildGrillMePrompt,
  buildSideChatThreadTitle,
  parseBtwSlashCommand,
  parseGrillMeSlashCommand,
  stripBtwPromptWrapper,
} from "./sideChat";

describe("sideChat slash commands", () => {
  it("parses /btw with and without a question", () => {
    expect(parseBtwSlashCommand("/btw")).toEqual({ kind: "btw", question: "" });
    expect(parseBtwSlashCommand("  /BTW  What does foo() return?\nLine 2 ")).toEqual({
      kind: "btw",
      question: "What does foo() return?\nLine 2",
    });
    expect(parseBtwSlashCommand("/btwsomething")).toBeNull();
    expect(parseBtwSlashCommand("hello /btw")).toBeNull();
  });

  it("parses /grill-me with and without a topic", () => {
    expect(parseGrillMeSlashCommand("/grill-me")).toEqual({ kind: "grill-me", topic: "" });
    expect(parseGrillMeSlashCommand("/grill-me Redesign billing webhooks")).toEqual({
      kind: "grill-me",
      topic: "Redesign billing webhooks",
    });
    expect(parseGrillMeSlashCommand("/grill-me-now")).toBeNull();
  });

  it("wraps /btw prompts with explicit read-only instructions", () => {
    const prompt = buildBtwSideQuestionPrompt("How is JWT expiry validated?");
    expect(prompt).toContain('read_only="true"');
    expect(prompt).toContain("Do NOT edit files");
    expect(prompt).toContain("How is JWT expiry validated?");
  });

  it("builds /grill-me interview instructions referencing ask_user and codebase inspection", () => {
    const withTopic = buildGrillMePrompt("Add OAuth device flow");
    expect(withTopic).toContain("<grill_me_interview>");
    expect(withTopic).toContain("ask_user");
    expect(withTopic).toContain("Add OAuth device flow");

    const withoutTopic = buildGrillMePrompt("");
    expect(withoutTopic).toContain("current task or plan in this thread");
  });

  it("builds a clean side-chat thread title", () => {
    expect(buildSideChatThreadTitle("Fix auth race")).toBe("Side chat: Fix auth race");
    expect(buildSideChatThreadTitle("   ")).toBe("Side chat: Thread");
  });
});

describe("stripBtwPromptWrapper", () => {
  it("extracts the clean user question from a wrapped btw prompt", () => {
    const wrapped = buildBtwSideQuestionPrompt("How does session hydration work?");
    expect(stripBtwPromptWrapper(wrapped)).toBe("How does session hydration work?");
    expect(stripBtwPromptWrapper("Plain question")).toBe("Plain question");
  });
});
