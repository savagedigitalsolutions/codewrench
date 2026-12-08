import type { EnvironmentThreadShell } from "./models.ts";
import { resolveThreadWorkingStartedAt, threadRuntimeIsActive } from "./models.ts";
import { threadIsUnread } from "./thread-read.ts";

export type ThreadRowSummaryInput = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "runtime"
  | "latestRun"
  | "lastVisitedAt"
  | "manualUnreadAt"
  | "latestUserMessageAt"
  | "updatedAt"
  | "createdAt"
> & {
  readonly pendingBackgroundTasks?: EnvironmentThreadShell["pendingBackgroundTasks"] | undefined;
  /** The server shell; older or partial rows may not carry it. */
  readonly source?: Pick<EnvironmentThreadShell["source"], "latestVisibleMessage"> | undefined;
};

export interface ThreadRowSecondLine {
  /** "Working", "Needs your input", "Done · unread", "Failed", … */
  readonly status: string;
  /** How long ago, compact: "<1m", "5m", "3h", "2d". Empty when there is no time. */
  readonly age: string;
  /** The agent's last message on one line, or null when it has not said anything. */
  readonly result: string | null;
}

const RESULT_MAX = 140;

/** One line of plain text from a message: no heading, quote or list marks, emphasis or code ticks. */
export function oneLineResult(text: string): string | null {
  const line = text
    .split("\n")
    .map((part) => part.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)+/, "").trim())
    .filter((part) => part.length > 0)
    .join(" ")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (line.length === 0) return null;
  return line.length <= RESULT_MAX ? line : `${line.slice(0, RESULT_MAX - 1).trimEnd()}…`;
}

/** Compact age, matching the phone's row times. */
function compactAge(iso: string | null | undefined, nowMs: number): string {
  const at = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(at)) return "";
  const minutes = Math.floor(Math.max(0, nowMs - at) / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * A thread row's second line: its status, how long ago, and the last result. Web and phone both
 * draw this, so a thread reads the same on each.
 */
export function threadRowSecondLine(
  thread: ThreadRowSummaryInput,
  nowMs: number,
): ThreadRowSecondLine {
  const message = thread.source?.latestVisibleMessage;
  const result = message?.role === "assistant" ? oneLineResult(message.text) : null;
  const lastActivity =
    thread.latestUserMessageAt ?? thread.latestRun?.completedAt ?? thread.updatedAt;
  const line = (status: string, at: string | null | undefined) => ({
    status,
    age: compactAge(at, nowMs),
    result,
  });
  if (thread.hasPendingApprovals) return line("Needs approval", thread.updatedAt);
  if (thread.hasPendingUserInput) return line("Needs your input", thread.updatedAt);
  if (threadRuntimeIsActive(thread.runtime))
    return line("Working", resolveThreadWorkingStartedAt(thread));
  const helpers = thread.pendingBackgroundTasks?.length ?? 0;
  if (helpers > 0)
    return line(`Waiting on ${helpers} ${helpers === 1 ? "helper" : "helpers"}`, lastActivity);
  if (thread.runtime?.status === "failed")
    return line(
      thread.runtime?.lastErrorClass === "usage_limit" ? "Paused for limit" : "Failed",
      thread.latestRun?.completedAt ?? lastActivity,
    );
  const runStatus = thread.latestRun?.status;
  if (runStatus === "interrupted" || runStatus === "cancelled")
    return line("Stopped", thread.latestRun?.completedAt ?? lastActivity);
  if (thread.latestRun === null) return line("New", thread.createdAt);
  if (threadIsUnread(thread)) return line("Done · unread", thread.latestRun.completedAt);
  return line("Done", lastActivity);
}
