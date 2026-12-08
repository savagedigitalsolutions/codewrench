import { ScheduledTaskId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveMessagePresentation,
  isAgentCoordinationMessage,
  resolveUserMessagePresentation,
} from "./userMessage.ts";

describe("resolveUserMessagePresentation", () => {
  const legacyText = "[Triggered by schedule task: Daily audit]\n\nCheck for crashes.\n";

  it("removes attribution from legacy scheduled prompts", () => {
    expect(
      resolveUserMessagePresentation({ role: "user", createdBy: "agent", text: legacyText }),
    ).toEqual({ text: "Check for crashes.\n", isAutomation: true, scheduledTaskId: undefined });
  });

  it("uses task metadata without changing the prompt", () => {
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "agent",
        scheduledTaskId: ScheduledTaskId.make("task-1"),
        text: legacyText,
      }),
    ).toEqual({ text: legacyText, isAutomation: true, scheduledTaskId: "task-1" });
  });

  it("preserves user-written and assistant-quoted schedule headers", () => {
    for (const message of [
      { role: "user", createdBy: "user" as const },
      { role: "user" },
      { role: "assistant", createdBy: "agent" as const },
    ]) {
      expect(resolveUserMessagePresentation({ ...message, text: legacyText })).toEqual({
        text: legacyText,
        isAutomation: false,
        scheduledTaskId: undefined,
      });
    }
  });

  it("leaves other agent prompts and embedded headers intact", () => {
    for (const text of [
      "Review this area",
      `Quoted prompt:\n${legacyText}`,
      "[Triggered by schedule task: Daily audit]",
    ]) {
      expect(resolveUserMessagePresentation({ role: "user", createdBy: "agent", text })).toEqual({
        text,
        isAutomation: false,
        scheduledTaskId: undefined,
      });
    }
  });

  it("recovers the triggering automation from older scheduler message ids", () => {
    for (const trigger of ["scheduled", "manual"]) {
      expect(
        resolveUserMessagePresentation({
          id: `scheduled-task-message:task:daily-audit:1788661140000:${trigger}`,
          role: "user",
          createdBy: "user",
          text: legacyText,
        }),
      ).toEqual({
        text: "Check for crashes.\n",
        isAutomation: true,
        scheduledTaskId: "task:daily-audit",
      });
    }
  });
});

describe("isAgentCoordinationMessage", () => {
  it("uses durable provenance, never the words in a message or an id prefix", () => {
    for (const text of [
      "Progress update",
      "Sent by another agent",
      "[Triggered by schedule task: Example]\n\nHello",
    ]) {
      const message = {
        role: "user",
        text,
        createdBy: "agent" as const,
        creationSource: "mcp" as const,
      };
      expect(isAgentCoordinationMessage(message)).toBe(true);
      expect(isAgentCoordinationMessage({ ...message, createdBy: "user" })).toBe(false);
      expect(isAgentCoordinationMessage({ ...message, role: "assistant" })).toBe(false);
      expect(isAgentCoordinationMessage({ ...message, creationSource: "provider" })).toBe(false);
      expect(
        isAgentCoordinationMessage({
          ...message,
          scheduledTaskId: ScheduledTaskId.make("schedule"),
        }),
      ).toBe(false);
      const legacyMessage = { role: "user", text };
      expect(isAgentCoordinationMessage(legacyMessage)).toBe(false);
    }
  });
});

describe("resolveMessagePresentation", () => {
  const trigger = {
    id: "agent-input",
    role: "user",
    createdBy: "agent",
    creationSource: "mcp",
  } as const;
  const answer = { role: "assistant", runId: "run", text: "Final answer" };
  const context = { runs: [{ id: "run", userMessageId: trigger.id }], messages: [trigger] };
  it("reproduces repeated SEO agent-input / assistant-final pairs without text heuristics", () => {
    for (const text of ["Done", "User-facing result", "[agent]", ""]) {
      expect(resolveMessagePresentation({ ...trigger, text } as typeof trigger)).toBe("activity");
      expect(resolveMessagePresentation({ ...answer, text }, context)).toBe("activity");
    }
  });
  it("uses the triggering id rather than any adjacent agent message", () => {
    const human = { id: "human", role: "user", createdBy: "user" as const };
    expect(
      resolveMessagePresentation(answer, {
        runs: [{ id: "run", userMessageId: "human" }],
        messages: [human, trigger],
      }),
    ).toBe("conversation");
    expect(resolveMessagePresentation(answer)).toBe("conversation");
    expect(resolveMessagePresentation(answer, { ...context, messages: [] })).toBe("conversation");
    expect(resolveMessagePresentation({ role: "system" }, context)).toBe("conversation");
  });
  it("preserves explicit milestones and scheduled/user input", () => {
    expect(resolveMessagePresentation({ ...answer, presentation: "conversation" }, context)).toBe(
      "conversation",
    );
    expect(resolveMessagePresentation({ ...answer, presentation: "activity" })).toBe("activity");
    expect(resolveMessagePresentation({ ...trigger, createdBy: "user" })).toBe("conversation");
    expect(resolveMessagePresentation({ ...trigger, scheduledTaskId: "schedule" })).toBe(
      "conversation",
    );
    expect(
      resolveMessagePresentation({
        ...trigger,
        creationSource: "server",
        delegatedCompletion: { parentRunId: "parent" },
      }),
    ).toBe("activity");
    expect(
      resolveMessagePresentation({
        ...trigger,
        creationSource: "provider",
        notification: { source: { kind: "subagent" } },
      }),
    ).toBe("activity");
  });
});

it("keeps human answers visible when an internal run receives a human steer", () => {
  const agent = {
    id: "agent",
    role: "user",
    runId: "run",
    createdBy: "agent",
    creationSource: "mcp",
  } as const;
  const human = {
    id: "human",
    role: "user",
    runId: "run",
    createdBy: "user",
    creationSource: "web",
  } as const;
  const context = { runs: [{ id: "run", userMessageId: "agent" }], messages: [agent, human] };
  expect(resolveMessagePresentation({ role: "assistant", runId: "run" }, context)).toBe(
    "conversation",
  );
  expect(resolveMessagePresentation(agent, context)).toBe("activity");
  expect(resolveMessagePresentation(human, context)).toBe("conversation");
  expect(
    resolveMessagePresentation(
      { role: "assistant", runId: "run", presentation: "activity" },
      context,
    ),
  ).toBe("activity");
});
