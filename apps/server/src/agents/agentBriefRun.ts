import { AGENT_BRIEF_TASK_ID, type RunId, type ThreadId } from "@t3tools/contracts";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

/**
 * The id ScheduledTaskService gives the message that starts a scheduled run of the brief
 * (`scheduled-task-message:<task id>:<time>:<trigger>`). A person's own message to Main never has it.
 */
const BRIEF_MESSAGE_PREFIX = `scheduled-task-message:${AGENT_BRIEF_TASK_ID}:`;

/** Whether a run was the morning brief, and what it wrote. Null for any other run. */
export const readBriefRun = Effect.fn("readBriefRun")(function* (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  threadId: ThreadId,
  runId: RunId,
) {
  const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
  const run = runs.find((candidate) => candidate.id === runId);
  if (run === undefined || !run.userMessageId.startsWith(BRIEF_MESSAGE_PREFIX)) return null;
  const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
    messageRunIds: [runId],
    messageRoles: ["assistant"],
  });
  const text = messages
    .filter((message) => message.runId === runId && !message.streaming)
    .toSorted(
      (left, right) =>
        DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
    )
    .map((message) => assistantCitationsToPlainText(message.text).trim())
    .findLast((candidate) => candidate.length > 0);
  return { status: run.status, text: text ?? null };
});
