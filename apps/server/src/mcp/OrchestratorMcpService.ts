import { taskPrompt, quietCandidate, taskHealth, lostStart } from "./DelegationHealth.ts";
import type {
  OrchestratorMcpThreadPublishInput,
  OrchestratorMcpThreadPublishResult,
} from "@t3tools/contracts";
import { delegatedTaskIdentity } from "../orchestration-v2/IdAllocator.ts";
import {
  agentGoalTaskId,
  agentToolGroupSwitchedOffMessage,
  type AutoPilotAccount,
  CommandId,
  type DirectorJobKind,
  type RunId,
  goalIdFromTaskId,
  isDirectorWakeThread,
  isDirectorWorkerThread,
  isProviderAvailable,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  OrchestratorMcpFailure,
  type OrgModelGuide,
  type OrchestratorMcpCapabilitiesInput,
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpCreateThreadsInput,
  type OrchestratorMcpCreateThreadsResult,
  type OrchestratorMcpCreatedThread,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpDelegateTaskWorkspace,
  type OrchestratorMcpExecutorStatusResult,
  type OrchestratorMcpExecutorStepInput,
  type OrchestratorMcpExecutorStepResult,
  type OrchestratorMcpExecutorStepStatus,
  type OrchestratorMcpInteractionMode,
  type OrchestratorMcpDeleteScheduledTaskInput,
  type OrchestratorMcpDeleteScheduledTaskResult,
  type OrchestratorMcpListScheduledTasksResult,
  type OrchestratorMcpRuntimeMode,
  type OrchestratorMcpScheduledTask,
  type OrchestratorMcpScheduleTaskInput,
  type OrchestratorMcpScheduleTaskResult,
  type OrchestratorMcpTarget,
  type OrchestratorMcpTaskCancelInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpUpdateScheduledTaskInput,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadInterruptInput,
  type OrchestratorMcpThreadInterruptResult,
  type OrchestratorMcpThreadListInput,
  type OrchestratorMcpThreadListItem,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestratorMcpThreadWaitInput,
  type OrchestratorMcpThreadWaitResult,
  type ProviderInstanceConfig,
  type ProviderInteractionMode,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type RuntimeMode,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  type ServerProvider,
  type ServerProviderModel,
  ThreadId,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { isClaudeAccount, isClaudeOnlyLane } from "../director/ClaudeOnlyLanes.ts";
import * as DelegatedWorkspace from "../orchestration-v2/DelegatedWorkspaceService.ts";
import {
  buildExecutorStepPrompt,
  buildExecutorThreadTitle,
  findWarmExecutorSubagent,
  isExecutorChildThread,
  parseExecutorOutcome,
  resolveEffectivePlannerExecutor,
} from "../orchestration-v2/PlannerExecutor.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  subagentResultForRun,
  delegatedTaskProgress,
} from "../orchestration-v2/SubagentProjection.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import { findDuplicateScheduledTask } from "../scheduledTasks/scheduledTaskDedup.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import {
  capabilityDeniedMessage,
  holdsOrchestration,
  isSwitchedOff,
  type McpInvocationScope,
} from "./McpInvocationContext.ts";
import { expectCoordinatorReport } from "../project/CoordinatorReports.ts";
import * as AgentThreadReach from "./agentThreadReach.ts";
import * as ModelGuide from "../director/ModelGuide.ts";
import { accountSettings } from "../routing/autoPilot.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RoutingService from "../routing/RoutingService.ts";

const DEFAULT_WAIT_TIMEOUT_MS = 10 * 60 * 1_000;
const MAX_WAIT_TIMEOUT_MS = 60 * 60 * 1_000;
const TASK_POLL_INTERVAL_MS = 50;
const DEFAULT_THREAD_LIST_LIMIT = 50;
const DEFAULT_THREAD_READ_LIMIT = 50;
const LATEST_THREAD_READ_LIMIT = 8;
const LATEST_THREAD_ITEM_MAX_CHARS = 1_500;
const DEFAULT_THREAD_RUN_LIMIT = 10;
const DEFAULT_THREAD_ITEM_MAX_CHARS = 20_000;

interface ResolvedTarget {
  readonly modelSelection: ModelSelection;
}

type TerminalTaskStatus = Extract<
  OrchestratorMcpDelegateTaskResult["status"],
  "completed" | "failed" | "cancelled" | "interrupted"
>;

export interface OrchestratorMcpServiceShape {
  readonly publishToThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadPublishInput,
  ) => Effect.Effect<OrchestratorMcpThreadPublishResult, OrchestratorMcpFailure>;
  readonly capabilities: (
    scope: McpInvocationScope,
    input?: OrchestratorMcpCapabilitiesInput,
  ) => Effect.Effect<OrchestratorMcpCapabilitiesResult, OrchestratorMcpFailure>;
  readonly delegateTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDelegateTaskInput,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly executorStep: (
    scope: McpInvocationScope,
    input: OrchestratorMcpExecutorStepInput,
  ) => Effect.Effect<OrchestratorMcpExecutorStepResult, OrchestratorMcpFailure>;
  readonly executorStatus: (
    scope: McpInvocationScope,
  ) => Effect.Effect<OrchestratorMcpExecutorStatusResult, OrchestratorMcpFailure>;
  readonly taskStatus: (
    scope: McpInvocationScope,
    taskId: NodeId,
  ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  readonly cancelTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpTaskCancelInput,
  ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
  readonly createThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpCreateThreadsInput,
  ) => Effect.Effect<OrchestratorMcpCreateThreadsResult, OrchestratorMcpFailure>;
  readonly scheduleTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpScheduleTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly listScheduledTasks: (
    scope: McpInvocationScope,
  ) => Effect.Effect<OrchestratorMcpListScheduledTasksResult, OrchestratorMcpFailure>;
  readonly updateScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpUpdateScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpScheduleTaskResult, OrchestratorMcpFailure>;
  readonly deleteScheduledTask: (
    scope: McpInvocationScope,
    input: OrchestratorMcpDeleteScheduledTaskInput,
  ) => Effect.Effect<OrchestratorMcpDeleteScheduledTaskResult, OrchestratorMcpFailure>;
  readonly listThreads: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadListInput,
  ) => Effect.Effect<OrchestratorMcpThreadListResult, OrchestratorMcpFailure>;
  readonly readThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadReadInput,
  ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
  readonly sendToThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadSendInput,
  ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
  readonly waitForThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadWaitInput,
  ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
  readonly interruptThread: (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadInterruptInput,
  ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
}

export class OrchestratorMcpService extends Context.Service<
  OrchestratorMcpService,
  OrchestratorMcpServiceShape
>()("t3/mcp/OrchestratorMcpService") {}

const isThreadManagementError = Schema.is(ThreadManagementService.ThreadManagementError);

function failure(code: OrchestratorMcpFailure["code"], message: string): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({ code, message });
}

function threadManagementFailure(error: unknown): OrchestratorMcpFailure {
  if (!isThreadManagementError(error)) return failure("orchestration_error", errorMessage(error));
  switch (error._tag) {
    case "ThreadManagementThreadNotFoundError":
      return failure("thread_not_found", error.message);
    case "ThreadManagementRunNotFoundError":
      return failure("run_not_found", error.message);
    case "ThreadManagementThreadArchivedError":
    case "ThreadManagementNoSteerableRunError":
      return failure("thread_not_sendable", error.message);
    case "ThreadManagementThreadNotInterruptibleError":
      return failure("thread_not_interruptible", error.message);
    case "ThreadManagementProjectionLoadError":
    case "ThreadManagementProjectThreadsListError":
    case "ThreadManagementDurableRunProjectionError":
      return failure("orchestration_error", error.message);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Workspace strategy for a scheduled task created/updated over MCP: bound runs
 * post into the existing thread (the strategy is unused, keep root); unbound
 * runs launch a fresh worktree per run.
 */
function scheduledTaskWorkspaceStrategy(
  boundToThread: boolean,
): ScheduledTask["workspaceStrategy"] {
  return boundToThread
    ? { type: "root" }
    : { type: "worktree", baseRef: "main", startFromOrigin: true };
}

function scheduledTaskSummary(task: ScheduledTask): OrchestratorMcpScheduledTask {
  return {
    scheduledTaskId: task.id,
    ...(task.jobKind === undefined ? {} : { jobKind: task.jobKind }),
    ...(task.precheck === undefined ? {} : { precheck: task.precheck }),
    ...(task.execution === undefined ? {} : { execution: task.execution }),
    title: task.title,
    prompt: task.prompt,
    enabled: task.enabled,
    projectId: task.projectId,
    boundThreadId: task.threadId,
    schedule: task.schedule,
    nextRunAt: task.nextRunAt,
    lastRunStatus: task.lastRunStatus,
  };
}

function providerConstraints(
  provider: ServerProvider | undefined,
  supportsOrchestrationV2: boolean,
): ReadonlyArray<string> {
  const constraints: Array<string> = [];
  if (!supportsOrchestrationV2) {
    constraints.push("No V2 provider adapter is registered.");
  }
  if (provider === undefined) return constraints;
  if (!provider.enabled) constraints.push("Provider instance is disabled.");
  if (!provider.installed) constraints.push("Provider executable is not installed.");
  if (!isProviderAvailable(provider)) {
    constraints.push(provider.unavailableReason ?? "Provider driver is unavailable.");
  }
  if (provider.status === "error" || provider.status === "disabled") {
    constraints.push(provider.message ?? `Provider status is ${provider.status}.`);
  }
  if (provider.auth.status === "unauthenticated") {
    constraints.push("Provider is not authenticated.");
  }
  return constraints;
}

/**
 * Checks requested option selections for duplicates and, when the model
 * advertises option descriptors, against those descriptors. Models without
 * descriptors skip the descriptor checks (mirroring how model slugs are only
 * validated when the provider advertises models), but duplicate ids always
 * fail: downstream consumers disagree on whether the first or last value of
 * a duplicated id wins.
 */
const SCHEDULED_TASK_DEFAULT_MODEL = "claude-sonnet-5-5";
const SCHEDULED_TASK_DEFAULT_EFFORT = "medium";
const SCHEDULED_TASK_DEFAULT_JOB_KIND: DirectorJobKind = "sweep";

function isUsableScheduledProvider(
  provider: ServerProvider | undefined,
  capableInstanceIds: ReadonlySet<string>,
  providerInstances?: Readonly<Record<string, ProviderInstanceConfig>> | undefined,
): provider is ServerProvider {
  if (provider === undefined) return false;
  const instance = providerInstances?.[provider.instanceId];
  if (instance?.removed === true || instance?.enabled === false) return false;
  return providerConstraints(provider, capableInstanceIds.has(provider.instanceId)).length === 0;
}

function isAutoPilotScheduledProvider(
  provider: ServerProvider,
  providerInstances?: Readonly<Record<string, ProviderInstanceConfig>> | undefined,
  autoPilotAccounts?: Readonly<Record<string, AutoPilotAccount>> | undefined,
): boolean {
  return accountSettings(
    provider,
    providerInstances?.[provider.instanceId],
    autoPilotAccounts?.[provider.instanceId],
  ).use;
}

function resolveGuideScheduledSelection(input: {
  readonly modelGuide: OrgModelGuide | null | undefined;
  readonly jobKind: DirectorJobKind | null | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly capableInstanceIds: ReadonlySet<string>;
  readonly providerInstances?: Readonly<Record<string, ProviderInstanceConfig>> | undefined;
}): ModelSelection | null {
  if (input.modelGuide == null || input.jobKind == null) return null;
  const pick = ModelGuide.resolveItemModel({
    guide: input.modelGuide,
    jobKind: input.jobKind,
    pinned: null,
  });
  if (pick === null) return null;
  const candidates = [
    ModelGuide.withGuideEffort(input.modelGuide, pick.selection),
    ...(pick.fallback === null
      ? []
      : [ModelGuide.withGuideEffort(input.modelGuide, pick.fallback)]),
  ];
  for (const candidate of candidates) {
    const provider = input.providers.find((entry) => entry.instanceId === candidate.instanceId);
    if (!isUsableScheduledProvider(provider, input.capableInstanceIds, input.providerInstances)) {
      continue;
    }
    if (
      provider.models.length === 0 ||
      provider.models.some((model) => model.slug === candidate.model)
    ) {
      return candidate;
    }
  }
  return null;
}

function claudeSonnetSelection(provider: ServerProvider): ModelSelection | null {
  const model = provider.models.find((entry) => entry.slug === SCHEDULED_TASK_DEFAULT_MODEL);
  if (model === undefined) return null;
  const effort: ProviderOptionSelection = { id: "effort", value: SCHEDULED_TASK_DEFAULT_EFFORT };
  const descriptors = model.capabilities?.optionDescriptors;
  // Only an advertised effort with a medium choice is set; without descriptors nothing is.
  return descriptors?.some((descriptor) => descriptor.id === effort.id) === true &&
    invalidOptionSelections([effort], descriptors).length === 0
    ? { instanceId: provider.instanceId, model: model.slug, options: [effort] }
    : { instanceId: provider.instanceId, model: model.slug };
}

function fallbackProviderSelection(
  provider: ServerProvider,
  modelGuide?: OrgModelGuide | null | undefined,
): ModelSelection | null {
  const model =
    provider.models.find((entry) => entry.isDefault === true && entry.isLegacy !== true) ??
    provider.models.find((entry) => entry.isLegacy !== true) ??
    provider.models[0];
  if (model === undefined) return null;
  return ModelGuide.withGuideEffort(modelGuide ?? null, {
    instanceId: provider.instanceId,
    model: model.slug,
  });
}

/**
 * The model a new scheduled task runs on when the caller names no `target`:
 * 1. When an org Model Guide and `jobKind` are available, use the guide's usable pick (or fallback)
 *    so fresh schedules align with the live Model Guide from creation.
 * 2. Respect Auto-Pilot account enablement (`autoPilotAccounts`) and provider availability so
 *    retired or disabled accounts (such as retired `claudeAgent`) are never selected by default.
 * 3. When the caller is on an active Auto-Pilot-enabled `claudeAgent` account, downgrade Fable/Opus
 *    to Claude Sonnet 5.5 at medium effort; when the caller is on another active provider, keep the
 *    caller's selection rather than cross-provider pinning to `claudeAgent`.
 * 4. When the caller's own provider is retired, disabled, or excluded from Auto-Pilot, fall back to
 *    the Model Guide's default routine pick, another active `claudeAgent` account (for Claude
 *    callers), or the first active Auto-Pilot-enabled provider.
 */
export function defaultScheduledTaskSelection(input: {
  readonly parentSelection: ModelSelection;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly capableInstanceIds: ReadonlySet<string>;
  readonly autoPilotAccounts?: Readonly<Record<string, AutoPilotAccount>> | undefined;
  readonly providerInstances?: Readonly<Record<string, ProviderInstanceConfig>> | undefined;
  readonly modelGuide?: OrgModelGuide | null | undefined;
  readonly jobKind?: DirectorJobKind | null | undefined;
}): ModelSelection {
  const guideSelection = resolveGuideScheduledSelection({
    modelGuide: input.modelGuide,
    jobKind: input.jobKind,
    providers: input.providers,
    capableInstanceIds: input.capableInstanceIds,
    providerInstances: input.providerInstances,
  });
  if (guideSelection !== null) return guideSelection;

  const activeProviders = input.providers.filter(
    (provider) =>
      isUsableScheduledProvider(provider, input.capableInstanceIds, input.providerInstances) &&
      isAutoPilotScheduledProvider(provider, input.providerInstances, input.autoPilotAccounts),
  );
  const parentProvider = input.providers.find(
    (provider) => provider.instanceId === input.parentSelection.instanceId,
  );
  const activeParent = activeProviders.find(
    (provider) => provider.instanceId === input.parentSelection.instanceId,
  );

  if (activeParent !== undefined) {
    if (activeParent.driver === "claudeAgent") {
      return claudeSonnetSelection(activeParent) ?? input.parentSelection;
    }
    return input.parentSelection;
  }

  // Caller's provider is retired, disabled, or excluded from Auto-Pilot.
  if (input.modelGuide != null) {
    const defaultGuideSelection = resolveGuideScheduledSelection({
      modelGuide: input.modelGuide,
      jobKind: SCHEDULED_TASK_DEFAULT_JOB_KIND,
      providers: input.providers,
      capableInstanceIds: input.capableInstanceIds,
      providerInstances: input.providerInstances,
    });
    if (defaultGuideSelection !== null) return defaultGuideSelection;
  }

  if (parentProvider?.driver === "claudeAgent") {
    for (const candidate of activeProviders) {
      if (candidate.driver !== "claudeAgent") continue;
      const sonnet = claudeSonnetSelection(candidate);
      if (sonnet !== null) return sonnet;
    }
  }

  for (const candidate of activeProviders) {
    const fallback = fallbackProviderSelection(candidate, input.modelGuide);
    if (fallback !== null) return fallback;
  }

  return input.parentSelection;
}

type CapabilityModel = OrchestratorMcpCapabilitiesResult["providers"][number]["models"][number];

/** One option's allowed values as "a|b*|c" with the catalog default starred. */
function optionChoices(descriptor: ProviderOptionDescriptor): string {
  if (descriptor.type === "boolean") {
    if (descriptor.currentValue === undefined) return "true|false";
    return descriptor.currentValue ? "true*|false" : "true|false*";
  }
  const fallback =
    descriptor.currentValue ?? descriptor.options.find((choice) => choice.isDefault)?.id;
  return descriptor.options
    .map((choice) => (choice.id === fallback ? `${choice.id}*` : choice.id))
    .join("|");
}

/**
 * Models as orchestrator_capabilities lists them. The summary keeps what a caller needs to pick
 * a target: current model ids, their labels when they differ, and each option's allowed values.
 * Legacy models stay valid targets but are listed by id only, and an instance that cannot run
 * child work lists none (`listModels` false). "full" is the catalog as the composer sees it.
 */
export function capabilityModels(
  models: ReadonlyArray<ServerProviderModel>,
  detail: "summary" | "full",
  listModels: boolean,
): {
  readonly models: ReadonlyArray<CapabilityModel>;
  readonly legacyModels?: ReadonlyArray<string>;
} {
  if (detail === "full") {
    return {
      models: models.map((model) => ({
        id: model.slug,
        label: model.name ?? null,
        ...(model.isLegacy === true ? { isLegacy: true } : {}),
        ...(model.capabilities?.optionDescriptors === undefined
          ? {}
          : { options: model.capabilities.optionDescriptors }),
      })),
    };
  }
  if (!listModels) return { models: [] };
  const current = models.filter((model) => model.isLegacy !== true);
  const legacy = models.filter((model) => model.isLegacy === true).map((model) => model.slug);
  return {
    models: current.map((model) => {
      const descriptors = model.capabilities?.optionDescriptors ?? [];
      return {
        id: model.slug,
        ...(model.name === model.slug ? {} : { label: model.name }),
        ...(descriptors.length === 0
          ? {}
          : {
              choices: Object.fromEntries(
                descriptors.map((descriptor) => [descriptor.id, optionChoices(descriptor)]),
              ),
            }),
      };
    }),
    ...(legacy.length === 0 ? {} : { legacyModels: legacy }),
  };
}

function invalidOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (descriptors === undefined) continue;
    const descriptor = descriptors.find((candidate) => candidate.id === selection.id);
    if (descriptor === undefined) {
      const known = descriptors.map((candidate) => candidate.id).join(", ");
      problems.push(`Unknown option ${selection.id}; supported options: ${known || "none"}.`);
      continue;
    }
    if (descriptor.type === "boolean" && typeof selection.value !== "boolean") {
      problems.push(`Option ${selection.id} expects a boolean value.`);
      continue;
    }
    if (
      descriptor.type === "select" &&
      !descriptor.options.some((choice) => choice.id === selection.value)
    ) {
      const choices = descriptor.options.map((choice) => choice.id).join(", ");
      problems.push(`Option ${selection.id} must be one of: ${choices}.`);
    }
  }
  return problems;
}

function taskStatusForRun(
  run: Pick<OrchestrationV2Run, "status"> | undefined,
): OrchestratorMcpDelegateTaskResult["status"] {
  switch (run?.status) {
    case "queued":
      return "queued";
    case "waiting":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    case "preparing":
    case "starting":
    case "running":
    case undefined:
      return "running";
  }
}

export function delegatedTaskRun(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs" | "contextTransfers">,
  task: OrchestrationV2Subagent,
): OrchestrationV2Run | undefined {
  const spawnTransfer = childProjection.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_spawn" &&
      transfer.sourceThreadId === task.threadId &&
      transfer.targetThreadId === task.childThreadId,
  );
  if (spawnTransfer === undefined) {
    // Legacy delegated-task projections predate the durable spawn transfer.
    return childProjection.runs[0];
  }
  return spawnTransfer.targetRunId === null
    ? undefined
    : childProjection.runs.find((run) => run.id === spawnTransfer.targetRunId);
}

export function hasPendingChildRuns(
  childProjection: Pick<OrchestrationV2ThreadProjection, "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
): boolean {
  return childProjection.runs.some(
    (run) =>
      !ThreadManagementService.isTerminalRunStatus(run.status) &&
      (delegatedRun === undefined || run.ordinal > delegatedRun.ordinal),
  );
}

function isTerminalTaskStatus(
  status: OrchestratorMcpDelegateTaskResult["status"],
): status is TerminalTaskStatus {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function directAppOwnedChildTask(
  parent: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
  target: Pick<OrchestrationV2ThreadProjection, "thread">,
): OrchestrationV2Subagent | undefined {
  if (
    target.thread.lineage.parentThreadId !== parent.thread.id ||
    target.thread.lineage.relationshipToParent !== "subagent"
  ) {
    return undefined;
  }
  return parent.subagents.find(
    (task) =>
      task.origin === "app_owned" &&
      task.threadId === parent.thread.id &&
      task.childThreadId === target.thread.id,
  );
}

function pageIncludesTerminalTaskResult(input: {
  readonly parent: Pick<OrchestrationV2ThreadProjection, "thread" | "contextTransfers">;
  readonly page: ReadonlyArray<OrchestrationV2ThreadProjection["visibleTurnItems"][number]>;
  readonly task: OrchestrationV2Subagent;
  readonly target: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "contextTransfers" | "messages" | "turnItems"
  >;
  readonly maxChars: number;
}): boolean {
  const transfer = input.parent.contextTransfers.find(
    (transfer) =>
      transfer.type === "subagent_result" &&
      transfer.sourceThreadId === input.target.thread.id &&
      transfer.targetThreadId === input.parent.thread.id,
  );
  if (transfer === undefined) return false;
  const run =
    transfer.sourcePoint.runId === undefined
      ? delegatedTaskRun(input.target, input.task)
      : input.target.runs.find((run) => run.id === transfer.sourcePoint.runId);
  if (run === undefined || !isTerminalTaskStatus(taskStatusForRun(run))) return false;

  const result = subagentResultForRun(input.target, run);
  if (result.messageId === null && result.turnItemId === null) return false;

  return input.page.some((row) => {
    if (row.sourceThreadId !== input.target.thread.id) return false;
    const matchesResult =
      (result.turnItemId !== null && row.sourceItemId === result.turnItemId) ||
      (result.messageId !== null &&
        row.item.type === "assistant_message" &&
        row.item.messageId === result.messageId);
    if (!matchesResult) return false;

    const text = turnItemText(row.item);
    return text !== null && text.length <= input.maxChars;
  });
}

function latestTerminalResultRun(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
  delegatedRun: OrchestrationV2Run | undefined,
): OrchestrationV2Run | undefined {
  const monitorRunIds = new Set(
    projection.messages
      .filter((message) => message.notification?.source.kind === "monitor")
      .map((message) => message.runId),
  );
  return projection.runs
    .filter(
      (run) =>
        ThreadManagementService.isTerminalRunStatus(run.status) &&
        !monitorRunIds.has(run.id) &&
        run.status !== "rolled_back" &&
        (run.id === delegatedRun?.id || run.startedAt !== null),
    )
    .toSorted((left, right) => right.ordinal - left.ordinal)[0];
}

function canExposeTaskRunResult(run: OrchestrationV2Run | undefined): run is OrchestrationV2Run {
  return (
    run !== undefined && run.status !== "rolled_back" && isTerminalTaskStatus(taskStatusForRun(run))
  );
}

function runtimeModeRank(mode: RuntimeMode): number {
  switch (mode) {
    case "approval-required":
      return 0;
    case "auto-accept-edits":
      return 1;
    case "auto":
      return 2;
    case "full-access":
      return 3;
  }
}

function interactionModeRank(mode: ProviderInteractionMode): number {
  return mode === "plan" ? 0 : 1;
}

export function resolveRuntimeMode(
  parentMode: RuntimeMode,
  requested: OrchestratorMcpRuntimeMode | undefined,
): Effect.Effect<RuntimeMode, OrchestratorMcpFailure> {
  const resolved = requested === undefined || requested === "inherit" ? parentMode : requested;
  return runtimeModeRank(resolved) > runtimeModeRank(parentMode)
    ? Effect.fail(
        failure(
          "runtime_mode_escalation_denied",
          `Child runtime mode ${resolved} is broader than parent mode ${parentMode}.`,
        ),
      )
    : Effect.succeed(resolved);
}

export function resolveInteractionMode(
  parentMode: ProviderInteractionMode,
  requested: OrchestratorMcpInteractionMode | undefined,
): Effect.Effect<ProviderInteractionMode, OrchestratorMcpFailure> {
  const resolved = requested === undefined || requested === "inherit" ? parentMode : requested;
  return interactionModeRank(resolved) > interactionModeRank(parentMode)
    ? Effect.fail(
        failure(
          "interaction_mode_escalation_denied",
          `Child interaction mode ${resolved} is broader than parent mode ${parentMode}.`,
        ),
      )
    : Effect.succeed(resolved);
}

function stablePart(value: string): string {
  return encodeURIComponent(value);
}

function stableCommandId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
  readonly index?: number;
}): CommandId {
  return CommandId.make(
    [
      "command",
      "mcp",
      stablePart(input.scope.providerSessionId),
      stablePart(input.operation),
      stablePart(input.requestKey),
      ...(input.index === undefined ? [] : [String(input.index)]),
    ].join(":"),
  );
}

function stableThreadId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): ThreadId {
  return ThreadId.make(
    [
      "thread",
      "mcp",
      stablePart(input.scope.providerSessionId),
      stablePart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

function stableMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly index: number;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      stablePart(input.scope.providerSessionId),
      stablePart(input.requestKey),
      String(input.index),
    ].join(":"),
  );
}

function stableOperationMessageId(input: {
  readonly scope: McpInvocationScope;
  readonly requestKey: string;
  readonly operation: string;
}): MessageId {
  return MessageId.make(
    [
      "message",
      "mcp",
      stablePart(input.scope.providerSessionId),
      stablePart(input.operation),
      stablePart(input.requestKey),
    ].join(":"),
  );
}

function threadTitle(input: {
  readonly parentTitle: string;
  readonly prompt: string | undefined;
  readonly title: string | undefined;
  readonly index: number;
}): string {
  const detail = input.title?.trim() || input.prompt?.trim();
  if (!detail) return `${input.parentTitle} thread ${input.index + 1}`;
  return detail.length > 80 ? `${detail.slice(0, 77)}...` : detail;
}

function threadSettlement(
  thread: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt">,
): Pick<OrchestratorMcpThreadListItem, "settled" | "settledAt"> {
  const settled = thread.settledOverride === "settled";
  return {
    settled,
    settledAt: settled && thread.settledAt !== null ? DateTime.formatIso(thread.settledAt) : null,
  };
}

function listItemFromShell(shell: OrchestrationV2ThreadShell): OrchestratorMcpThreadListItem {
  return {
    threadId: shell.id,
    title: shell.title,
    createdBy: shell.createdBy,
    creationSource: shell.creationSource,
    status: shell.activityRunStatus ?? shell.status,
    latestRunId: shell.latestRunId,
    providerInstanceId: shell.modelSelection.instanceId,
    model: shell.modelSelection.model,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    linkedPullRequest: shell.linkedPullRequest ?? null,
    ...threadSettlement(shell),
    parentThreadId: shell.lineage.parentThreadId,
    relationshipToParent: shell.lineage.relationshipToParent,
    itemCount: shell.visibleItemCount,
    createdAt: DateTime.formatIso(shell.createdAt),
    updatedAt: DateTime.formatIso(shell.updatedAt),
  };
}

function threadDetail(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "runtimeRequests">,
  itemCount: number,
): OrchestratorMcpThreadDetail {
  const latest = ThreadManagementService.latestRun(projection);
  const active = ThreadManagementService.latestActiveRun(projection);
  return {
    threadId: projection.thread.id,
    projectId: projection.thread.projectId,
    title: projection.thread.title,
    createdBy: projection.thread.createdBy,
    creationSource: projection.thread.creationSource,
    status: active?.status ?? latest?.status ?? "idle",
    latestRunId: latest?.id ?? null,
    activeRunId: active?.id ?? null,
    providerInstanceId: projection.thread.modelSelection.instanceId,
    model: projection.thread.modelSelection.model,
    runtimeMode: projection.thread.runtimeMode,
    interactionMode: projection.thread.interactionMode,
    linkedPullRequest: projection.thread.linkedPullRequest ?? null,
    titleRegeneration:
      projection.thread.titleRegeneration === undefined ||
      projection.thread.titleRegeneration === null
        ? null
        : {
            requestId: projection.thread.titleRegeneration.requestId,
            startedAt: DateTime.formatIso(projection.thread.titleRegeneration.startedAt),
          },
    branch: projection.thread.branch,
    worktreePath: projection.thread.worktreePath,
    parentThreadId: projection.thread.lineage.parentThreadId,
    relationshipToParent: projection.thread.lineage.relationshipToParent,
    runCount: projection.runs.length,
    itemCount,
    pendingRequestCount: projection.runtimeRequests.filter(
      (request) => request.status === "pending",
    ).length,
    archived: projection.thread.archivedAt !== null,
    ...threadSettlement(projection.thread),
    createdAt: DateTime.formatIso(projection.thread.createdAt),
    updatedAt: DateTime.formatIso(projection.thread.updatedAt),
  };
}

function threadRun(run: OrchestrationV2Run): OrchestratorMcpThreadRun {
  return {
    runId: run.id,
    ordinal: run.ordinal,
    status: run.status,
    providerInstanceId: run.modelSelection.instanceId,
    model: run.modelSelection.model,
    requestedAt: DateTime.formatIso(run.requestedAt),
    startedAt: run.startedAt === null ? null : DateTime.formatIso(run.startedAt),
    completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
  };
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function turnItemText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "notification":
      return [item.summary, item.detail].filter((part) => part !== undefined).join("\n");
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "proposed_plan":
      return item.markdown;
    case "todo_list":
      return [item.explanation, ...item.steps.map((step) => `[${step.status}] ${step.text}`)]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "user_input_request":
      return jsonText(item.questions);
    case "file_change":
      return [
        item.fileName,
        item.additions === undefined && item.deletions === undefined
          ? undefined
          : `+${item.additions ?? 0} -${item.deletions ?? 0}`,
        item.diffStr ?? item.newStr,
      ]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "command_execution":
      return [`$ ${item.input}`, item.output]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "file_search":
      return jsonText({ pattern: item.pattern, results: item.results });
    case "web_search":
      return jsonText({ patterns: item.patterns, results: item.results });
    case "approval_request":
      return item.prompt ?? item.requestKind;
    case "checkpoint":
      return jsonText(item.files);
    case "run_interrupt_request":
    case "run_interrupt_result":
    case "system_notice":
      return item.message;
    case "error":
      return item.failure.message;
    case "compaction":
      return item.summary ?? null;
    case "handoff":
      return item.summary ?? `${item.strategy} handoff to ${item.toProviderInstanceId}`;
    case "fork":
      return `Forked to thread ${item.targetThreadId}.`;
    case "thread_created":
      return `Created thread ${item.targetThreadId} with ${item.targetProviderInstanceId} (${item.targetModel}).`;
    case "subagent":
      return item.result ?? item.progress ?? item.prompt;
    case "dynamic_tool":
      return jsonText({ toolName: item.toolName, input: item.input, output: item.output });
  }
}

function timelineItem(input: {
  readonly row: OrchestrationV2ThreadProjection["visibleTurnItems"][number];
  readonly maxChars: number;
  readonly textOffset?: number;
  readonly messagesByThreadId: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection["messages"]>;
}): OrchestratorMcpThreadTimelineItem {
  const text = turnItemText(input.row.item);
  const offset = input.textOffset ?? 0;
  const end = offset + input.maxChars;
  const textTruncated = text !== null && text.length > end;
  const messageId =
    input.row.item.type === "user_message" || input.row.item.type === "assistant_message"
      ? input.row.item.messageId
      : null;
  const message =
    messageId === null
      ? undefined
      : input.messagesByThreadId
          .get(input.row.sourceThreadId)
          ?.find((candidate) => candidate.id === messageId);
  return {
    position: input.row.position,
    visibility: input.row.visibility,
    sourceThreadId: input.row.sourceThreadId,
    itemId: input.row.sourceItemId,
    runId: input.row.item.runId,
    messageId,
    ...((input.row.item.type === "assistant_message" || input.row.item.type === "user_message") &&
    input.row.item.presentation !== undefined
      ? { presentation: input.row.item.presentation }
      : {}),
    createdBy: message?.createdBy ?? null,
    creationSource: message?.creationSource ?? null,
    type: input.row.item.type,
    status: input.row.item.status,
    title: input.row.item.title,
    text: text === null ? null : text.slice(offset, end),
    textTruncated,
    nextTextOffset: textTruncated ? end : null,
    updatedAt: DateTime.formatIso(input.row.item.updatedAt),
  };
}

const make = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  // Auto-Pilot picks the account and model for a delegated task that names neither.
  const routing = yield* Effect.serviceOption(RoutingService.RoutingService);
  // Gives a delegated child its own worktree; absent where no git service is wired.
  const delegatedWorkspaces = yield* Effect.serviceOption(
    DelegatedWorkspace.DelegatedWorkspaceService,
  );
  // Org Model Guide resolves default models and jobKinds for fresh scheduled runs when loaded.
  const modelGuide = yield* Effect.serviceOption(ModelGuide.ModelGuide);
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const withSettings = Effect.provideService(ServerSettings.ServerSettingsService, serverSettings);
  const crossProjectReach = AgentThreadReach.crossProjectReach.pipe(withSettings);
  const reachProjectId = (callerProjectId: ProjectId, threadId: ThreadId) =>
    AgentThreadReach.reachProjectId(
      callerProjectId,
      threadId,
      threadManagement.getThreadShell,
    ).pipe(withSettings);
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  // Some standalone orchestration layers omit the workspace. Scheduling requires it.
  const agents = yield* Effect.serviceOption(AgentWorkspace.AgentWorkspace);

  const notGranted = "This MCP credential does not grant orchestration capabilities.";
  /** For everything that leaves the calling thread; refused when the owner switched it off. */
  const requireCapability = (scope: McpInvocationScope) =>
    scope.capabilities.has("orchestration")
      ? Effect.void
      : Effect.fail(
          failure("capability_denied", capabilityDeniedMessage(scope, "orchestration", notGranted)),
        );
  /**
   * For what only reads or acts on the calling thread itself, which an agent keeps when its
   * owner switched Other Conversations off.
   */
  const requireOwnThread = (scope: McpInvocationScope) =>
    holdsOrchestration(scope) ? Effect.void : Effect.fail(failure("capability_denied", notGranted));
  /**
   * A task that gets a fresh worktree per run creates worktrees, which Worktrees controls on
   * its own. Only an agent whose owner switched it off is refused.
   */
  const requireWorktreeRuns = (scope: McpInvocationScope, bindToCurrentThread: boolean) =>
    !bindToCurrentThread && isSwitchedOff(scope, "worktree")
      ? Effect.fail(failure("capability_denied", agentToolGroupSwitchedOffMessage("worktree")))
      : Effect.void;
  const requireThreadReach = (scope: McpInvocationScope, threadId: ThreadId) =>
    threadId === scope.threadId ? requireOwnThread(scope) : requireCapability(scope);

  const loadProjection = (threadId: ThreadId) =>
    threadManagement
      .getThreadRecords(
        threadId,
        [
          "runs",
          "messages",
          "subagents",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "contextTransfers",
          "turnItems",
        ],
        { turnItemTypes: [], messageRoles: ["user"] },
      )
      .pipe(
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            `Unable to read thread ${threadId}: ${errorMessage(error)}`,
          ),
        ),
      );

  const loadProjectThread = (
    projectId: OrchestrationV2ThreadProjection["thread"]["projectId"],
    threadId: ThreadId,
  ) =>
    threadManagement
      .getProjectThreadRecords(
        { projectId, threadId },
        [
          "runs",
          "messages",
          "subagents",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "contextTransfers",
          "turnItems",
        ],
        { turnItemTypes: [], messageRoles: ["user"] },
      )
      .pipe(Effect.mapError(threadManagementFailure));

  /** Messages an agent may leave waiting on another thread before further sends are refused. */
  const MAX_QUEUED_RUNS_FOR_AGENT_SEND = 20;

  const loadScopedThread = (scope: McpInvocationScope, threadId: ThreadId) =>
    Effect.gen(function* () {
      yield* requireThreadReach(scope, threadId);
      const parent = yield* loadProjection(scope.threadId);
      const target =
        threadId === scope.threadId
          ? parent
          : yield* loadProjectThread(
              yield* reachProjectId(parent.thread.projectId, threadId),
              threadId,
            );
      return { parent, target } as const;
    });

  /**
   * A thread the user attached as context (a `thread` record on one of their own messages)
   * is readable even outside the calling project. Only records the user authored count:
   * an agent cannot widen its own reach by writing a record.
   */
  const userAttachedThreadIds = (
    parent: Pick<OrchestrationV2ThreadProjection, "messages">,
  ): Set<ThreadId> => {
    const ids = new Set<ThreadId>();
    for (const message of parent.messages) {
      if (message.role !== "user" || message.createdBy !== "user") continue;
      for (const record of message.context?.records ?? []) {
        if (record.kind === "thread" && "threadId" in record) ids.add(record.threadId);
      }
    }
    return ids;
  };

  const loadReadableThread = (scope: McpInvocationScope, threadId: ThreadId) =>
    Effect.gen(function* () {
      yield* requireThreadReach(scope, threadId);
      const parent = yield* loadProjection(scope.threadId);
      const loadTarget = () =>
        threadManagement
          .getThreadRecords(threadId, ["runs", "runtimeRequests", "contextTransfers"])
          .pipe(Effect.mapError(threadManagementFailure));
      if (threadId === scope.threadId) return { parent, target: yield* loadTarget() } as const;
      const projectId = yield* reachProjectId(parent.thread.projectId, threadId);
      const target = yield* threadManagement
        .getProjectThreadRecords({ projectId, threadId }, [
          "runs",
          "runtimeRequests",
          "contextTransfers",
        ])
        .pipe(
          Effect.mapError(threadManagementFailure),
          Effect.catchIf(
            (error) =>
              error.code === "thread_not_found" && userAttachedThreadIds(parent).has(threadId),
            loadTarget,
          ),
        );
      if (target.thread.deletedAt !== null) {
        return yield* failure("thread_not_found", `Thread ${threadId} is no longer available.`);
      }
      return { parent, target } as const;
    });

  const loadProviders = providerRegistry.getProviders;

  /**
   * Instance ids the adapter registry resolves — the same lookup a
   * `delegated_task.request` performs when it runs. Capability reporting and
   * target resolution must not advertise a set narrower (or wider) than what
   * dispatch can actually serve.
   */
  const loadOrchestrationCapableInstanceIds = () =>
    providerAdapters.list().pipe(Effect.map((instanceIds) => new Set(instanceIds)));

  const resolveTarget = (input: {
    readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
    readonly target: OrchestratorMcpTarget | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
  }): Effect.Effect<ResolvedTarget, OrchestratorMcpFailure> =>
    Effect.gen(function* () {
      const requestedInstanceId = input.target?.providerInstanceId;
      const requestedDriver = input.target?.driverKind;
      const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
      let instanceId = requestedInstanceId;

      if (instanceId === undefined && requestedDriver !== undefined) {
        const candidates = input.providers.filter(
          (provider) =>
            provider.driver === requestedDriver &&
            orchestrationCapableInstanceIds.has(provider.instanceId),
        );
        if (candidates.length === 0) {
          return yield* failure(
            "provider_unavailable",
            `No V2 provider adapter is registered for driver ${requestedDriver}.`,
          );
        }
        // Inherit the parent's instance only when it can actually serve the
        // child; an unavailable parent yields to a healthy instance of the
        // requested driver rather than failing the delegation.
        const inheritedCandidate = candidates.find(
          (candidate) =>
            candidate.instanceId === input.parent.thread.modelSelection.instanceId &&
            providerConstraints(candidate, true).length === 0,
        );
        const availableCandidate = candidates.find(
          (candidate) => providerConstraints(candidate, true).length === 0,
        );
        instanceId = inheritedCandidate?.instanceId ?? availableCandidate?.instanceId;
        if (instanceId === undefined) {
          return yield* failure(
            "provider_unavailable",
            `No available V2 provider instance for driver ${requestedDriver}.`,
          );
        }
      }
      instanceId ??= input.parent.thread.modelSelection.instanceId;

      const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
      if (provider === undefined) {
        return yield* failure(
          "provider_unavailable",
          `Provider instance ${instanceId} is not registered.`,
        );
      }
      if (requestedDriver !== undefined && provider.driver !== requestedDriver) {
        return yield* failure(
          "invalid_request",
          `Provider instance ${instanceId} uses driver ${provider.driver}, not ${requestedDriver}.`,
        );
      }
      const constraints = providerConstraints(
        provider,
        orchestrationCapableInstanceIds.has(provider.instanceId),
      );
      if (constraints.length > 0) {
        // Name one that works, so the caller does not retry the same dead instance.
        const usable = input.providers.filter(
          (candidate) =>
            candidate.instanceId !== instanceId &&
            providerConstraints(
              candidate,
              orchestrationCapableInstanceIds.has(candidate.instanceId),
            ).length === 0,
        );
        const alternative =
          usable.find((candidate) => candidate.driver === provider.driver) ??
          usable.find(
            (candidate) => candidate.instanceId === input.parent.thread.modelSelection.instanceId,
          ) ??
          usable[0];
        return yield* failure(
          "provider_unavailable",
          `Provider ${instanceId} cannot run a child task: ${constraints.join(" ")}${
            alternative === undefined
              ? ""
              : ` Use providerInstanceId ${alternative.instanceId} instead, or omit the target to inherit this thread's provider.`
          }`,
        );
      }

      const inheritedSelection = input.parent.thread.modelSelection;
      const requestedModel = input.target?.model;
      const model =
        requestedModel ??
        (instanceId === inheritedSelection.instanceId
          ? inheritedSelection.model
          : provider?.models[0]?.slug);
      if (model === undefined) {
        return yield* failure(
          "model_unavailable",
          `Provider ${instanceId} has no model available for inheritance.`,
        );
      }
      if (
        requestedModel !== undefined &&
        provider !== undefined &&
        provider.models.length > 0 &&
        !provider.models.some((candidate) => candidate.slug === requestedModel)
      ) {
        return yield* failure(
          "model_unavailable",
          `Model ${requestedModel} is not advertised by provider ${instanceId}.`,
        );
      }

      const requestedOptions = input.target?.options;
      if (requestedOptions !== undefined) {
        const descriptors = provider.models.find((candidate) => candidate.slug === model)
          ?.capabilities?.optionDescriptors;
        const invalid = invalidOptionSelections(requestedOptions, descriptors);
        if (invalid.length > 0) {
          return yield* failure(
            "invalid_request",
            `Model ${model} on provider ${instanceId} rejected options: ${invalid.join(" ")}`,
          );
        }
      }

      return {
        modelSelection:
          instanceId === inheritedSelection.instanceId &&
          model === inheritedSelection.model &&
          requestedOptions === undefined
            ? inheritedSelection
            : requestedOptions === undefined
              ? { instanceId, model }
              : { instanceId, model, options: requestedOptions },
      };
    });

  const requestKey = (clientRequestId: string | undefined): Effect.Effect<string> =>
    clientRequestId === undefined
      ? crypto.randomUUIDv4.pipe(Effect.orDie)
      : Effect.succeed(clientRequestId);

  const readTask = (
    scope: McpInvocationScope,
    taskId: NodeId,
    waitTimedOut = false,
    acknowledgeTerminal = false,
    acknowledgementOperation = "task-status-acknowledge",
  ): Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure> =>
    Effect.gen(function* () {
      yield* requireCapability(scope);
      const parentProjection = yield* loadProjection(scope.threadId);
      const task = parentProjection.subagents.find(
        (candidate) =>
          candidate.id === taskId &&
          candidate.origin === "app_owned" &&
          candidate.threadId === scope.threadId,
      );
      if (task === undefined || task.childThreadId === null) {
        return yield* failure(
          "task_not_found",
          `Delegated task ${taskId} does not belong to thread ${scope.threadId}.`,
        );
      }
      const childControls = yield* threadManagement
        .getThreadRecords(
          task.childThreadId,
          [
            "runs",
            "messages",
            "contextTransfers",
            "subagents",
            "providerThreads",
            "turnItems",
            "runtimeRequests",
          ],
          { messageRoles: ["user"], turnItemTypes: ["subagent"] },
        )
        .pipe(Effect.mapError(threadManagementFailure));
      const childRun = delegatedTaskRun(childControls, task);
      const terminalRun = latestTerminalResultRun(childControls, childRun);
      const progress = delegatedTaskProgress(childControls);
      const resultRunIds = [
        ...new Set(
          [progress.resultRun?.id, terminalRun?.id].filter((id): id is RunId => id !== undefined),
        ),
      ];
      const resultRecords = yield* threadManagement
        .getThreadRecords(task.childThreadId, ["messages", "turnItems"], {
          messageRoles: ["assistant"],
          messageRunIds: resultRunIds,
          turnItemRunIds: resultRunIds,
          turnItemTypes: ["assistant_message", "error"],
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const childProjection = {
        ...childControls,
        messages: [...childControls.messages, ...resultRecords.messages],
        turnItems: resultRecords.turnItems,
      };
      const workState = task.result !== null ? "result_available" : progress.state;
      const current =
        childControls.runs
          .filter(ThreadManagementService.isActiveRun)
          .toSorted((a, b) => b.ordinal - a.ordinal)[0] ?? childRun;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const waiting =
        childControls.runtimeRequests?.some(
          (r) =>
            r.status === "pending" && r.kind !== "dynamic_tool_call" && r.kind !== "auth_refresh",
        ) ?? false;
      const details =
        current && (quietCandidate(current, now) || current.status === "failed")
          ? yield* threadManagement
              .getThreadRecords(
                task.childThreadId,
                ["turnItems", "runs", "runtimeRequests", "providerTurns", "subagents"],
                { turnItemRunId: current.id },
              )
              .pipe(Effect.mapError(threadManagementFailure))
          : undefined;
      const activity =
        workState === "result_available"
          ? details && lostStart(task.id, details)
            ? { phase: "lost_start" as const }
            : undefined
          : taskHealth(current, waiting, workState === "waiting_for_children", now, [
              ...(details?.turnItems ?? []),
            ]);
      const status =
        task.result !== null
          ? taskStatusForRun(
              task.status === "completed" ||
                task.status === "failed" ||
                task.status === "cancelled" ||
                task.status === "interrupted"
                ? { status: task.status }
                : childRun,
            )
          : workState === "result_available"
            ? taskStatusForRun(progress.resultRun ?? childRun)
            : activity?.phase === "waiting"
              ? "waiting"
              : activity?.phase === "held" || activity?.phase === "queued"
                ? "queued"
                : "running";
      const derivedResult =
        task.result !== null
          ? task.result
          : progress.resultRun !== undefined && isTerminalTaskStatus(status)
            ? subagentResultForRun(childProjection, progress.resultRun).text
            : null;
      const resultTransfers = parentProjection.contextTransfers.filter(
        (transfer) =>
          transfer.type === "subagent_result" &&
          transfer.sourceThreadId === task.childThreadId &&
          transfer.targetThreadId === scope.threadId,
      );
      const resultTransferForRun = (run: OrchestrationV2Run | undefined) =>
        !canExposeTaskRunResult(run)
          ? null
          : (resultTransfers.find((transfer) => transfer.sourcePoint.runId === run.id) ??
            (run.id === childRun?.id
              ? resultTransfers.find((transfer) => transfer.sourcePoint.runId === undefined)
              : undefined) ??
            null);
      const resultTransfer = resultTransfers[0] ?? null;
      const terminalStatus = terminalRun === undefined ? null : taskStatusForRun(terminalRun);
      const response = {
        taskId: task.id,
        childThreadId: task.childThreadId,
        childRunId: childRun?.id ?? null,
        childNodeId: task.id,
        status,
        ...(activity ? { activity } : {}),
        workState,
        hasPendingChildRuns: hasPendingChildRuns(childProjection, childRun),
        providerInstanceId: task.providerInstanceId,
        model: task.model,
        summary: derivedResult,
        resultContextTransferId: resultTransfer?.id ?? null,
        latestTerminalRunId: terminalRun?.id ?? null,
        latestTerminalStatus:
          terminalStatus !== null && isTerminalTaskStatus(terminalStatus) ? terminalStatus : null,
        latestTerminalSummary: canExposeTaskRunResult(terminalRun)
          ? terminalRun.id === childRun?.id
            ? derivedResult
            : subagentResultForRun(childProjection, terminalRun).text
          : null,
        latestTerminalResultContextTransferId: resultTransferForRun(terminalRun)?.id ?? null,
        waitTimedOut,
      } satisfies OrchestratorMcpDelegateTaskResult;
      if (
        acknowledgeTerminal &&
        isTerminalTaskStatus(status) &&
        task.completionDelivery?.state !== "acknowledged" &&
        task.completionDelivery?.state !== "disposed"
      ) {
        const observingRun = ThreadManagementService.latestActiveRun(parentProjection);
        const acknowledgementRequestKey = yield* requestKey(undefined);
        yield* threadManagement
          .dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: stableCommandId({
              scope,
              requestKey: acknowledgementRequestKey,
              operation: acknowledgementOperation,
            }),
            parentThreadId: scope.threadId,
            taskId,
            observedByRunId:
              observingRun?.providerInstanceId === scope.providerInstanceId
                ? observingRun.id
                : null,
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "orchestration_error",
                `Unable to acknowledge delegated task ${taskId}: ${errorMessage(error)}`,
              ),
            ),
          );
      }
      return response;
    });

  const waitForTask = (scope: McpInvocationScope, taskId: NodeId, timeoutMs: number) =>
    Effect.gen(function* () {
      while (true) {
        const result = yield* readTask(scope, taskId, false, true);
        if (isTerminalTaskStatus(result.status)) return result;
        yield* Effect.sleep(Duration.millis(TASK_POLL_INTERVAL_MS));
      }
    }).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));

  const privateDenied = () =>
    failure("capability_denied", "Private schedules must stay bound to their local owner.");

  const scheduleAccess = (scope: McpInvocationScope, projectId: ProjectId) =>
    Effect.gen(function* () {
      const unreadable = () =>
        failure("orchestration_error", "Could not verify schedule ownership.");
      if (Option.isNone(agents)) return yield* unreadable();
      const caller = yield* agents.value
        .threadAgent(scope.threadId)
        .pipe(Effect.mapError(unreadable));
      const all = yield* agents.value.list.pipe(Effect.mapError(unreadable));
      // Include secondary threads and paused goals. An id can restrict access, but only
      // the credential's actual workspace owner can grant it.
      const privateThreads = new Map<string, string>();
      const goalOwners = new Map<ScheduledTask["id"], string>();
      for (const agent of all) {
        const id = agent.profile.id;
        if (isClaudeOnlyLane(id)) {
          for (const thread of [agent.primaryThreadId, ...(agent.threadIds ?? [])])
            if (thread) privateThreads.set(thread, id);
        }
        for (const goal of agent.goals ?? []) {
          for (const taskId of [agentGoalTaskId(goal.id), goal.scheduledTaskId]) {
            if (!taskId) continue;
            const previous = goalOwners.get(taskId);
            if (previous !== undefined && previous !== id) return yield* unreadable();
            goalOwners.set(taskId, id);
          }
        }
      }
      const privateThreadOwner = (threadId: ThreadId | null) => {
        if (threadId === null) return null;
        const lane = threadId.startsWith("agent:") ? threadId.slice("agent:".length) : null;
        return isClaudeOnlyLane(lane) ? lane : (privateThreads.get(threadId) ?? null);
      };
      const privateOwner = caller && isClaudeOnlyLane(caller.agentId) ? caller.agentId : null;
      if (
        privateThreadOwner(scope.threadId) !== privateOwner ||
        (privateOwner &&
          (caller?.archived ||
            !isClaudeAccount(scope.providerInstanceId) ||
            (isDirectorWorkerThread(scope.threadId) && !isDirectorWakeThread(scope.threadId))))
      )
        return yield* privateDenied();

      const { tasks } = yield* scheduledTasks
        .list()
        .pipe(
          Effect.mapError(() => failure("orchestration_error", "Could not load scheduled tasks.")),
        );
      const managedPrivate = yield* scheduledTasks.privateResponsibilities.pipe(
        Effect.mapError(unreadable),
      );
      const canAccess = (task: ScheduledTask) => {
        if (managedPrivate.has(task.id) && !privateOwner) return false;
        if (task.projectId !== projectId) return false;
        const goalId = goalIdFromTaskId(task.id);
        const goalOwner = goalOwners.get(task.id);
        if (goalId !== null && goalOwner === undefined) return false;
        return [
          privateThreadOwner(task.threadId),
          privateThreadOwner(task.runThreadId ?? null),
          goalOwner,
          goalId,
        ].every((id) => !isClaudeOnlyLane(id) || id === privateOwner);
      };
      const load = (id: ScheduledTask["id"]) => {
        const task = tasks.find((candidate) => candidate.id === id);
        return task && canAccess(task)
          ? Effect.succeed(task)
          : Effect.fail(
              failure(
                "task_not_found",
                `Scheduled task ${id} was not found in the calling project.`,
              ),
            );
      };
      const save = (input: ScheduledTaskUpsertInput) =>
        Effect.gen(function* () {
          // A create can update a row through command replay or schedule deduplication.
          const id = input.id ?? (input.commandId && `scheduled-task:${input.commandId}`);
          const existing =
            (id ? tasks.find((task) => task.id === id) : undefined) ??
            (input.id === undefined ? findDuplicateScheduledTask(tasks, input) : null);
          if (existing && !canAccess(existing)) return yield* privateDenied();
          // Goal wakes use the goal's agent even if the caller changes the binding.
          const goalOwner = existing && goalOwners.get(existing.id);
          if (
            privateOwner &&
            (!input.threadId ||
              privateThreads.get(input.threadId) !== privateOwner ||
              !isClaudeAccount(input.modelSelection.instanceId) ||
              (goalOwner && goalOwner !== privateOwner))
          )
            return yield* privateDenied();
          const { task } = yield* scheduledTasks
            .upsert(input)
            .pipe(
              Effect.mapError((error) =>
                failure("orchestration_error", `Could not save scheduled task: ${error.message}`),
              ),
            );
          if (!canAccess(task)) return yield* privateDenied();
          return scheduledTaskSummary(task);
        });
      return { tasks, privateOwner, canAccess, load, save };
    });

  return OrchestratorMcpService.of({
    scheduleTask: (scope, input) =>
      Effect.gen(function* () {
        if (isDirectorWorkerThread(scope.threadId))
          return yield* failure(
            "capability_denied",
            "Director workers cannot create schedules or spawn subagents.",
          );
        yield* requireCapability(scope);
        const bindToCurrentThread = input.bindToCurrentThread ?? false;
        yield* requireWorktreeRuns(scope, bindToCurrentThread);
        const parent = yield* loadProjection(scope.threadId);
        const access = yield* scheduleAccess(scope, parent.thread.projectId);
        if (access.privateOwner && !bindToCurrentThread) return yield* privateDenied();
        const providers = yield* loadProviders;
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        const guide = Option.isNone(modelGuide) ? null : yield* modelGuide.value.current;
        // Fresh-thread schedules omitting both target and jobKind bind the default routine
        // jobKind when an org Model Guide is loaded so ScheduledTaskService resolves live on
        // each run instead of freezing a provider pin.
        const resolvedJobKind =
          input.jobKind !== undefined
            ? input.jobKind
            : input.target === undefined && !bindToCurrentThread && guide !== null
              ? SCHEDULED_TASK_DEFAULT_JOB_KIND
              : undefined;
        const modelSelection =
          access.privateOwner && input.target === undefined
            ? parent.thread.modelSelection
            : input.target === undefined
              ? defaultScheduledTaskSelection({
                  parentSelection: parent.thread.modelSelection,
                  providers,
                  capableInstanceIds: yield* loadOrchestrationCapableInstanceIds(),
                  autoPilotAccounts: settings?.autoPilotAccounts,
                  providerInstances: settings?.providerInstances,
                  modelGuide: guide,
                  jobKind: resolvedJobKind ?? null,
                })
              : (yield* resolveTarget({ parent, target: input.target, providers })).modelSelection;
        const derivedTitle = input.prompt.split("\n")[0]?.trim() ?? "";
        const title =
          input.title ?? (derivedTitle.length > 0 ? derivedTitle.slice(0, 80) : "Scheduled task");
        const upsertInput: ScheduledTaskUpsertInput = {
          ...(input.precheck === undefined ? {} : { precheck: input.precheck }),
          ...(resolvedJobKind === undefined ? {} : { jobKind: resolvedJobKind }),
          title,
          prompt: input.prompt,
          enabled: input.enabled ?? true,
          schedule: input.schedule,
          projectId: parent.thread.projectId,
          threadId: bindToCurrentThread ? scope.threadId : null,
          workspaceStrategy: scheduledTaskWorkspaceStrategy(bindToCurrentThread),
          modelSelection,
          runtimeMode: parent.thread.runtimeMode,
          interactionMode: parent.thread.interactionMode,
          createdBy: "agent",
          creationSource: "mcp",
          // Scope the idempotency key by provider session so two callers
          // reusing the same clientRequestId cannot collide on one task row.
          ...(input.clientRequestId === undefined
            ? {}
            : {
                commandId: stableCommandId({
                  scope,
                  requestKey: input.clientRequestId,
                  operation: "schedule-task",
                }),
              }),
        };
        return yield* access.save(upsertInput);
      }),
    listScheduledTasks: (scope) =>
      Effect.gen(function* () {
        yield* requireCapability(scope);
        const parent = yield* loadProjection(scope.threadId);
        const access = yield* scheduleAccess(scope, parent.thread.projectId);
        return { tasks: access.tasks.filter(access.canAccess).map(scheduledTaskSummary) };
      }),
    updateScheduledTask: (scope, input) =>
      Effect.gen(function* () {
        yield* requireCapability(scope);
        yield* requireWorktreeRuns(scope, input.bindToCurrentThread ?? true);
        const parent = yield* loadProjection(scope.threadId);
        const access = yield* scheduleAccess(scope, parent.thread.projectId);
        const existing = yield* access.load(input.scheduledTaskId);
        const threadId =
          input.bindToCurrentThread === undefined
            ? existing.threadId
            : input.bindToCurrentThread
              ? scope.threadId
              : null;
        // Rebinding changes where runs execute, so the workspace strategy must
        // follow: unbinding a root-strategy task would otherwise run loose
        // prompts in the shared project checkout.
        const workspaceStrategy =
          input.bindToCurrentThread === undefined
            ? existing.workspaceStrategy
            : scheduledTaskWorkspaceStrategy(input.bindToCurrentThread);
        // A new model resolves against the task's own selection, so omitted
        // fields (instance, options) keep what the task already runs on.
        const modelSelection =
          input.target === undefined
            ? existing.modelSelection
            : (yield* resolveTarget({
                parent: { thread: { ...parent.thread, modelSelection: existing.modelSelection } },
                target: input.target,
                providers: yield* loadProviders,
              })).modelSelection;
        const upsertInput: ScheduledTaskUpsertInput = {
          ...(input.precheck === undefined ? {} : { precheck: input.precheck }),
          ...(input.jobKind === undefined
            ? existing.jobKind === undefined
              ? {}
              : { jobKind: existing.jobKind }
            : { jobKind: input.jobKind }),
          id: existing.id,
          requireExisting: true,
          title: input.title ?? existing.title,
          prompt: input.prompt ?? existing.prompt,
          enabled: input.enabled ?? existing.enabled,
          schedule: input.schedule ?? existing.schedule,
          projectId: existing.projectId,
          threadId,
          workspaceStrategy,
          modelSelection,
          runtimeMode: existing.runtimeMode,
          interactionMode: existing.interactionMode,
          createdBy: existing.createdBy,
          creationSource: existing.creationSource,
        };
        return yield* access.save(upsertInput);
      }),
    deleteScheduledTask: (scope, input) =>
      Effect.gen(function* () {
        yield* requireCapability(scope);
        const parent = yield* loadProjection(scope.threadId);
        const access = yield* scheduleAccess(scope, parent.thread.projectId);
        const existing = yield* access.load(input.scheduledTaskId);
        yield* scheduledTasks
          .delete({ id: existing.id })
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Could not delete scheduled task: ${error.message}`),
            ),
          );
        return { scheduledTaskId: existing.id, deleted: true };
      }),
    capabilities: (scope, input) =>
      Effect.gen(function* () {
        const detail = input?.detail ?? "summary";
        // It lists the model catalog and this thread's own settings; no other conversation.
        yield* requireOwnThread(scope);
        const parent = yield* loadProjection(scope.threadId);
        const providers = yield* loadProviders;
        const orchestrationCapableInstanceIds = yield* loadOrchestrationCapableInstanceIds();
        return {
          parentThreadId: scope.threadId,
          inheritedProviderInstanceId: parent.thread.modelSelection.instanceId,
          inheritedModel: parent.thread.modelSelection.model,
          runtimeMode: parent.thread.runtimeMode,
          interactionMode: parent.thread.interactionMode,
          // An instance that is not signed in is not offered at all (its last real turn was
          // refused, or its probe says so); the thread's own instance stays, with its reason.
          providers: providers
            .filter(
              (provider) =>
                provider.auth.status !== "unauthenticated" ||
                provider.instanceId === parent.thread.modelSelection.instanceId,
            )
            .map((provider) => {
              const constraints = providerConstraints(
                provider,
                orchestrationCapableInstanceIds.has(provider.instanceId),
              );
              return {
                providerInstanceId: provider.instanceId,
                driverKind: provider.driver,
                displayName: provider.displayName ?? null,
                // The thread's own instance keeps its models so it can still pick its own.
                ...capabilityModels(
                  provider.models,
                  detail,
                  constraints.length === 0 ||
                    provider.instanceId === parent.thread.modelSelection.instanceId,
                ),
                canRunChildTask: constraints.length === 0,
                canRunCrossProviderChildTask: constraints.length === 0,
                constraints: [...constraints],
              };
            }),
          features: {
            appOwnedSubagents: true,
            asyncPolling: true,
            cancellation: true,
            batchThreadCreation: true,
            threadManagement: true,
            incrementalThreadRead: true,
            scheduledTasks: true,
            maxBatchThreads: 20,
          },
        };
      }),
    delegateTask: (scope, input) =>
      Effect.gen(function* () {
        if (isDirectorWorkerThread(scope.threadId))
          return yield* failure(
            "capability_denied",
            "Director workers cannot create schedules or spawn subagents.",
          );
        yield* requireCapability(scope);
        const parent = yield* loadProjection(scope.threadId);
        const parentRun = parent.runs
          .filter(ThreadManagementService.isActiveRun)
          .toSorted((left, right) => right.ordinal - left.ordinal)[0];
        if (
          parentRun === undefined ||
          parentRun.rootNodeId === null ||
          parentRun.providerInstanceId !== scope.providerInstanceId
        ) {
          return yield* failure(
            "parent_not_active",
            "Delegated tasks require an active run owned by this MCP provider session.",
          );
        }
        let recoveryId: CommandId | undefined;
        if (input.recoverTaskId !== undefined) {
          const original = parent.subagents.find(
            (t) =>
              t.id === input.recoverTaskId &&
              t.origin === "app_owned" &&
              t.threadId === scope.threadId,
          );
          if (
            !original?.childThreadId ||
            original.prompt !== taskPrompt(input) ||
            input.workspaceStrategy ||
            input.runtimeMode ||
            input.interactionMode
          )
            return yield* failure(
              "invalid_request",
              "Recovery requires the original task and role without workspace or permission overrides.",
            );
          const records = yield* threadManagement
            .getThreadRecords(original.childThreadId, [
              "runs",
              "runtimeRequests",
              "providerTurns",
              "subagents",
              "turnItems",
            ])
            .pipe(Effect.mapError(threadManagementFailure));
          if (
            !lostStart(original.id, records) ||
            records.thread.worktreePath !== parent.thread.worktreePath ||
            records.thread.branch !== parent.thread.branch
          )
            return yield* failure(
              "invalid_request",
              "Only a confirmed lost start in the same workspace can be reassigned.",
            );
          input = {
            ...input,
            runtimeMode: records.thread.runtimeMode,
            interactionMode: records.thread.interactionMode,
          };
          recoveryId = CommandId.make("command:recover-lost-start:" + stablePart(original.id));
        }
        const providers = yield* loadProviders;
        const target = yield* resolveTarget({
          parent,
          target: input.target,
          providers,
        });
        const runtimeMode = yield* resolveRuntimeMode(parent.thread.runtimeMode, input.runtimeMode);
        const interactionMode = yield* resolveInteractionMode(
          parent.thread.interactionMode,
          input.interactionMode,
        );
        const key = yield* requestKey(input.clientRequestId);
        const commandId =
          recoveryId ??
          stableCommandId({
            scope,
            requestKey: key,
            operation: "delegate-task",
          });
        // A task that names no provider, driver or model is routed like a new thread: searching and
        // reading often suit a cheaper model. A named one is the agent's choice and is kept. The
        // parent's model is the ceiling, and Fable is never inherited (Opus at most).
        const routedSelection =
          Option.isSome(routing) &&
          input.target?.providerInstanceId === undefined &&
          input.target?.driverKind === undefined &&
          input.target?.model === undefined &&
          input.target?.options === undefined
            ? yield* Effect.gen(function* () {
                const capable = yield* loadOrchestrationCapableInstanceIds();
                const routed = yield* routing.value.select({
                  commandId: `delegate:${commandId}`,
                  ...delegatedTaskIdentity(commandId),
                  attachSkills: false,
                  eligibleInstanceIds: [...capable],
                  text: taskPrompt(input),
                  attachmentCount: 0,
                  cwd: parent.thread.worktreePath,
                  projectContext: `Project ${parent.thread.projectId}; branch ${parent.thread.branch ?? "default"}; workspace ${parent.thread.worktreePath ?? "project root"}`,
                  latestTaskSummary: parent.thread.title,
                  delegationObjective: input.task,

                  current: target.modelSelection,
                  pinned: false,
                  newThread: true,
                  ceiling: target.modelSelection,
                });
                return capable.has(routed.selection.instanceId)
                  ? routed.selection
                  : target.modelSelection;
              }).pipe(Effect.orElseSucceed(() => target.modelSelection))
            : target.modelSelection;
        // An own worktree is made before the child exists, so a failure leaves
        // no child; a replay of this request reuses the child it already made.
        const workspaceStrategy = input.workspaceStrategy;
        let workspace: DelegatedWorkspace.DelegatedWorkspace | null = null;
        let resultWorkspace: OrchestratorMcpDelegateTaskWorkspace | undefined;
        if (workspaceStrategy !== undefined) {
          if (workspaceStrategy.type === "worktree" && isSwitchedOff(scope, "worktree")) {
            return yield* failure(
              "capability_denied",
              agentToolGroupSwitchedOffMessage("worktree"),
            );
          }
          if (Option.isNone(delegatedWorkspaces)) {
            return yield* failure(
              "invalid_request",
              "workspaceStrategy is not available on this server.",
            );
          }
          const existingChild = yield* threadManagement
            .getThreadShell(delegatedTaskIdentity(commandId).threadId)
            .pipe(
              Effect.mapError((error) =>
                failure(
                  "orchestration_error",
                  `Unable to create delegated task: ${errorMessage(error)}`,
                ),
              ),
            );
          if (existingChild !== null && existingChild.worktreePath !== null) {
            resultWorkspace = {
              branch: existingChild.branch,
              worktreePath: existingChild.worktreePath,
            };
          }
          if (existingChild === null) {
            workspace = yield* delegatedWorkspaces.value
              .provision({ projectId: parent.thread.projectId, strategy: workspaceStrategy })
              .pipe(
                Effect.mapError((error) =>
                  failure(
                    "orchestration_error",
                    `Unable to give the delegated task its own worktree; no task was created. ${error.message}`,
                  ),
                ),
              );
            resultWorkspace = { branch: workspace.branch, worktreePath: workspace.worktreePath };
          }
        }
        const provisioned = workspace;
        const dispatchTask = threadManagement
          .dispatch({
            type: "delegated_task.request",
            createdBy: "agent",
            creationSource: "mcp",
            commandId,
            parentThreadId: scope.threadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId,
            task: taskPrompt(input),
            ...(input.title === undefined ? {} : { title: input.title }),
            modelSelection: routedSelection,
            runtimeMode,
            interactionMode,
            // Async delegations wake the parent on every child terminal; wait
            // delegations deliver through the blocking tool call, so a wake is
            // only needed if the parent settled first (timeout, disconnect).
            completionWake: input.mode === "wait" ? "settled_only" : "always",
            ...(provisioned === null
              ? {}
              : {
                  workspace: {
                    branch: provisioned.branch,
                    worktreePath: provisioned.worktreePath,
                    // A new worktree runs the setup script before the child starts.
                    deferStart: provisioned.created,
                  },
                }),
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "orchestration_error",
                `Unable to create delegated task: ${errorMessage(error)}`,
              ),
            ),
          );
        // Once the worktree exists, creating the child and starting its setup
        // must not be cut short: an interrupted call would leave either an
        // orphaned worktree or a child that never leaves "preparing".
        const result =
          provisioned === null || Option.isNone(delegatedWorkspaces)
            ? yield* dispatchTask
            : yield* Effect.uninterruptible(
                dispatchTask.pipe(
                  Effect.tapError(() => delegatedWorkspaces.value.discard(provisioned)),
                  Effect.tap(() =>
                    delegatedWorkspaces.value.prepare({
                      projectId: parent.thread.projectId,
                      commandId,
                      childThreadId: delegatedTaskIdentity(commandId).threadId,
                      workspace: provisioned,
                    }),
                  ),
                ),
              );
        const withWorkspace = (
          task: OrchestratorMcpDelegateTaskResult,
        ): OrchestratorMcpDelegateTaskResult =>
          resultWorkspace === undefined ? task : { ...task, workspace: resultWorkspace };
        const taskEvent = result.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.origin === "app_owned",
        );
        if (taskEvent?.event.type !== "subagent.updated") {
          return yield* failure(
            "orchestration_error",
            "Delegated task command did not produce a task projection.",
          );
        }
        const taskId = taskEvent.event.payload.id;

        if (input.mode !== "wait") {
          return withWorkspace(yield* readTask(scope, taskId, false, true));
        }
        const timeoutMs = Math.min(
          MAX_WAIT_TIMEOUT_MS,
          Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
        );
        const waited = yield* waitForTask(scope, taskId, timeoutMs);
        if (Option.isSome(waited)) {
          return withWorkspace(waited.value);
        }
        // The blocking wait timed out, so it no longer owns delivery: upgrade
        // the task so a later terminal wakes the parent even mid-turn. Best
        // effort; on failure the settled_only policy still wakes a settled
        // parent.
        yield* threadManagement
          .dispatch({
            type: "delegated_task.wake-policy",
            commandId: stableCommandId({
              scope,
              requestKey: key,
              operation: "delegate-task-wake-policy",
            }),
            parentThreadId: scope.threadId,
            taskId,
            completionWake: "always",
          })
          .pipe(
            // The tool result is the timed-out task either way, so failures
            // stay warnings. Keep the two shapes apart: a rejected receipt
            // means this exact command id already failed (a replay of a
            // no-op upgrade), while anything else is a fresh dispatch fault.
            Effect.catch((error) =>
              Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
                taskId,
                outcome:
                  error._tag === "OrchestratorCommandPreviouslyRejectedError"
                    ? "previously_rejected"
                    : "dispatch_failed",
                error,
              }),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestrator-mcp.delegate-task.wake-policy-failed", {
                taskId,
                outcome: "defect",
                cause,
              }),
            ),
          );
        return withWorkspace(yield* readTask(scope, taskId, true, true));
      }),
    taskStatus: (scope, taskId) => readTask(scope, taskId, false, true),
    cancelTask: (scope, input) =>
      Effect.gen(function* () {
        const current = yield* readTask(scope, input.taskId);
        const key = yield* requestKey(input.clientRequestId);
        const parentProjection = yield* loadProjection(scope.threadId);
        const parentTask = parentProjection.subagents.find(
          (task) => task.id === input.taskId && task.origin === "app_owned",
        );
        const disposeCompletionDelivery =
          parentTask?.completionDelivery?.state === "disposed"
            ? Effect.void
            : threadManagement
                .dispatch({
                  type: "delegated_task.completion-delivery.dispose",
                  commandId: stableCommandId({
                    scope,
                    requestKey: key,
                    operation: "cancel-task-completion-delivery",
                  }),
                  parentThreadId: scope.threadId,
                  taskId: input.taskId,
                })
                .pipe(
                  Effect.asVoid,
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to dispose delegated task ${input.taskId} completion delivery: ${errorMessage(error)}`,
                    ),
                  ),
                );
        if (isTerminalTaskStatus(current.status)) {
          yield* disposeCompletionDelivery;
          return {
            taskId: input.taskId,
            status: current.status,
          } satisfies OrchestratorMcpTaskCancelResult;
        }
        const child = yield* loadProjection(current.childThreadId);
        const activeRun = ThreadManagementService.latestActiveRun(child);
        if (activeRun === undefined) {
          return yield* failure(
            "task_not_cancellable",
            `Delegated task ${input.taskId} has no interruptible child run.`,
          );
        }
        yield* threadManagement
          .dispatch({
            type: "run.interrupt",
            commandId: stableCommandId({
              scope,
              requestKey: key,
              operation: "cancel-task",
            }),
            threadId: current.childThreadId,
            runId: activeRun.id,
            ...(input.reason === undefined ? {} : { reason: input.reason }),
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "task_not_cancellable",
                `Unable to interrupt delegated task ${input.taskId}: ${errorMessage(error)}`,
              ),
            ),
          );
        yield* disposeCompletionDelivery.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestrator-mcp.cancel-task.delivery-dispose-failed", {
              taskId: input.taskId,
              cause,
            }),
          ),
        );
        return {
          taskId: input.taskId,
          status: "cancel_requested",
        };
      }),
    createThreads: (scope, input) =>
      Effect.gen(function* () {
        yield* requireCapability(scope);
        const parent = yield* loadProjection(scope.threadId);
        const parentRun = ThreadManagementService.latestActiveRun(parent);
        if (
          parentRun === undefined ||
          parentRun.rootNodeId === null ||
          parentRun.providerInstanceId !== scope.providerInstanceId
        ) {
          return yield* failure(
            "parent_not_active",
            "Thread creation requires an active run owned by this MCP provider session.",
          );
        }
        const parentNodeId = parentRun.rootNodeId;
        const providers = yield* loadProviders;
        const key = yield* requestKey(input.clientRequestId);
        const created = yield* Effect.forEach(
          input.threads,
          (request, index) =>
            Effect.gen(function* () {
              const target = yield* resolveTarget({
                parent,
                target: request.target,
                providers,
              });
              const runtimeMode = yield* resolveRuntimeMode(
                parent.thread.runtimeMode,
                request.runtimeMode,
              );
              const interactionMode = yield* resolveInteractionMode(
                parent.thread.interactionMode,
                request.interactionMode,
              );
              const threadId = stableThreadId({
                scope,
                requestKey: key,
                index,
              });
              const title = threadTitle({
                parentTitle: parent.thread.title,
                prompt: request.prompt,
                title: request.title,
                index,
              });
              const createCommandId = stableCommandId({
                scope,
                requestKey: key,
                operation: "create-thread",
                index,
              });
              // A thread that names no provider, driver or model is routed on its own prompt,
              // with the parent's model as the ceiling (Opus at most), like delegate_task.
              const modelSelection =
                Option.isSome(routing) &&
                request.prompt !== undefined &&
                request.prompt.trim().length > 0 &&
                request.target?.providerInstanceId === undefined &&
                request.target?.driverKind === undefined &&
                request.target?.model === undefined &&
                request.target?.options === undefined
                  ? yield* Effect.gen(function* () {
                      const capable = yield* loadOrchestrationCapableInstanceIds();
                      const routed = yield* routing.value.select({
                        commandId: `create-thread:${createCommandId}`,
                        threadId,
                        attachSkills: false,
                        eligibleInstanceIds: [...capable],
                        text: request.prompt!,
                        attachmentCount: 0,
                        cwd: parent.thread.worktreePath,
                        projectContext: `Project ${parent.thread.projectId}; branch ${parent.thread.branch ?? "default"}; workspace ${parent.thread.worktreePath ?? "project root"}`,
                        latestTaskSummary: parent.thread.title,
                        current: target.modelSelection,
                        pinned: false,
                        newThread: true,
                        ceiling: target.modelSelection,
                      });
                      return capable.has(routed.selection.instanceId)
                        ? routed.selection
                        : target.modelSelection;
                    }).pipe(Effect.orElseSucceed(() => target.modelSelection))
                  : target.modelSelection;
              yield* threadManagement
                .dispatch({
                  type: "thread.create",
                  createdBy: "agent",
                  creationSource: "mcp",
                  commandId: createCommandId,
                  threadId,
                  projectId: parent.thread.projectId,
                  title,
                  modelSelection,
                  runtimeMode,
                  interactionMode,
                  branch: parent.thread.branch,
                  worktreePath: parent.thread.worktreePath,
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to create thread ${index + 1}: ${errorMessage(error)}`,
                    ),
                  ),
                );
              if (request.prompt !== undefined) {
                yield* threadManagement
                  .dispatch({
                    type: "message.dispatch",
                    createdBy: "agent",
                    creationSource: "mcp",
                    commandId: stableCommandId({
                      scope,
                      requestKey: key,
                      operation: "dispatch-thread",
                      index,
                    }),
                    threadId,
                    senderThreadId: scope.threadId,
                    messageId: stableMessageId({
                      scope,
                      requestKey: key,
                      index,
                    }),
                    text: request.prompt,
                    attachments: [],
                    modelSelection,
                    dispatchMode: { type: "start_immediately" },
                  })
                  .pipe(
                    Effect.mapError((error) =>
                      failure(
                        "orchestration_error",
                        `Unable to start thread ${index + 1}: ${errorMessage(error)}`,
                      ),
                    ),
                  );
              }
              const projection = yield* loadProjection(threadId);
              const run = projection.runs.at(-1);
              yield* threadManagement
                .dispatch({
                  type: "thread.created.record",
                  commandId: stableCommandId({
                    scope,
                    requestKey: key,
                    operation: "record-created-thread",
                    index,
                  }),
                  parentThreadId: scope.threadId,
                  parentRunId: parentRun.id,
                  parentNodeId,
                  targetThreadId: threadId,
                  targetRunId: run?.id ?? null,
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to record thread ${index + 1} in the parent timeline: ${errorMessage(error)}`,
                    ),
                  ),
                );
              return {
                threadId,
                runId: run?.id ?? null,
                status: run?.status ?? "idle",
                title: projection.thread.title,
                createdBy: projection.thread.createdBy,
                creationSource: projection.thread.creationSource,
                providerInstanceId: target.modelSelection.instanceId,
                model: target.modelSelection.model,
              } satisfies OrchestratorMcpCreatedThread;
            }),
          { concurrency: 1 },
        );
        return { threads: created };
      }),
    listThreads: (scope, input) =>
      Effect.gen(function* () {
        yield* requireCapability(scope);
        const parent = yield* loadProjection(scope.threadId);
        const listedProjectId =
          input.projectId !== undefined && (yield* crossProjectReach)
            ? input.projectId
            : parent.thread.projectId;
        const projectThreads = yield* threadManagement
          .listProjectThreads({
            projectId: listedProjectId,
            includeSubagents: input.includeSubagents !== false,
          })
          .pipe(
            Effect.mapError((error) =>
              failure("orchestration_error", `Unable to list threads: ${errorMessage(error)}`),
            ),
          );
        const statuses = input.statuses === undefined ? null : new Set(input.statuses);
        const titleContains = input.titleContains?.toLocaleLowerCase();
        const filtered = projectThreads
          .filter(
            (thread) =>
              statuses === null || statuses.has(thread.activityRunStatus ?? thread.status),
          )
          .filter(
            (thread) =>
              input.settled === undefined || threadSettlement(thread).settled === input.settled,
          )
          .filter(
            (thread) =>
              titleContains === undefined ||
              thread.title.toLocaleLowerCase().includes(titleContains),
          );
        const cursor = input.cursor ?? 0;
        const limit = input.limit ?? DEFAULT_THREAD_LIST_LIMIT;
        const page = filtered.slice(cursor, cursor + limit);
        const nextCursor = cursor + page.length < filtered.length ? cursor + page.length : null;
        return {
          projectId: listedProjectId,
          currentThreadId: scope.threadId,
          threads: page.map(listItemFromShell),
          nextCursor,
          total: filtered.length,
        } satisfies OrchestratorMcpThreadListResult;
      }),
    readThread: (scope, input) =>
      Effect.gen(function* () {
        const { parent, target } = yield* loadReadableThread(scope, input.threadId);
        const view = input.view ?? "messages";
        const afterPosition = input.afterPosition ?? -1;
        const latest = input.latest === true && input.itemId === undefined;
        // "Where did it leave off" should cost a small model little: a few items, cut short.
        const limit =
          input.limit ?? (latest ? LATEST_THREAD_READ_LIMIT : DEFAULT_THREAD_READ_LIMIT);
        const maxChars =
          input.maxCharsPerItem ??
          (latest ? LATEST_THREAD_ITEM_MAX_CHARS : DEFAULT_THREAD_ITEM_MAX_CHARS);
        const timeline = yield* threadManagement
          .getTimelinePage(input.threadId, {
            afterPosition: latest ? -1 : afterPosition,
            limit,
            ...(latest ? { latest: true } : {}),
            view,
            ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
          })
          .pipe(Effect.mapError(threadManagementFailure));
        const page = timeline.items;
        const messageIdsByThread = new Map<ThreadId, Array<MessageId>>();
        for (const row of page) {
          if (row.item.type !== "user_message" && row.item.type !== "assistant_message") continue;
          const ids = messageIdsByThread.get(row.sourceThreadId) ?? [];
          ids.push(row.item.messageId);
          messageIdsByThread.set(row.sourceThreadId, ids);
        }
        const sourceMessages = yield* Effect.forEach(
          [...messageIdsByThread],
          ([threadId, messageIds]) =>
            threadManagement.getThreadRecords(threadId, ["messages"], { messageIds }).pipe(
              Effect.map((records) => [threadId, records.messages] as const),
              Effect.mapError(threadManagementFailure),
            ),
          { concurrency: 1 },
        );
        const messagesByThreadId = new Map(sourceMessages);
        const task = directAppOwnedChildTask(parent, target);
        if (task !== undefined && (input.textOffset ?? 0) === 0) {
          const transfer = parent.contextTransfers.find(
            (transfer) =>
              transfer.type === "subagent_result" &&
              transfer.sourceThreadId === target.thread.id &&
              transfer.targetThreadId === parent.thread.id,
          );
          const resultRunId = transfer?.sourcePoint.runId ?? delegatedTaskRun(target, task)?.id;
          const resultRunIds = resultRunId === undefined ? [] : [resultRunId];
          const resultRecords = yield* threadManagement
            .getThreadRecords(target.thread.id, ["messages", "turnItems"], {
              messageRoles: ["assistant"],
              messageRunIds: resultRunIds,
              turnItemRunIds: resultRunIds,
              turnItemTypes: ["assistant_message", "error"],
            })
            .pipe(Effect.mapError(threadManagementFailure));
          if (
            pageIncludesTerminalTaskResult({
              parent,
              page,
              task,
              target: { ...target, ...resultRecords },
              maxChars,
            })
          ) {
            yield* readTask(scope, task.id, false, true, "thread-read-acknowledge");
          }
        }
        return {
          thread: threadDetail(target, timeline.totalItems),
          recentRuns: target.runs
            .toSorted((left, right) => right.ordinal - left.ordinal)
            .slice(0, input.runLimit ?? DEFAULT_THREAD_RUN_LIMIT)
            .map(threadRun),
          items: page.map((row) =>
            timelineItem({
              row,
              maxChars,
              messagesByThreadId,
              ...(input.itemId === undefined ? {} : { textOffset: input.textOffset ?? 0 }),
            }),
          ),
          nextPosition: page.at(-1)?.position ?? null,
          hasMore: timeline.hasMore,
        } satisfies OrchestratorMcpThreadReadResult;
      }),
    publishToThread: (scope, input) =>
      Effect.gen(function* () {
        yield* requireOwnThread(scope);
        yield* loadProjection(scope.threadId);
        const identity = { scope, requestKey: input.clientRequestId, operation: "thread-publish" };
        const messageId = stableOperationMessageId(identity);
        yield* threadManagement
          .dispatch({
            type: "message.publish",
            commandId: stableCommandId(identity),
            threadId: scope.threadId,
            messageId,
            text: input.text,
          })
          .pipe(Effect.mapError((error) => failure("orchestration_error", errorMessage(error))));
        return { threadId: scope.threadId, messageId };
      }),
    sendToThread: (scope, input) =>
      Effect.gen(function* () {
        const { parent, target } = yield* loadScopedThread(scope, input.threadId);
        // A message to the caller's own thread reaches nobody: it lands as a user turn the same
        // agent answers, and an agent that is stuck repeats it until the queue is full of them.
        if (input.threadId === scope.threadId) {
          return yield* failure(
            "invalid_request",
            "t3_thread_send cannot target your own thread. Use t3_thread_publish to show the user a milestone or result without starting a turn, or say it in your final reply.",
          );
        }
        // A stuck sender once left 146 copies of one message waiting on a thread. A thread that
        // already has this many waiting gains nothing from another.
        const waiting = target.runs.filter((run) => run.status === "queued").length;
        if (waiting >= MAX_QUEUED_RUNS_FOR_AGENT_SEND) {
          return yield* failure(
            "invalid_request",
            `Thread ${input.threadId} already has ${waiting} messages waiting, so this one was not added. Do not send it again. Tell the user in your reply and end the turn.`,
          );
        }
        // Cross-project reach also lets a caller direct a thread with broader permissions.
        if (!(yield* crossProjectReach)) {
          yield* resolveRuntimeMode(parent.thread.runtimeMode, target.thread.runtimeMode);
          yield* resolveInteractionMode(
            parent.thread.interactionMode,
            target.thread.interactionMode,
          );
        }

        const mode = input.mode ?? "auto";
        const key = yield* requestKey(input.clientRequestId);
        const messageId = stableOperationMessageId({
          scope,
          requestKey: key,
          operation: "thread-send",
        });
        const result = yield* threadManagement
          .sendToThread({
            projectId: target.thread.projectId,
            commandId: stableCommandId({
              scope,
              requestKey: key,
              operation: "thread-send",
            }),
            threadId: input.threadId,
            senderThreadId: scope.threadId,
            messageId,
            text: input.message,
            attachments: [],
            mode,
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(
            Effect.mapError((error) =>
              isThreadManagementError(error)
                ? threadManagementFailure(error)
                : failure(
                    "orchestration_error",
                    `Unable to send to thread ${input.threadId}: ${errorMessage(error)}`,
                  ),
            ),
          );
        yield* expectCoordinatorReport({
          callerThreadId: scope.threadId,
          callerProjectId: parent.thread.projectId,
          sourceMessageId: messageId,
          recipientThreadId: input.threadId,
          recipientName: target.thread.title,
        });
        return {
          threadId: input.threadId,
          messageId,
          runId: result.run.id,
          status: result.run.status,
          delivery: result.delivery,
        } satisfies OrchestratorMcpThreadSendResult;
      }),
    waitForThread: (scope, input) =>
      Effect.gen(function* () {
        const { target } = yield* loadScopedThread(scope, input.threadId);
        const result = yield* threadManagement
          .waitForThread({
            projectId: target.thread.projectId,
            threadId: input.threadId,
            ...(input.runId === undefined ? {} : { runId: input.runId }),
            timeoutMs: Math.min(
              MAX_WAIT_TIMEOUT_MS,
              Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
            ),
          })
          .pipe(Effect.mapError(threadManagementFailure));
        return {
          threadId: input.threadId,
          runId: result.run?.id ?? null,
          status: result.run?.status ?? "idle",
          timedOut: result.timedOut,
        } satisfies OrchestratorMcpThreadWaitResult;
      }),
    interruptThread: (scope, input) =>
      Effect.gen(function* () {
        const { target } = yield* loadScopedThread(scope, input.threadId);
        const key = yield* requestKey(input.clientRequestId);
        const result = yield* threadManagement
          .interruptThread({
            projectId: target.thread.projectId,
            commandId: stableCommandId({
              scope,
              requestKey: key,
              operation: "thread-interrupt",
            }),
            threadId: input.threadId,
            ...(input.runId === undefined ? {} : { runId: input.runId }),
            ...(input.reason === undefined ? {} : { reason: input.reason }),
            ...(input.forServerRestart === true ? { forServerRestart: true } : {}),
          })
          .pipe(
            Effect.mapError((error) =>
              isThreadManagementError(error)
                ? threadManagementFailure(error)
                : failure(
                    "orchestration_error",
                    `Unable to interrupt thread ${input.threadId}: ${errorMessage(error)}`,
                  ),
            ),
          );
        if (result.type === "no_active_run") {
          return {
            threadId: input.threadId,
            runId: null,
            status: "no_active_run",
          } satisfies OrchestratorMcpThreadInterruptResult;
        }
        return {
          threadId: input.threadId,
          runId: result.run.id,
          status: result.type === "already_terminal" ? result.run.status : "interrupt_requested",
        } satisfies OrchestratorMcpThreadInterruptResult;
      }),
    executorStatus: (scope) =>
      Effect.gen(function* () {
        const parent = yield* loadProjection(scope.threadId);
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError((error) =>
            failure("orchestration_error", `Unable to read settings: ${errorMessage(error)}`),
          ),
        );
        const config = settings.plannerExecutor;
        const warm =
          config.executor === null
            ? null
            : findWarmExecutorSubagent({
                subagents: parent.subagents,
                modelSelection: config.executor,
              });
        let roundsCompleted = 0;
        if (warm?.childThreadId != null) {
          const childRecords = yield* threadManagement
            .getThreadRecords(warm.childThreadId, ["runs"])
            .pipe(Effect.catch(() => Effect.succeed(null)));
          roundsCompleted = childRecords?.runs.length ?? 0;
        }
        return {
          enabled: config.enabled && config.executor !== null,
          planner:
            config.planner === null
              ? null
              : {
                  providerInstanceId: config.planner.instanceId,
                  model: config.planner.model,
                },
          executor:
            config.executor === null
              ? null
              : {
                  providerInstanceId: config.executor.instanceId,
                  model: config.executor.model,
                },
          activeExecutorThreadId: warm?.childThreadId ?? null,
          roundsCompleted,
          maxRoundsPerTurn: config.maxRoundsPerTurn,
        } satisfies OrchestratorMcpExecutorStatusResult;
      }),
    executorStep: (scope, input) =>
      Effect.gen(function* () {
        yield* requireCapability(scope);
        const parent = yield* loadProjection(scope.threadId);
        if (isExecutorChildThread(parent.thread)) {
          return yield* failure(
            "capability_denied",
            "An Executor session cannot call executor_step recursively. Start your reply with NEEDS_REPLAN: <reason> to hand control back to the Planner.",
          );
        }
        const parentRun = parent.runs
          .filter((run) => run.status === "running" || run.status === "waiting")
          .toSorted((left, right) => right.ordinal - left.ordinal)[0];
        if (
          parentRun === undefined ||
          parentRun.rootNodeId === null ||
          parentRun.providerInstanceId !== scope.providerInstanceId
        ) {
          return yield* failure(
            "parent_not_active",
            "Executor steps require an active run owned by this MCP provider session.",
          );
        }

        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError((error) =>
            failure("orchestration_error", `Unable to read settings: ${errorMessage(error)}`),
          ),
        );
        const effective = resolveEffectivePlannerExecutor(settings);
        if (effective === null) {
          return yield* failure(
            "invalid_request",
            "Planner–Executor orchestrator is disabled or has no Executor model configured in Settings.",
          );
        }

        const providers = yield* loadProviders;
        const resolved = yield* resolveTarget({
          parent,
          target: {
            providerInstanceId: effective.executor.instanceId,
            model: effective.executor.model,
            ...(effective.executor.options === undefined
              ? {}
              : { options: effective.executor.options }),
          },
          providers,
        });

        const timeoutMs = Math.min(
          MAX_WAIT_TIMEOUT_MS,
          Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
        );
        const key = yield* requestKey(input.clientRequestId);
        const warmSubagent =
          input.resetSession === true
            ? null
            : findWarmExecutorSubagent({
                subagents: parent.subagents,
                modelSelection: resolved.modelSelection,
              });

        const toStepStatus = (
          rawStatus: OrchestratorMcpDelegateTaskResult["status"],
          summary: string | null,
        ): {
          readonly status: OrchestratorMcpExecutorStepStatus;
          readonly replanReason: string | null;
        } => {
          const outcome = parseExecutorOutcome(summary);
          if (rawStatus === "completed" && outcome.needsReplan) {
            return { status: "needs_replan", replanReason: outcome.replanReason };
          }
          if (rawStatus === "waiting") {
            return { status: "running", replanReason: null };
          }
          return { status: rawStatus, replanReason: outcome.replanReason };
        };

        // Warm session reuse: send a follow-up turn directly to the existing Executor child thread
        // so its native provider session and KV cache stay warm across Planner–Executor rounds.
        if (warmSubagent !== null && warmSubagent.childThreadId !== null) {
          const childThreadId = warmSubagent.childThreadId;
          const existingChildRuns = yield* threadManagement
            .getThreadRecords(childThreadId, ["runs"])
            .pipe(
              Effect.map((records) => records?.runs.length ?? 0),
              Effect.catch(() => Effect.succeed(0)),
            );
          const round = existingChildRuns + 1;
          const prompt = buildExecutorStepPrompt({
            task: input.task,
            ...(input.files === undefined ? {} : { files: input.files }),
            ...(input.verify === undefined ? {} : { verify: input.verify }),
            round,
            reusedSession: true,
          });
          const messageId = stableOperationMessageId({
            scope,
            requestKey: key,
            operation: "executor-step-send",
          });
          const sent = yield* threadManagement
            .sendToThread({
              projectId: parent.thread.projectId,
              commandId: stableCommandId({
                scope,
                requestKey: key,
                operation: "executor-step-send",
              }),
              threadId: childThreadId,
              senderThreadId: scope.threadId,
              messageId,
              text: prompt,
              attachments: [],
              mode: "queue",
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(
              Effect.mapError((error) =>
                isThreadManagementError(error)
                  ? threadManagementFailure(error)
                  : failure(
                      "orchestration_error",
                      `Unable to continue warm Executor session ${childThreadId}: ${errorMessage(error)}`,
                    ),
              ),
            );
          const waited = yield* threadManagement
            .waitForThread({
              projectId: parent.thread.projectId,
              threadId: childThreadId,
              runId: sent.run.id,
              timeoutMs,
            })
            .pipe(Effect.mapError(threadManagementFailure));
          const childRecords = yield* threadManagement
            .getThreadRecords(childThreadId, ["runs", "messages", "turnItems"], {
              messageRoles: ["assistant"],
              messageRunIds: [sent.run.id],
              turnItemRunIds: [sent.run.id],
              turnItemTypes: ["assistant_message", "error"],
            })
            .pipe(
              Effect.mapError((error) =>
                failure(
                  "orchestration_error",
                  `Unable to read Executor result for ${childThreadId}: ${errorMessage(error)}`,
                ),
              ),
            );
          const targetRun =
            childRecords?.runs.find((run) => run.id === sent.run.id) ?? waited.run ?? sent.run;
          const summary =
            childRecords === null ? null : subagentResultForRun(childRecords, targetRun).text;
          const rawStatus: OrchestratorMcpDelegateTaskResult["status"] =
            targetRun.status === "completed" ||
            targetRun.status === "failed" ||
            targetRun.status === "cancelled" ||
            targetRun.status === "interrupted"
              ? targetRun.status
              : targetRun.status === "queued"
                ? "queued"
                : "running";
          const mapped = toStepStatus(rawStatus, summary);
          return {
            executorThreadId: childThreadId,
            taskId: warmSubagent.id,
            runId: targetRun.id,
            round,
            reusedSession: true,
            status: waited.timedOut ? "running" : mapped.status,
            providerInstanceId: resolved.modelSelection.instanceId,
            model: resolved.modelSelection.model,
            summary,
            replanReason: waited.timedOut ? null : mapped.replanReason,
            waitTimedOut: waited.timedOut,
          } satisfies OrchestratorMcpExecutorStepResult;
        }

        // Fresh warm Executor spawn in the exact same checkout as the Planner.
        const commandId = stableCommandId({
          scope,
          requestKey: key,
          operation: "executor-step-spawn",
        });
        const prompt = buildExecutorStepPrompt({
          task: input.task,
          ...(input.files === undefined ? {} : { files: input.files }),
          ...(input.verify === undefined ? {} : { verify: input.verify }),
          round: 1,
          reusedSession: false,
        });
        const dispatched = yield* threadManagement
          .dispatch({
            type: "delegated_task.request",
            createdBy: "agent",
            creationSource: "mcp",
            commandId,
            parentThreadId: scope.threadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId,
            task: prompt,
            title: buildExecutorThreadTitle(parent.thread.title),
            modelSelection: resolved.modelSelection,
            runtimeMode: parent.thread.runtimeMode,
            interactionMode: parent.thread.interactionMode,
            completionWake: "settled_only",
          })
          .pipe(
            Effect.mapError((error) =>
              failure(
                "orchestration_error",
                `Unable to start Executor session: ${errorMessage(error)}`,
              ),
            ),
          );
        const taskEvent = dispatched.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.origin === "app_owned",
        );
        if (taskEvent?.event.type !== "subagent.updated") {
          return yield* failure(
            "orchestration_error",
            "Executor spawn command did not produce a subagent projection.",
          );
        }
        const taskId = taskEvent.event.payload.id;
        const waited = yield* waitForTask(scope, taskId, timeoutMs);
        if (Option.isSome(waited)) {
          const mapped = toStepStatus(waited.value.status, waited.value.summary);
          return {
            executorThreadId: waited.value.childThreadId,
            taskId: waited.value.taskId,
            runId: waited.value.childRunId,
            round: 1,
            reusedSession: false,
            status: mapped.status,
            providerInstanceId: waited.value.providerInstanceId,
            model: waited.value.model,
            summary: waited.value.summary,
            replanReason: mapped.replanReason,
            waitTimedOut: false,
          } satisfies OrchestratorMcpExecutorStepResult;
        }
        // Timed out waiting: upgrade wake policy so completion still notifies the parent.
        yield* threadManagement
          .dispatch({
            type: "delegated_task.wake-policy",
            commandId: stableCommandId({
              scope,
              requestKey: key,
              operation: "executor-step-wake-policy",
            }),
            parentThreadId: scope.threadId,
            taskId,
            completionWake: "always",
          })
          .pipe(Effect.catch(() => Effect.void));
        const timedOutTask = yield* readTask(scope, taskId, true);
        return {
          executorThreadId: timedOutTask.childThreadId,
          taskId: timedOutTask.taskId,
          runId: timedOutTask.childRunId,
          round: 1,
          reusedSession: false,
          status: "running",
          providerInstanceId: timedOutTask.providerInstanceId,
          model: timedOutTask.model,
          summary: timedOutTask.summary,
          replanReason: null,
          waitTimedOut: true,
        } satisfies OrchestratorMcpExecutorStepResult;
      }),
  });
});

export const layer: Layer.Layer<
  OrchestratorMcpService,
  never,
  | Crypto.Crypto
  | ThreadManagementService.ThreadManagementService
  | ServerSettings.ServerSettingsService
  | ProviderRegistry.ProviderRegistry
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ScheduledTaskService.ScheduledTaskService
> = Layer.effect(OrchestratorMcpService, make);
