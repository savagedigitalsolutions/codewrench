import * as Schema from "effect/Schema";
import { RuntimeRequestId } from "./baseSchemas.ts";
import {
  OrchestrationV2AccessRequestKind,
  OrchestrationV2UserInputQuestion,
} from "./orchestrationV2.ts";
import { ProviderApprovalOption } from "./providerPolicy.ts";
import { ScheduledTaskSchedule } from "./scheduledTask.ts";

/**
 * The Agents tab's Tasks list, built on the server so every client shows the same sections. A task
 * is derived from existing work (threads and their helpers, goal check-ins, Director runs and
 * schedules); the only state it adds is the owner's own "Mark complete".
 */

export const AgentTaskSection = Schema.Literals([
  "needs-you",
  "working",
  "ready",
  "scheduled",
  "completed",
]);
export type AgentTaskSection = typeof AgentTaskSection.Type;

export const AgentTaskNeed = Schema.Literals([
  "approval",
  "input",
  "plan",
  "check-in",
  "failed",
  "uncertain",
]);
export type AgentTaskNeed = typeof AgentTaskNeed.Type;

export const AgentTaskSource = Schema.Literals([
  "thread",
  "helper",
  "check-in",
  "director",
  "schedule",
]);
export type AgentTaskSource = typeof AgentTaskSource.Type;

/** What "Mark complete" records against: a conversation or a Director run. */
export const AgentTaskCompletionKind = Schema.Literals(["thread", "director"]);
export type AgentTaskCompletionKind = typeof AgentTaskCompletionKind.Type;

const Text = Schema.String;
const NullableText = Schema.NullOr(Schema.String);

export const AGENT_TASK_REQUEST_DETAIL_MAX = 4000;

/**
 * A pending approval or question, with what the card shows: the exact command or prompt, the
 * files a change touches, or the questions. `respondable` is false when only the thread can
 * answer it (the provider session is gone, or the provider takes no direct answer).
 */
export const AgentTaskRequest = Schema.Struct({
  id: RuntimeRequestId,
  kind: Text,
  createdAt: Text,
  respondable: Schema.Boolean,
  detail: NullableText,
  appName: Schema.optional(Text),
  options: Schema.optional(Schema.Array(ProviderApprovalOption)),
  files: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Text,
        additions: Schema.optional(Schema.Int),
        deletions: Schema.optional(Schema.Int),
      }),
    ),
  ),
  /** How many more files the change touches than `files` lists. */
  moreFiles: Schema.optional(Schema.Int),
  questions: Schema.optional(Schema.Array(OrchestrationV2UserInputQuestion)),
});
export type AgentTaskRequest = typeof AgentTaskRequest.Type;

export const AgentTaskItem = Schema.Struct({
  /** Stable across updates: `thread:<id>`, `helper:<parent>:<task>`, `check-in:<id>`, ... */
  key: Text,
  section: AgentTaskSection,
  source: AgentTaskSource,
  title: Text,
  /** The agent it works for; null for an ordinary thread. */
  agentId: NullableText,
  /** Who it belongs to when that is not an agent, in words. */
  ownerLabel: NullableText,
  need: Schema.NullOr(AgentTaskNeed),
  /** One line: the latest progress, the question, or the report. */
  detail: NullableText,
  startedAt: NullableText,
  updatedAt: NullableText,
  /** The conversation Open goes to, on this environment. */
  threadId: NullableText,
  /** Working, but paused until a usage limit resets: nothing is running to stop. */
  pausedForLimit: Schema.optional(Schema.Boolean),
  /**
   * In Needs you because the thread keeps starting itself, and running now: Stop interrupts it
   * from here. `need` stays "uncertain" so older clients still show the item.
   */
  runaway: Schema.optional(Schema.Boolean),
  /** The pending approval or question, for answering it in place. */
  request: Schema.optional(AgentTaskRequest),
  /** A delegated helper: Stop interrupts its own conversation, never its parent's. */
  helper: Schema.optional(
    Schema.Struct({
      parentThreadId: Text,
      taskId: Text,
      childThreadId: NullableText,
    }),
  ),
  checkInId: Schema.optional(Text),
  /**
   * A check-in's board items it names (`item_<first 8 hex>`), so a client can fold an ask that
   * only points at a waiting board item into that item's card.
   */
  itemRefs: Schema.optional(Schema.Array(Text)),
  /**
   * The whole ask on one line, sent only when it names exactly one board item and is short enough
   * to judge: `detail` is cut to the first sentence, so a fold is decided on this, never on that.
   */
  askText: Schema.optional(Text),
  /**
   * Older pending asks from the same goal, newest first. The card stands for the newest; these
   * stay pending until the owner reviews them on their own.
   */
  earlierAsks: Schema.optional(
    Schema.Array(
      Schema.Struct({
        checkInId: Text,
        detail: Text,
        createdAt: Text,
        itemRefs: Schema.optional(Schema.Array(Text)),
        askText: Schema.optional(Text),
      }),
    ),
  ),
  /** How many older pending asks the goal has in all; `earlierAsks` carries at most 10. */
  earlierAsksTotal: Schema.optional(Schema.Int),
  /**
   * A sign-in, spend or secret request, answered with its own route. `need` stays "input" so
   * older clients still show the item.
   */
  access: Schema.optional(
    Schema.Struct({
      kind: OrchestrationV2AccessRequestKind,
      requestId: Text,
      /** The site or service it is for. */
      service: NullableText,
      url: NullableText,
      amountUsd: Schema.NullOr(Schema.Number),
      reason: NullableText,
    }),
  ),
  /** Set on finished work: what Mark complete and Reopen record against. */
  completion: Schema.optional(
    Schema.Struct({
      kind: AgentTaskCompletionKind,
      id: Text,
      completedAt: NullableText,
    }),
  ),
  /** The newest open pull request linked to the work. */
  pullRequest: Schema.optional(
    Schema.Struct({
      number: Schema.Int,
      url: Text,
      title: Text,
      state: Text,
      updatedAt: Text,
    }),
  ),
  /** Scheduled work; the client puts times and cadence into words in its own time zone. */
  schedule: Schema.optional(
    Schema.Struct({
      taskId: NullableText,
      state: Schema.Literals(["on", "running", "paused"]),
      nextRunAt: NullableText,
      cadence: Schema.NullOr(ScheduledTaskSchedule),
    }),
  ),
});
export type AgentTaskItem = typeof AgentTaskItem.Type;

export const AGENT_TASKS_COMPLETED_PAGE = 10;

export const AgentTasksLiveInput = Schema.Struct({
  /** Conversations the user filed under an agent on this device. */
  assignments: Schema.optional(
    Schema.Array(Schema.Struct({ threadId: Text, agentId: Text })).check(Schema.isMaxLength(5000)),
  ),
  /** How many Completed items to send, newest first. */
  completedLimit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  /**
   * Only these sections are sent (a Home block reads just "needs-you"). Absent means all; an
   * older server ignores it and sends all.
   */
  sections: Schema.optional(Schema.Array(AgentTaskSection).check(Schema.isMaxLength(5))),
});
export type AgentTasksLiveInput = typeof AgentTasksLiveInput.Type;

/**
 * One flat shape for both kinds of message: the first has `reset` and every item, later ones only
 * what changed. Items arrive in display order within their section.
 */
export const AgentTasksLiveEvent = Schema.Struct({
  reset: Schema.Boolean,
  upserts: Schema.Array(AgentTaskItem),
  removed: Schema.Array(Text),
  /** Key order per section after this change, so moves need no resend. */
  order: Schema.Struct({
    "needs-you": Schema.Array(Text),
    working: Schema.Array(Text),
    ready: Schema.Array(Text),
    scheduled: Schema.Array(Text),
    completed: Schema.Array(Text),
  }),
  /** Completed holds this many in all, of which the newest `completedLimit` are sent. */
  completedTotal: Schema.Int,
});
export type AgentTasksLiveEvent = typeof AgentTasksLiveEvent.Type;

export const AgentTaskCompletionInput = Schema.Struct({
  kind: AgentTaskCompletionKind,
  id: Text.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
});
export type AgentTaskCompletionInput = typeof AgentTaskCompletionInput.Type;

export const AgentTaskCompletionResult = Schema.Struct({
  kind: AgentTaskCompletionKind,
  id: Text,
  completedAt: NullableText,
  reopenedAt: NullableText,
});
export type AgentTaskCompletionResult = typeof AgentTaskCompletionResult.Type;

export class AgentTasksError extends Schema.TaggedError<AgentTasksError>()("AgentTasksError", {
  reason: Schema.Literals(["storage"]),
}) {
  override get message() {
    return `Agent tasks: ${this.reason.replaceAll("_", " ")}.`;
  }
}
