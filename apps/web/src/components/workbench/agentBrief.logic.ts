import { AGENT_BRIEF_TASK_ID } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export interface BriefMessage {
  readonly role: string;
  readonly runId: string | null;
  readonly scheduledTaskId?: string | undefined;
  readonly text: string;
  readonly streaming: boolean;
  readonly createdAt: DateTime.Utc;
}

export interface Brief {
  readonly runId: string;
  readonly text: string;
  readonly at: string;
}

/**
 * The newest finished brief in Main's conversation: the answer to the latest request the brief's
 * scheduled task sent. Null until one has been written.
 */
export function latestBrief(messages: ReadonlyArray<BriefMessage>): Brief | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const request = messages[index]!;
    if (
      request.role !== "user" ||
      request.scheduledTaskId !== AGENT_BRIEF_TASK_ID ||
      request.runId === null
    )
      continue;
    const answer = messages.findLast(
      (message) =>
        message.role === "assistant" &&
        message.runId === request.runId &&
        !message.streaming &&
        message.text.trim().length > 0,
    );
    if (answer === undefined) continue;
    return {
      runId: request.runId,
      text: answer.text.trim(),
      at: DateTime.formatIso(answer.createdAt),
    };
  }
  return null;
}

export interface BriefLine {
  /** The task the line is about, when the line starts with "Task:". */
  readonly task: string | null;
  readonly text: string;
}

const LIST_MARKER = /^\s*(?:[-*•]|\d+[.)])\s+/;
const BOLD = /\*\*(.+?)\*\*/g;

/** The brief's lines, one per task, with the "Task:" part split off when the agent wrote one. */
export function briefLines(text: string): ReadonlyArray<BriefLine> {
  return text
    .split("\n")
    .map((line) => line.replace(LIST_MARKER, "").replace(BOLD, "$1").trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const colon = line.indexOf(": ");
      // A short head before the first colon is a task name; a long one is just a sentence.
      if (colon > 0 && colon <= 60) {
        return { task: line.slice(0, colon), text: line.slice(colon + 2).trim() };
      }
      return { task: null, text: line };
    });
}
