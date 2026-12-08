import * as Schema from "effect/Schema";
import { OrchestrationV2ProviderFailure } from "./orchestrationV2.ts";

/**
 * A schedule's or goal's past runs, read from the conversation messages each run sent (they carry
 * the scheduled task's id) and the provider run that answered them. No new records are kept.
 */

export const SCHEDULED_TASK_RUNS_LIMIT = 20;

export const ScheduledTaskRunRecordStatus = Schema.Literals([
  /** Sent, but no provider run has picked it up yet. */
  "queued",
  "running",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);
export type ScheduledTaskRunRecordStatus = typeof ScheduledTaskRunRecordStatus.Type;

export const ScheduledTaskRunRecord = Schema.Struct({
  /** The message the run sent; stable. */
  id: Schema.String,
  threadId: Schema.String,
  threadTitle: Schema.NullOr(Schema.String),
  status: ScheduledTaskRunRecordStatus,
  startedAt: Schema.String,
  completedAt: Schema.NullOr(Schema.String),
  /** Null while it runs or when the provider never finished it. */
  durationMs: Schema.NullOr(Schema.Int),
  failure: Schema.optional(Schema.NullOr(OrchestrationV2ProviderFailure)),
  providerInstanceId: Schema.optional(Schema.NullOr(Schema.String)),
  hasToolActivity: Schema.optional(Schema.Boolean),
});
export type ScheduledTaskRunRecord = typeof ScheduledTaskRunRecord.Type;

export const ScheduledTaskRunsInput = Schema.Struct({
  taskId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
});
export type ScheduledTaskRunsInput = typeof ScheduledTaskRunsInput.Type;

export const ScheduledTaskRunsResult = Schema.Struct({
  runs: Schema.Array(ScheduledTaskRunRecord),
});
export type ScheduledTaskRunsResult = typeof ScheduledTaskRunsResult.Type;

export class ScheduledTaskRunsError extends Schema.TaggedError<ScheduledTaskRunsError>()(
  "ScheduledTaskRunsError",
  { reason: Schema.Literals(["storage"]) },
) {
  override get message() {
    return "Scheduled task runs could not be read.";
  }
}
