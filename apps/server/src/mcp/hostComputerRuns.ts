import type { OrchestrationV2ThreadProjection, RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { isKeepTogetherMessageId } from "../routing/threadSplit.ts";

/**
 * Which runs are the owner's, and which have held a thread's MCP token. Pure and free of the
 * orchestrator, so the provider session manager can ask the same questions the broker does.
 */

/** What the questions below read of a thread, with its user messages only. */
export const ORIGIN_RECORDS = ["runs", "messages", "attempts"] as const;
export type OriginRecords = Pick<OrchestrationV2ThreadProjection, (typeof ORIGIN_RECORDS)[number]>;
type Run = OriginRecords["runs"][number];
type Message = OriginRecords["messages"][number];

/**
 * A message the owner typed or dictated into this thread from a session of their own. A paired
 * guest's session and server jobs also write `createdBy: "user"`, so it takes the server's
 * `ownerWroteAt` mark, a client source and the absence of every relay marker.
 */
const isOwnersOwnMessage = (message: Message): boolean =>
  message.role === "user" &&
  message.ownerWroteAt !== undefined &&
  message.createdBy === "user" &&
  (message.creationSource === "web" || message.creationSource === "mobile") &&
  message.scheduledTaskId === undefined &&
  message.senderThreadId === undefined &&
  message.notification === undefined &&
  message.delegatedFollowup === undefined &&
  message.delegatedCompletion === undefined &&
  message.editedByAgent === undefined &&
  !isKeepTogetherMessageId(message.id);

/** Whether the owner's own message set this run going and everything steered into it was theirs. */
export const isOwnersRun = (records: OriginRecords, run: Run): boolean => {
  // `run.delegatedCompletion` is no sign of a wake-up: it only tracks the tasks this run gave out.
  // The run that delivers their results is marked on its message.
  if (run.restartContinuationOfRunId !== undefined || run.continuationOfRunId !== undefined)
    return false;
  const attempts = records.attempts.filter((attempt) => attempt.runId === run.id);
  if (
    attempts.length === 0 ||
    !attempts.every(({ reason }) => reason === "initial" || reason === "steering_restart")
  )
    return false;
  const inputs = records.messages.filter(
    (message) =>
      message.id === run.userMessageId || (message.runId === run.id && message.role === "user"),
  );
  return (
    inputs.some((message) => message.id === run.userMessageId) && inputs.every(isOwnersOwnMessage)
  );
};

/**
 * Whether a run the owner did not start has held the calling token. A provider session keeps one
 * token for all its runs, and a process a run leaves behind keeps it too, often with nothing here
 * to show it is there. So once such a run has held the token, no later call with it is surely the
 * owner's. A new provider session revokes the old token and gets its own, issued later.
 */
export const heldByAutomation = (
  records: OriginRecords,
  current: Run,
  tokenIssuedAt: number,
): boolean =>
  records.runs.some(
    (run) =>
      run.id !== current.id &&
      run.startedAt !== null &&
      (run.completedAt === null || DateTime.toEpochMillis(run.completedAt) >= tokenIssuedAt) &&
      !isOwnersRun(records, run),
  );

/**
 * Whether a run about to start is the owner's own but would be taken for automation's, only because
 * the thread's token was held by it earlier. A new token settles that. It would not while such a
 * run is still open, and a run that is restarting was already under way on this token.
 */
export const wantsFreshToken = (
  records: OriginRecords,
  runId: RunId,
  tokenIssuedAt: number,
): boolean => {
  const run = records.runs.find(({ id }) => id === runId);
  return (
    run !== undefined &&
    isOwnersRun(records, run) &&
    records.attempts.every((attempt) => attempt.runId !== runId || attempt.reason === "initial") &&
    heldByAutomation(records, run, tokenIssuedAt) &&
    !heldByAutomation(records, run, Number.POSITIVE_INFINITY)
  );
};
