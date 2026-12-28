import * as Schema from "effect/Schema";

import {
  CommandId,
  IsoDateTime,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { DirectorJobKind } from "./directorBoard.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "./orchestrationV2.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

/** 24-hour "HH:MM" wall-clock time. Mirrors `parseTimeOfDay` on the server. */
export const ScheduledTaskTimeOfDay = TrimmedNonEmptyString.check(
  Schema.isPattern(/^([01]?\d|2[0-3]):([0-5]\d)$/),
).annotate({ description: "Local wall-clock time in 24-hour HH:MM form, such as 09:30." });

export const ScheduledTaskWeekday = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 6 }),
).annotate({
  description: "Weekday number where 0 is Sunday and 6 is Saturday.",
});

export const MIN_SCHEDULED_TASK_INTERVAL_MS = 60_000;

const ScheduledTaskIntervalMs = Schema.Int.check(Schema.isGreaterThan(0)).annotate({
  description: "Positive interval in milliseconds.",
});

const ScheduledTaskIntervalSchedule = Schema.Struct({
  type: Schema.Literal("interval").annotate({
    description: "Select interval scheduling.",
  }),
  everyMs: ScheduledTaskIntervalMs,
}).annotate({
  description: "Run repeatedly after a fixed number of milliseconds.",
});

const ScheduledTaskFixedTimeSchedule = Schema.Struct({
  type: Schema.Literal("fixed_time").annotate({
    description: "Select a fixed local wall-clock time.",
  }),
  timeOfDay: ScheduledTaskTimeOfDay,
  weekdays: Schema.optional(
    Schema.Array(ScheduledTaskWeekday).annotate({
      description: "Optional weekdays; omit to run every day.",
    }),
  ),
}).annotate({
  description: "Run at a fixed local wall-clock time on selected weekdays.",
});

/**
 * Read model for persisted schedules. Keep accepting legacy sub-minute rows so
 * users can list, disable, edit, or delete them after the write minimum changes.
 */
export const ScheduledTaskSchedule = Schema.Union([
  ScheduledTaskIntervalSchedule,
  ScheduledTaskFixedTimeSchedule,
]).annotate({
  description:
    "Structured recurring schedule. Pass an object with type 'interval' or 'fixed_time'.",
});
export type ScheduledTaskSchedule = typeof ScheduledTaskSchedule.Type;

/** Mutation model: newly created or updated interval schedules run at most once per minute. */
export const ScheduledTaskUpsertSchedule = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("interval").annotate({
      description: "Select interval scheduling.",
    }),
    everyMs: ScheduledTaskIntervalMs.check(
      Schema.isGreaterThanOrEqualTo(MIN_SCHEDULED_TASK_INTERVAL_MS),
    ).annotate({
      description: "Interval in milliseconds, with a minimum of 60000 (one minute).",
    }),
  }).annotate({
    description: "Run repeatedly after a fixed number of milliseconds.",
  }),
  ScheduledTaskFixedTimeSchedule,
]).annotate({
  description: "Writable recurring schedule. Pass an object with type 'interval' or 'fixed_time'.",
});
export type ScheduledTaskUpsertSchedule = typeof ScheduledTaskUpsertSchedule.Type;

/** A complete read-only snapshot feed; credentials remain in the server environment. */
export const ScheduledEmailPrecheck = Schema.Struct({
  endpoint: TrimmedNonEmptyString,
  bearerTokenEnv: Schema.optional(TrimmedNonEmptyString),
  scopes: Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(1)),
});
export type ScheduledEmailPrecheck = typeof ScheduledEmailPrecheck.Type;

export const ScheduledEmailCase = Schema.Struct({
  id: TrimmedNonEmptyString,
  scope: TrimmedNonEmptyString,
  revision: TrimmedNonEmptyString,
  state: Schema.Literals(["actionable", "waiting", "resolved", "uncertain"]),
  dueAt: Schema.NullOr(IsoDateTime),
});
export type ScheduledEmailCase = typeof ScheduledEmailCase.Type;

export const ScheduledTaskAuditorStandIn = Schema.Struct({
  instanceId: TrimmedNonEmptyString,
  model: TrimmedNonEmptyString,
});
export type ScheduledTaskAuditorStandIn = typeof ScheduledTaskAuditorStandIn.Type;

export const ScheduledTaskRunThreadOrigin = Schema.Struct({
  /** Remembered thread id this origin metadata applies to. */
  threadId: TrimmedNonEmptyString,
  /** Resolved primary account (configured or Model Guide) when the thread was chosen. */
  primaryInstanceId: TrimmedNonEmptyString,
  /**
   * True when an off-primary thread was chosen as a failover because the primary account was
   * unavailable (refused, quota-blocked, or at its floor), rather than as a discretionary
   * automatic-routing sibling choice while the primary was healthy.
   */
  failover: Schema.Boolean,
});
export type ScheduledTaskRunThreadOrigin = typeof ScheduledTaskRunThreadOrigin.Type;

export const ScheduledTaskExecution = Schema.Struct({
  messageId: Schema.NullOr(Schema.String),
  failureClass: Schema.optional(Schema.NullOr(Schema.String)),
  quotaProviderId: Schema.optional(Schema.NullOr(Schema.String)),
  checkedAt: Schema.NullOr(IsoDateTime),
  checkpoint: Schema.NullOr(Schema.String),
  outstanding: Schema.Array(ScheduledEmailCase),
  retryCount: Schema.Int,
  /** Slots in a row whose run failed. The scheduler switches the schedule off at its limit. */
  failedSlots: Schema.optional(Schema.Int),
  /**
   * The message of a department wake that ended without success and that its own conversation
   * may still resume. The next wake waits for it to end and archives it first.
   */
  lastWakeMessageId: Schema.optional(Schema.String),
  /**
   * When the next wake first waited for that wake to end. A full slot later, each slot it still
   * waits counts as failed. Switching the schedule back on clears it.
   */
  lastWakeWaitSince: Schema.optional(IsoDateTime),
  /**
   * Stand-in account and model stamped at claim time when the scheduler explicitly routed a fresh
   * `org:system-auditor` wake onto its declared stand-in. Absent on primary wakes.
   */
  auditorStandIn: Schema.optional(ScheduledTaskAuditorStandIn),
  /**
   * Origin metadata for the remembered `run_thread_id` of an unbound non-goal schedule: records
   * the resolved primary account when that thread was chosen and whether it was a failover so
   * account changes (schedule edit or Model Guide update) and primary recovery are respected.
   */
  runThreadOrigin: Schema.optional(ScheduledTaskRunThreadOrigin),
  nextEligibleAt: Schema.NullOr(IsoDateTime),
  reason: Schema.NullOr(Schema.String),
});
export type ScheduledTaskExecution = typeof ScheduledTaskExecution.Type;

export const ScheduledTaskRunStatus = Schema.Literals([
  "never",
  "running",
  "succeeded",
  "failed",
  "skipped",
  "blocked",
  "waiting",
]);
export type ScheduledTaskRunStatus = typeof ScheduledTaskRunStatus.Type;

export const ScheduledTask = Schema.Struct({
  id: ScheduledTaskId,
  title: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  schedule: ScheduledTaskSchedule,
  projectId: ProjectId,
  threadId: Schema.NullOr(ThreadId),
  /** Last conversation recorded for an unbound schedule. Older servers omit this. */
  runThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  modelSelection: ModelSelection,
  /** Optional Model Guide job kind resolved live on fresh runs so guide updates propagate automatically. */
  jobKind: Schema.optional(Schema.NullOr(DirectorJobKind)),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  nextRunAt: Schema.NullOr(IsoDateTime),
  lastRunAt: Schema.NullOr(IsoDateTime),
  lastRunStatus: ScheduledTaskRunStatus,
  lastRunError: Schema.NullOr(Schema.String),
  precheck: Schema.optional(Schema.NullOr(ScheduledEmailPrecheck)),
  execution: Schema.optional(ScheduledTaskExecution),
  runCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type ScheduledTask = typeof ScheduledTask.Type;

export const ScheduledTaskListInput = Schema.Struct({});
export type ScheduledTaskListInput = typeof ScheduledTaskListInput.Type;

export const ScheduledTaskListResult = Schema.Struct({
  tasks: Schema.Array(ScheduledTask),
});
export type ScheduledTaskListResult = typeof ScheduledTaskListResult.Type;

export const ScheduledTaskUpsertInput = Schema.Struct({
  id: Schema.optional(ScheduledTaskId),
  precheck: Schema.optional(Schema.NullOr(ScheduledEmailPrecheck)),
  requireExisting: Schema.optional(Schema.Boolean).annotate({
    description: "Reject the save if the task no longer exists, for edits from a client form.",
  }),
  commandId: Schema.optional(CommandId),
  title: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  schedule: ScheduledTaskUpsertSchedule,
  projectId: ProjectId,
  threadId: Schema.optional(Schema.NullOr(ThreadId)),
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  modelSelection: ModelSelection,
  jobKind: Schema.optional(Schema.NullOr(DirectorJobKind)),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  createdBy: Schema.optional(OrchestrationV2Actor),
  creationSource: Schema.optional(OrchestrationV2CreationSource),
});
export type ScheduledTaskUpsertInput = typeof ScheduledTaskUpsertInput.Type;

/** Partial update that flips only the enabled flag — never overwrites other fields. */
export const ScheduledTaskSetEnabledInput = Schema.Struct({
  id: ScheduledTaskId,
  enabled: Schema.Boolean,
});
export type ScheduledTaskSetEnabledInput = typeof ScheduledTaskSetEnabledInput.Type;

export const ScheduledTaskDeleteInput = Schema.Struct({
  id: ScheduledTaskId,
});
export type ScheduledTaskDeleteInput = typeof ScheduledTaskDeleteInput.Type;

export const ScheduledTaskRunNowInput = Schema.Struct({
  id: ScheduledTaskId,
});
export type ScheduledTaskRunNowInput = typeof ScheduledTaskRunNowInput.Type;

export const ScheduledTaskMutationResult = Schema.Struct({
  task: ScheduledTask,
});
export type ScheduledTaskMutationResult = typeof ScheduledTaskMutationResult.Type;

export const ScheduledTaskDeleteResult = Schema.Struct({
  id: ScheduledTaskId,
});
export type ScheduledTaskDeleteResult = typeof ScheduledTaskDeleteResult.Type;

export const DEPARTMENT_CAPACITY_WAIT =
  "Waiting for a verified department subscription with available capacity.";
export const USAGE_READING_WAIT_PREFIX = "Waiting for a usage reading from";
export const LOCAL_MODEL_WAIT = "Finance requires an available, verified local model.";

/**
 * True when a scheduled task's wait reason is a subscription capacity wait (department capacity
 * or waiting for a usage reading). Explicitly excludes Finance and Admin's local model wait so
 * ops alerts never fire on local-model waits.
 */
export function isCapacityWaitReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  return reason === DEPARTMENT_CAPACITY_WAIT || reason.startsWith(USAGE_READING_WAIT_PREFIX);
}

export function isScheduledTaskWaitingForCapacity(
  task: Pick<ScheduledTask, "lastRunStatus" | "execution">,
): boolean {
  if (task.lastRunStatus !== "waiting") return false;
  if (task.execution?.reason === LOCAL_MODEL_WAIT) return false;
  return (
    task.execution?.failureClass === "usage_limit" ||
    (task.execution?.quotaProviderId ?? null) !== null ||
    isCapacityWaitReason(task.execution?.reason)
  );
}

const EASTERN_DATE_TIME_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

const EASTERN_TIME_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

const EASTERN_DAY_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Formats an ISO timestamp in Eastern Time (`America/New_York`), always including `EST`/`EDT`. */
function formatScheduledTaskEasternTime(iso: string, nowMs?: number): string | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  if (
    nowMs !== undefined &&
    Number.isFinite(nowMs) &&
    EASTERN_DAY_FORMAT.format(ms) === EASTERN_DAY_FORMAT.format(nowMs)
  ) {
    return EASTERN_TIME_FORMAT.format(ms);
  }
  return EASTERN_DATE_TIME_FORMAT.format(ms);
}

export interface ScheduledTaskRunNowOutcome {
  readonly waitingForCapacity: boolean;
  readonly waitingUntil: IsoDateTime | null;
  readonly message: string;
}

/**
 * Single source of truth for the human-facing outcome of "Run Now" across RPC, MCP
 * (`run_scheduled_task_now`), and web/mobile UI. Any time shown to a person is Eastern Time.
 */
export function describeScheduledTaskRunNow(
  task: Pick<ScheduledTask, "lastRunStatus" | "execution"> & {
    readonly lastRunError?: string | null;
  },
  nowMs?: number,
): ScheduledTaskRunNowOutcome {
  if (isScheduledTaskWaitingForCapacity(task)) {
    const until = task.execution?.nextEligibleAt ?? null;
    const formatted = until ? formatScheduledTaskEasternTime(until, nowMs) : null;
    return {
      waitingForCapacity: true,
      waitingUntil: formatted !== null ? until : null,
      message:
        formatted !== null
          ? `Waiting for capacity until ${formatted}. The run will start automatically once capacity is available.`
          : "Waiting for capacity (reset time unknown). The run will start automatically once capacity is available.",
    };
  }
  if (task.lastRunStatus === "waiting" && task.execution?.reason === LOCAL_MODEL_WAIT) {
    return {
      waitingForCapacity: false,
      waitingUntil: null,
      message:
        "Waiting for an available, verified local model. The run will start automatically once one is ready.",
    };
  }
  if (task.lastRunStatus === "waiting") {
    const until = task.execution?.nextEligibleAt ?? null;
    const formatted = until ? formatScheduledTaskEasternTime(until, nowMs) : null;
    return {
      waitingForCapacity: false,
      waitingUntil: formatted !== null ? until : null,
      message: formatted !== null ? `Waiting to retry until ${formatted}.` : "Waiting to retry.",
    };
  }
  if (task.lastRunStatus === "failed") {
    const detail = task.lastRunError?.trim();
    return {
      waitingForCapacity: false,
      waitingUntil: null,
      message: detail ? `Run failed: ${detail}` : "Run failed.",
    };
  }
  if (task.lastRunStatus === "skipped") {
    const detail = task.execution?.reason?.trim();
    return {
      waitingForCapacity: false,
      waitingUntil: null,
      message: detail ? `Run skipped: ${detail}` : "Run skipped.",
    };
  }
  if (task.lastRunStatus === "blocked") {
    const detail = task.execution?.reason?.trim();
    return {
      waitingForCapacity: false,
      waitingUntil: null,
      message: detail ? `Run blocked: ${detail}` : "Run blocked.",
    };
  }
  if (task.lastRunStatus === "never") {
    return {
      waitingForCapacity: false,
      waitingUntil: null,
      message: "Not started.",
    };
  }
  return {
    waitingForCapacity: false,
    waitingUntil: null,
    message: "Started. The result shows here when it finishes.",
  };
}

export const ScheduledTaskRunNowResult = Schema.Struct({
  task: ScheduledTask,
  waitingForCapacity: Schema.optional(Schema.Boolean),
  waitingUntil: Schema.optional(Schema.NullOr(IsoDateTime)),
  message: Schema.optional(Schema.String),
});
export type ScheduledTaskRunNowResult = typeof ScheduledTaskRunNowResult.Type;

export class ScheduledTaskError extends Schema.TaggedError<ScheduledTaskError>()(
  "ScheduledTaskError",
  {
    message: Schema.String,
    taskId: Schema.optional(ScheduledTaskId),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/**
 * The morning brief's built-in task: one per server, created and paused by the server from the
 * `agentBrief` setting. A fixed id keeps the setting and the task in step with no lookup.
 */
export const AGENT_BRIEF_TASK_ID = ScheduledTaskId.make("agent-brief");
