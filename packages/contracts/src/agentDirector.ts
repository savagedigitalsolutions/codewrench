import * as Schema from "effect/Schema";
import { IsoDateTime, ProjectId, ScheduledTaskId, ThreadId } from "./baseSchemas.ts";

export const DirectorConfig = Schema.Struct({
  enabled: Schema.Boolean,
  agentId: Schema.NullOr(Schema.String),
  excludedProjectIds: Schema.Array(ProjectId),
  maxRunsPerDay: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
});
export type DirectorConfig = typeof DirectorConfig.Type;
export const DirectorResponsibility = Schema.Struct({
  taskId: ScheduledTaskId,
  workerThreadId: ThreadId,
  paused: Schema.Boolean,
  nextCheckAt: Schema.optional(Schema.NullOr(Schema.String)),
});
export type DirectorResponsibility = typeof DirectorResponsibility.Type;
export const DirectorReport = Schema.Struct({
  state: Schema.Literals([
    "waiting_on_us",
    "waiting_on_correspondent",
    "owner_decision",
    "resolved",
    "unavailable",
    "uncertain",
  ]),
  summary: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  evidence: Schema.Array(
    Schema.Struct({
      source: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
      observedAt: IsoDateTime,
      detail: Schema.String.check(Schema.isMaxLength(4000)),
    }),
  ).check(Schema.isMaxLength(20)),
});
export type DirectorReport = typeof DirectorReport.Type;
export const DirectorRun = Schema.Struct({
  id: Schema.String,
  taskId: ScheduledTaskId,
  workerThreadId: ThreadId,
  messageId: Schema.String,
  runId: Schema.NullOr(Schema.String),
  status: Schema.Literals(["claimed", "dispatched", "completed", "uncertain"]),
  createdAt: Schema.String,
  detail: Schema.NullOr(Schema.String),
  report: Schema.optional(Schema.NullOr(DirectorReport)),
});
export type DirectorRun = typeof DirectorRun.Type;
export const DirectorSnapshot = Schema.Struct({
  revision: Schema.Int,
  config: DirectorConfig,
  responsibilities: Schema.Array(DirectorResponsibility),
  runs: Schema.Array(DirectorRun),
});
export type DirectorSnapshot = typeof DirectorSnapshot.Type;
export const DirectorConfigureInput = Schema.Struct({
  expectedRevision: Schema.Int,
  config: DirectorConfig,
});
export const DirectorAdoptInput = Schema.Struct({
  expectedRevision: Schema.Int,
  taskId: ScheduledTaskId,
  paused: Schema.Boolean,
  release: Schema.optional(Schema.Boolean),
});
export const DirectorReconcileInput = Schema.Struct({
  id: Schema.String,
  note: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
});
export class DirectorError extends Schema.TaggedError<DirectorError>()("DirectorError", {
  reason: Schema.Literals(["conflict", "storage", "invalid_agent", "invalid_task", "active_run"]),
}) {
  override get message() {
    return `Director: ${this.reason.replaceAll("_", " ")}.`;
  }
}
/** Worker conversations remain inspectable by id but never compete with owner conversations. */
export const isDirectorWorkerThread = (id: string): boolean => id.startsWith("director-worker:");
/**
 * A goal wake's own thread: a worker-style thread (kept out of lists) that belongs to an agent and
 * speaks for it, so a department owner can use the board and ask another agent from its wake.
 */
export const isDirectorWakeThread = (id: string): boolean => id.startsWith("director-worker:wake:");
/** Background planner conversations for the Director; separate from the owner's interactive chat. */
export const isDirectorPlannerThread = (id: string): boolean => id.startsWith("director-planner:");
