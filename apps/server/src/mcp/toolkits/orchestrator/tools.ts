import {
  OrchestratorMcpThreadPublishInput,
  OrchestratorMcpThreadPublishResult,
} from "@t3tools/contracts";
import {
  AgentTeamListResult,
  AgentTeamCreateInput,
  AgentTeamCreateResult,
  AgentTeamSendInput,
  AgentTeamSendResult,
  SignInNeededMcpInput,
  SignInNeededMcpResult,
  SpendRequestMcpInput,
  SpendRequestMcpResult,
  SpendStatusMcpInput,
  AgentSecretMcpFileInput,
  AgentSecretMcpFileResult,
  AgentSecretMcpListResult,
  AgentSecretMcpRequestInput,
  AgentSecretMcpRequestResult,
  AgentGoalMcpListResult,
  AgentGoalMcpReportCheckInInput,
  AgentGoalMcpReportCheckInResult,
  AgentGoalMcpResult,
  AgentGoalMcpSetInput,
  AgentGoalMcpSetStatusInput,
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpCreateThreadsInput,
  OrchestratorMcpCreateThreadsResult,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpExecutorStatusResult,
  OrchestratorMcpExecutorStepInput,
  OrchestratorMcpExecutorStepResult,
  OrchestratorMcpDeleteScheduledTaskInput,
  OrchestratorMcpDeleteScheduledTaskResult,
  OrchestratorMcpFailure,
  OrchestratorMcpListScheduledTasksResult,
  OrchestratorMcpScheduleTaskInput,
  OrchestratorMcpScheduleTaskResult,
  OrchestratorMcpTaskCancelInput,
  OrchestratorMcpTaskCancelResult,
  OrchestratorMcpUpdateScheduledTaskInput,
  OrchestratorMcpTaskStatusInput,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadListInput,
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
  ThreadMetadataMcpUpdateInput,
  AskUserMcpInput,
  AskUserMcpResult,
  ThreadMetadataMcpUpdateResult,
} from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/unstable/ai";

import * as AgentApprovalsMcpService from "../../AgentApprovalsMcpService.ts";
import * as AgentGoalsMcpService from "../../AgentGoalsMcpService.ts";
import * as AgentSecretsMcpService from "../../AgentSecretsMcpService.ts";
import * as AgentTeamMcpService from "../../AgentTeamMcpService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  OrchestratorMcpService.OrchestratorMcpService,
];
const threadMetadataDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadMetadataMcpService.ThreadMetadataMcpService,
];

const agentGoalDependencies = [
  McpInvocationContext.McpInvocationContext,
  AgentGoalsMcpService.AgentGoalsMcpService,
];

const agentTeamDependencies = [
  McpInvocationContext.McpInvocationContext,
  AgentTeamMcpService.AgentTeamMcpService,
];

const agentApprovalDependencies = [
  McpInvocationContext.McpInvocationContext,
  AgentApprovalsMcpService.AgentApprovalsMcpService,
];

const agentSecretDependencies = [
  McpInvocationContext.McpInvocationContext,
  AgentSecretsMcpService.AgentSecretsMcpService,
];

const OrchestratorCapabilitiesTool = Tool.make("orchestrator_capabilities", {
  description:
    'List provider instances and models from the same live catalog as the composer, including custom models, plus this thread\'s inherited settings. choices maps each model option to its values, catalog default starred: {"effort":"low|medium*|high"} is selected as options:[{"id":"effort","value":"high"}]. Omitted options inherit this thread\'s only on its own instance and model; otherwise they take the default. legacyModels are valid ids listed without options. An instance that cannot run child work lists no models. detail:"full" returns every model with full option descriptors. For a subagent in its own worktree, use delegate_task with workspaceStrategy.',
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Get orchestration capabilities")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const DelegateTaskTool = Tool.make("delegate_task", {
  description:
    'Delegate one task to a CodeWrench-owned child agent/subagent of THIS thread and run it with only the supplied task prompt, without copying parent conversation history. Use role architect, builder, design_reviewer, qa or independent_verifier for evidence-based handoffs. Only activity.phase lost_start can be reassigned once with recoverTaskId in the same workspace. Never duplicate held, quiet or waiting work. Choose providers and models from orchestrator_capabilities, which uses the same live catalog as the composer. Prefer native subagent tools for same-provider work only when they support the chosen model. Use this for any model missing from the native tool, including same-provider work, for cross-provider work, or for explicitly CodeWrench-owned child tasks. The childThreadId is backing storage, not an ordinary top-level thread. Provider, model, model options (see orchestrator_capabilities), runtime mode, and interaction mode inherit unless target overrides them. Prefer mode=\'async\' for long work; mode=\'wait\' blocks until completion or timeout. timeoutMs on mode=wait is only the parent\'s wait budget and does not cancel the child. waitTimedOut on that wait call means the timeout fired; keep that taskId and read status on later task_status. An async child\'s completion wakes this thread through a notification, steered into active turns where supported or queued otherwise, so end the turn instead of polling or spawning watchers; use task_status only when the result is needed mid-turn. For implementation, a PR or a PR stack that needs its own worktree, set workspaceStrategy: the child gets that branch and worktree before it starts and stays a subagent of this thread, while this thread\'s checkout is untouched. Example: {"task":"Implement the cleanup and open a PR against feature/base.","workspaceStrategy":{"type":"worktree","baseRef":"feature/base","branch":"feature/ui-cleanup","startFromOrigin":false},"mode":"async","clientRequestId":"ui-cleanup-1"}. Use {type:\'existing_worktree\',worktreePath:\'/absolute/path\'} to reuse a checkout. The branch must not exist yet. If the worktree cannot be made, the call fails and no task is created. Omitted workspaceStrategy keeps the child in this thread\'s checkout. Use this instead of t3_thread_launch or create_threads unless the user explicitly asked for a separate top-level thread.',
  parameters: OrchestratorMcpDelegateTaskInput,
  success: OrchestratorMcpDelegateTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Delegate a child task")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const TaskStatusTool = Tool.make("task_status", {
  description:
    "Read a CodeWrench-owned delegated task created by this parent thread. childRunId identifies the original delegated run. workState distinguishes working, waiting_for_children, and result_available; a completed turn with live nested work is not a completed task. summary is the final task result, including provider errors on failure, and remains stable after publication. hasPendingChildRuns reports later queued or executing turns; latestTerminal* provides later non-monitor turn results. Reading a terminal result acknowledges its automatic parent delivery.",
  parameters: OrchestratorMcpTaskStatusInput,
  success: OrchestratorMcpDelegateTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Get delegated task status")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const TaskCancelTool = Tool.make("task_cancel", {
  description:
    "Request interruption of an active CodeWrench-owned delegated task and dispose its automatic parent delivery. Completed task results remain available.",
  parameters: OrchestratorMcpTaskCancelInput,
  success: OrchestratorMcpTaskCancelResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Cancel delegated task")
  .annotate(Tool.Destructive, true);

export const ScheduleTaskTool = Tool.make("schedule_task", {
  description:
    "Create persistent recurring work in the app scheduler, which runs even when no turn is active. Pass schedule as a STRUCTURED OBJECT, never JSON text: {type:'interval', everyMs:3600000} means hourly; {type:'fixed_time', timeOfDay:'09:00', weekdays:[1,2,3,4,5]} means weekday mornings. By default (bindToCurrentThread=false) runs execute in a reusable scheduled automation thread kept out of the sidebar unless it needs input or fails; pass bindToCurrentThread=true only when each run should post directly back into THIS conversation thread. Runtime settings inherit from this thread. Omit target (and optionally pass jobKind: planning, build, review, copy, research, sweep) so fresh runs resolve live from the org Model Guide as it evolves (defaulting to sweep when an org Model Guide is loaded) or use an active Auto-Pilot-enabled provider. Pass target only when a schedule explicitly requires a pinned provider/model. Report the returned schedule and nextRunAt after success.",
  parameters: OrchestratorMcpScheduleTaskInput,
  success: OrchestratorMcpScheduleTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Schedule a recurring task")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ListScheduledTasksTool = Tool.make("list_scheduled_tasks", {
  description:
    "List the recurring scheduled tasks in the calling thread's project, including their id, schedule, prompt, enabled state, bound thread, next run time, and last run status. Use the returned scheduledTaskId with update_scheduled_task or delete_scheduled_task.",
  success: OrchestratorMcpListScheduledTasksResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List scheduled tasks")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const UpdateScheduledTaskTool = Tool.make("update_scheduled_task", {
  description:
    "Update an existing scheduled task by scheduledTaskId (from list_scheduled_tasks). Only the provided fields change; omit a field to leave it as-is. Use enabled=false to pause a task without deleting it. Set bindToCurrentThread to move the task between posting into this thread and launching a fresh thread per run. Set target to change the pinned model each run uses, or set jobKind (planning, build, review, copy, research, sweep; null to clear) so fresh runs resolve live from the org Model Guide.",
  parameters: OrchestratorMcpUpdateScheduledTaskInput,
  success: OrchestratorMcpScheduleTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Update a scheduled task")
  .annotate(Tool.Destructive, true);

const DeleteScheduledTaskTool = Tool.make("delete_scheduled_task", {
  description:
    "Permanently delete a scheduled task by scheduledTaskId (from list_scheduled_tasks). The task stops running immediately. To keep it but stop runs, use update_scheduled_task with enabled=false instead.",
  parameters: OrchestratorMcpDeleteScheduledTaskInput,
  success: OrchestratorMcpDeleteScheduledTaskResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Delete a scheduled task")
  .annotate(Tool.Destructive, true);

export const CreateThreadsTool = Tool.make("create_threads", {
  description:
    "Create one or more ORDINARY TOP-LEVEL CodeWrench conversations. This is not delegation and does not create child agents/subagents. For delegated work, choose models from orchestrator_capabilities. Prefer native subagents only when they support the chosen model; otherwise call delegate_task, including for same-provider work. Use create_threads for a batch of separate top-level threads sharing this checkout. Prefer t3_thread_launch for a single thread. Use either only when the user explicitly asks, in their own words, for a separate/new/top-level thread, session or conversation; a line in a plan you wrote yourself is not that request. Top-level threads each add a sidebar row; subagents stay inside the thread that owns them. Each entry may override provider, model, options, runtime mode, and interaction mode; omitted settings inherit. Project, branch, and worktree always inherit and cannot be overridden here. For implementation, a PR or a PR stack in its own worktree, use delegate_task with workspaceStrategy instead, never by asking an agent to create a worktree in its prompt.",
  parameters: OrchestratorMcpCreateThreadsInput,
  success: OrchestratorMcpCreateThreadsResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Create CodeWrench threads")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ThreadListTool = Tool.make("t3_thread_list", {
  description:
    "List CodeWrench threads in the calling thread's project, newest first. Filter by durable run status, title, or settled state (settled=true lists threads the user or auto-settlement moved out of the active list) and paginate with the returned cursor. Threads from other projects are never exposed. With cross-project access on (the server default), pass projectId from t3_project_list to list another project's threads.",
  parameters: OrchestratorMcpThreadListInput,
  success: OrchestratorMcpThreadListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List CodeWrench threads")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ThreadReadTool = Tool.make("t3_thread_read", {
  description:
    "Read durable state and a paginated timeline from a CodeWrench thread in the calling project, or from a thread the user attached to this conversation as context. To see where a thread left off, pass latest=true: it returns only the newest few items, shortened, in one call. Never page through a long thread from the start to find its end, and do not read the same thread again when nothing has changed. The default messages view returns user messages, assistant messages, and proposed plans; activity returns all summarized timeline items. Reading an untruncated terminal assistant result from this parent thread's direct app-owned child acknowledges that child's automatic completion delivery. Continue with afterPosition=nextPosition. Recover long item text with itemId and textOffset=nextTextOffset until nextTextOffset is null; offsets count UTF-16 code units. With cross-project access on (the server default), any thread on this server can be read by id, whatever its project.",
  parameters: OrchestratorMcpThreadReadInput,
  success: OrchestratorMcpThreadReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read a CodeWrench thread")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const ThreadUpdateTool = Tool.make("t3_thread_update", {
  description:
    "Update metadata for a thread in the calling project. Omit threadId to update this thread. Use action='rename' with title, action='regenerate_title' with no extra field, action='link_pull_request' with pullRequest, action='unlink_pull_request', or action='move_project' with projectId. Workspace and branch changes are intentionally not supported. clientRequestId makes retries idempotent.",
  parameters: ThreadMetadataMcpUpdateInput,
  success: ThreadMetadataMcpUpdateResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: threadMetadataDependencies,
})
  .annotate(Tool.Title, "Update CodeWrench thread metadata")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false);

const AskUserTool = Tool.make("ask_user", {
  description:
    "Ask the user a question in YOUR CURRENT thread when you need their decision or input to continue. The user sees it as a question card, the thread is marked as waiting on them, and it stays open after your turn ends and across restarts until they answer or dismiss it. This returns at once with status 'asked': finish your turn now; their answer arrives as their next message. Use this instead of ending a turn with a question in prose. Give each question enough context to answer on its own, a short header, and options when there are clear choices (they can always write their own answer). Do not use it for rhetorical questions or progress updates.",
  parameters: AskUserMcpInput,
  success: AskUserMcpResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: threadMetadataDependencies,
})
  .annotate(Tool.Title, "Ask the user a question")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ThreadPublishTool = Tool.make("t3_thread_publish", {
  description:
    "Publish a user-facing milestone or result in YOUR CURRENT thread, without starting, queuing, or steering a provider turn. Use for meaningful updates the user should see; routine coordination belongs in activity. Reuse clientRequestId when retrying to avoid duplicate messages.",
  parameters: OrchestratorMcpThreadPublishInput,
  success: OrchestratorMcpThreadPublishResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Publish a milestone in this conversation")
  .annotate(Tool.Idempotent, true);

const ThreadSendTool = Tool.make("t3_thread_send", {
  description:
    "Send a message to another CodeWrench thread in the calling project; the calling thread itself is refused. mode='auto' starts an idle thread, steers a fully active turn, or queues behind a turn that is not yet steerable. Use queue for a separate follow-up turn, steer for an in-flight update, or restart to interrupt-and-restart the active turn. clientRequestId makes retries idempotent. With cross-project access on (the server default), the target may be any thread on this server, in any project and with any permission mode.",
  parameters: OrchestratorMcpThreadSendInput,
  success: OrchestratorMcpThreadSendResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Send to a CodeWrench thread")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ThreadWaitTool = Tool.make("t3_thread_wait", {
  description:
    "Wait for a CodeWrench thread run to reach a terminal durable state. Without runId, the latest run at call time is selected; an idle thread returns immediately. Timeout does not interrupt work, so call again or use t3_thread_read/list after timedOut=true. Waiting reports status only and does not acknowledge a delegated result.",
  parameters: OrchestratorMcpThreadWaitInput,
  success: OrchestratorMcpThreadWaitResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Wait for a CodeWrench thread")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ThreadInterruptTool = Tool.make("t3_thread_interrupt", {
  description:
    "Request interruption of a running turn in a CodeWrench thread in the calling project. Without runId, the newest interruptible run is selected. Terminal runs and threads without an active turn return without another side effect. Set forServerRestart only when stopping work for a planned server restart: startup then continues that run once, with a note to check half-finished outside actions. A person's stop never sets it, and such runs are never resumed. clientRequestId makes retries idempotent.",
  parameters: OrchestratorMcpThreadInterruptInput,
  success: OrchestratorMcpThreadInterruptResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Interrupt a CodeWrench thread")
  .annotate(Tool.Destructive, true);

export const AgentListTool = Tool.make("agent_list", {
  description:
    "List the agents on this server: id, name, a one-line role, status (idle, working, needs_input, failed, or not_started when it has no conversation yet), its current active goal title if any, and isYou for your own entry. Archived agents are left out and instructions are never returned beyond a short excerpt. Use a name or agentId from here with agent_send.",
  success: AgentTeamListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: agentTeamDependencies,
})
  .annotate(Tool.Title, "List agents")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const AgentSendTool = Tool.make("agent_send", {
  description:
    'Assign work, give feedback, or redirect another agent by name or id (see agent_list). Its first assignment automatically prepares its own conversation and personal workspace; an idle agent starts, a working one is queued or steered. Include the task, relevant context, and completion criteria. By default (awaitReply true) its final message comes back automatically as "Reply from agent <name>" and wakes you; failures also report back. Pass awaitReply false for a message that needs no answer. Use mode="steer" to redirect active work. You cannot message yourself, and a chain of agent messages is cut off after 3 hops. An unknown or ambiguous name is refused with the closest matches. clientRequestId makes retries idempotent.',
  parameters: AgentTeamSendInput,
  success: AgentTeamSendResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: agentTeamDependencies,
})
  .annotate(Tool.Title, "Message an agent")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const AgentCreateTool = Tool.make("agent_create", {
  description:
    "Create a persistent teammate with its own visible agent profile, instructions, personal workspace, and conversation, and start its first assignment. Use this when the user asks to create another bot/agent; use delegate_task for a temporary child task. Choose a suitable modelSelection from orchestrator_capabilities or inherit the caller's model. Supply the work remaining, relevant evidence, and completion criteria in message; historical approvals do not become new permission. The final result returns automatically to you. Keep the returned agentId/threadId for agent_send, t3_thread_read, and t3_thread_interrupt. Reuse clientRequestId on retries: one creation key creates one agent and one initial assignment. No recurring schedule is created.",
  parameters: AgentTeamCreateInput,
  success: AgentTeamCreateResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: agentTeamDependencies,
})
  .annotate(Tool.Title, "Create and start an agent")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Idempotent, true);

const GoalListTool = Tool.make("goal_list", {
  description:
    "List the standing goals of this thread's agent: id, title, outcome, schedule, autonomy, and status (active, paused or done). Use the returned goalId with goal_set, goal_set_status and report_checkin.",
  success: AgentGoalMcpListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: agentGoalDependencies,
})
  .annotate(Tool.Title, "List standing goals")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const GoalSetTool = Tool.make("goal_set", {
  description:
    "Create or edit a standing goal. The agent gets a turn on the schedule and must finish it with report_checkin. Leave out goalId to create a goal; pass a goalId from goal_list to edit it. Give a short title, the outcome in plain words, and a schedule as a STRUCTURED OBJECT such as {type:'interval', everyMs:86400000} (daily) or {type:'fixed_time', timeOfDay:'09:00'}. autonomy is propose (default, plan and report only), act_and_report, or act_freely. Report the returned goal id and status.",
  parameters: AgentGoalMcpSetInput,
  success: AgentGoalMcpResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: agentGoalDependencies,
})
  .annotate(Tool.Title, "Create or edit a goal")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const GoalSetStatusTool = Tool.make("goal_set_status", {
  description:
    "Change a standing goal's status by goalId (from goal_list). paused stops its scheduled turns until it is resumed with active; done ends the goal. Use report_checkin with done=true when you finish a goal yourself.",
  parameters: AgentGoalMcpSetStatusInput,
  success: AgentGoalMcpResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: agentGoalDependencies,
})
  .annotate(Tool.Title, "Change a goal's status")
  .annotate(Tool.Destructive, true);

const ReportCheckInTool = Tool.make("report_checkin", {
  description:
    "File your check-in for a standing goal. Call this once at the end of every goal turn, with the goalId from the turn's instructions. summary: what you did and what you found, in a few plain sentences. needsFromOwner: only if you need a decision or input from the owner. done: true only if the goal's outcome is fully achieved. The owner then approves, redirects or dismisses it. Calling again for the same turn replaces your earlier check-in while the owner has not reviewed it.",
  parameters: AgentGoalMcpReportCheckInInput,
  success: AgentGoalMcpReportCheckInResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: agentGoalDependencies,
})
  .annotate(Tool.Title, "File a goal check-in")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const SecretRequestTool = Tool.make("secret_request", {
  description:
    "Ask the owner for a secret you need in this session or managed agent, such as an API key, password, or login credential. The owner sees a secure pop-up and types the value; it is kept out of this conversation. This returns at once with status 'requested': finish your turn now, because you will be told in a later message when the owner answers (or declines). If a secret with this name already exists the status is 'available' and you can use it straight away; pass replace=true to ask again, for example because the stored one stopped working. name is an ENV_VAR style name such as STRIPE_API_KEY. suggestedOrigin may name the site the secret is for; the owner decides whether to limit the secret to it. If the owner declines, do not ask for the same secret again for 10 minutes. If the owner approves each use of an existing secret, the status is 'approval_needed': the owner gets a card, and you are told when they answer. Do not ask for a secret in chat instead. Never ask the user to type a card number, security code or ID number: CodeWrench refuses to store them.",
  parameters: AgentSecretMcpRequestInput,
  success: AgentSecretMcpRequestResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: agentSecretDependencies,
})
  .annotate(Tool.Title, "Ask the owner for a secret")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const SecretListTool = Tool.make("secret_list", {
  description:
    "List the secrets the owner gave this agent: name, label, kind and the sites the owner limited each to (empty means any site). The list does not include the values. Use a name with secret_file or with preview_type's secretName.",
  success: AgentSecretMcpListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: agentSecretDependencies,
})
  .annotate(Tool.Title, "List secrets")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const SecretFileTool = Tool.make("secret_file", {
  description:
    'Write one of your secrets to a file and return its absolute path. The file is readable only by the user the server runs as, which is the user your own commands run as, so it is private from other accounts but not from you. It does not return the value. Reference the file from commands, for example API_KEY="$(cat <path>)" some-command, so the shell reads the value and you do not. Do not print, echo, log, commit, paste or write the value anywhere, and do not copy the file into the project. Calling it again returns the same path. Some secrets need the owner to approve each use: then give purpose (what you will do with it), and if the owner has not allowed it yet nothing is written, a card asks the owner, and you are told in a later message when they answer; finish your turn and call secret_file again then. Such a file is removed after about 10 minutes.',
  parameters: AgentSecretMcpFileInput,
  success: AgentSecretMcpFileResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: agentSecretDependencies,
})
  .annotate(Tool.Title, "Get a secret's file")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const SpendRequestTool = Tool.make("spend_request", {
  description:
    "Ask the owner before anything that costs money: a purchase, a paid placement, a top-up, a fee. No purchase without an approved spend_request. The owner sees a card with the amount, payee, purpose and link and answers Approve or Not now. This returns at once with status 'pending': finish your turn, because you will be told in a later message when the owner answers; spend_status reads the answer. Approval only records the owner's yes; it never pays, and it never gives you card details. Never ask the user to type a card number, security code or ID number, and never put one in these fields.",
  parameters: SpendRequestMcpInput,
  success: SpendRequestMcpResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: agentApprovalDependencies,
})
  .annotate(Tool.Title, "Ask the owner to approve a spend")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const SpendStatusTool = Tool.make("spend_status", {
  description:
    "Read the owner's answer to one of your spend requests: pending, approved, denied or expired, with the time and the owner's own words if they wrote any. Do not buy anything unless the status is approved.",
  parameters: SpendStatusMcpInput,
  success: SpendRequestMcpResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: agentApprovalDependencies,
})
  .annotate(Tool.Title, "Read a spend request's answer")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const SignInNeededTool = Tool.make("sign_in_needed", {
  description:
    "Tell the owner you hit a sign-in page, a 2FA code or a CAPTCHA. The owner gets a card above the message box in this conversation (also in Tasks > Needs you) that opens the page so they can sign in themselves. Pass the page url, and your tabId for a preview tab or computer: true when the page is on your computer. Which browser the owner signs in to: while the shared browser is on, the card always opens the shared browser (the one your preview_* tools use for web addresses), whatever you pass; otherwise your own computer with computer: true, or your preview tab. The result's ownerSees names it. A sign-in in one browser is not visible in the other, so when you are told the owner is done, check with the tools that drive that browser (preview_* for the shared browser or a preview tab, the computer tool for your own computer) before you say whether it worked. This returns at once: finish your turn, and you will be told in a later message when the owner is done. Never ask for, read out or type a password yourself; only retrieve and enter an email verification or 2FA code (without echoing or logging it) when seat policy allows it, and never on bank, card, lender, brokerage or IRS sites.",
  parameters: SignInNeededMcpInput,
  success: SignInNeededMcpResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: agentApprovalDependencies,
})
  .annotate(Tool.Title, "Ask the owner to sign in")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ExecutorStepTool = Tool.make("executor_step", {
  description:
    "Delegate a bounded execution batch (codebase searches, edits, builds, or tests) mid-turn to this thread's warm persistent Executor model sharing the exact same workspace checkout. Reuses the same Executor session across calls to preserve working context and cache (pass resetSession:true only to start fresh). If the Executor hits an architectural ambiguity or conflict, it returns status:'needs_replan' with replanReason so you can adjust the plan and continue mid-turn.",
  parameters: OrchestratorMcpExecutorStepInput,
  success: OrchestratorMcpExecutorStepResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Run mid-turn Executor step")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Idempotent, true);

const ExecutorStatusTool = Tool.make("executor_status", {
  description:
    "Read the current Planner–Executor orchestrator configuration and warm Executor session status for this thread.",
  success: OrchestratorMcpExecutorStatusResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read Planner–Executor status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const OrchestratorToolkit = Toolkit.make(
  OrchestratorCapabilitiesTool,
  DelegateTaskTool,
  ExecutorStepTool,
  ExecutorStatusTool,
  TaskStatusTool,
  TaskCancelTool,
  ScheduleTaskTool,
  ListScheduledTasksTool,
  UpdateScheduledTaskTool,
  DeleteScheduledTaskTool,
  CreateThreadsTool,
  ThreadListTool,
  ThreadReadTool,
  ThreadUpdateTool,
  AskUserTool,
  ThreadSendTool,
  ThreadPublishTool,
  ThreadWaitTool,
  ThreadInterruptTool,
  AgentListTool,
  AgentSendTool,
  AgentCreateTool,
  GoalListTool,
  GoalSetTool,
  GoalSetStatusTool,
  ReportCheckInTool,
  SecretRequestTool,
  SecretListTool,
  SecretFileTool,
  SpendRequestTool,
  SpendStatusTool,
  SignInNeededTool,
);
