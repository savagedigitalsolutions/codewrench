import { OrchestratorMcpFailure } from "@t3tools/contracts";
import { OrchestratorToolkit } from "./tools.ts";
import * as Effect from "effect/Effect";

import * as AgentApprovalsMcpService from "../../AgentApprovalsMcpService.ts";
import * as AgentGoalsMcpService from "../../AgentGoalsMcpService.ts";
import * as AgentSecretsMcpService from "../../AgentSecretsMcpService.ts";
import * as AgentTeamMcpService from "../../AgentTeamMcpService.ts";
import * as McpGuardrails from "../../McpGuardrails.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";
import { refuseDirectorWorker } from "../../directorWorkers.ts";

const handlers = {
  orchestrator_capabilities: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.capabilities(scope, input);
    }),
  delegate_task: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      yield* refuseDirectorWorker(scope, "delegate_task");
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.delegateTask(scope, input);
    }),
  executor_step: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      yield* refuseDirectorWorker(scope, "executor_step");
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.executorStep(scope, input);
    }),
  executor_status: () =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.executorStatus(scope);
    }),
  task_status: ({ taskId }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.taskStatus(scope, taskId);
    }),
  task_cancel: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.cancelTask(scope, input);
    }),
  schedule_task: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      yield* refuseDirectorWorker(scope, "schedule_task");
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.scheduleTask(scope, input);
    }),
  list_scheduled_tasks: () =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.listScheduledTasks(scope);
    }),
  update_scheduled_task: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      yield* refuseDirectorWorker(scope, "update_scheduled_task");
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.updateScheduledTask(scope, input);
    }),
  delete_scheduled_task: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      yield* refuseDirectorWorker(scope, "delete_scheduled_task");
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.deleteScheduledTask(scope, input);
    }),
  create_threads: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      yield* refuseDirectorWorker(scope, "create_threads");
      const launchDecision = McpGuardrails.guardThreadLaunch(scope, {
        tool: "create_threads",
        count: input.threads.length,
        ...(input.clientRequestId !== undefined ? { clientRequestId: input.clientRequestId } : {}),
      });
      if (!launchDecision.allowed) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: launchDecision.message,
        });
      }
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const result = yield* service.createThreads(scope, input);
      McpGuardrails.recordThreadLaunch(scope, {
        tool: "create_threads",
        count: input.threads.length,
        ...(input.clientRequestId !== undefined ? { clientRequestId: input.clientRequestId } : {}),
      });
      return result;
    }),
  t3_thread_list: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.listThreads(scope, input);
    }),
  t3_thread_read: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.readThread(scope, input);
    }),
  t3_thread_update: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
      return yield* service.update(scope, input);
    }),
  ask_user: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
      return yield* service.askUser(scope, input);
    }),
  t3_thread_publish: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.publishToThread(scope, input);
    }),
  t3_thread_send: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      yield* refuseDirectorWorker(scope, "t3_thread_send");
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.sendToThread(scope, input);
    }),
  t3_thread_wait: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.waitForThread(scope, input);
    }),
  t3_thread_interrupt: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.interruptThread(scope, input);
    }),
  agent_list: () =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* AgentTeamMcpService.AgentTeamMcpService;
      return yield* service.list(scope);
    }),
  agent_send: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      yield* refuseDirectorWorker(scope, "agent_send");
      const service = yield* AgentTeamMcpService.AgentTeamMcpService;
      return yield* service.send(scope, input);
    }),
  agent_create: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      yield* refuseDirectorWorker(scope, "agent_create");
      const service = yield* AgentTeamMcpService.AgentTeamMcpService;
      return yield* service.create(scope, input);
    }),
  goal_list: () =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* AgentGoalsMcpService.AgentGoalsMcpService;
      return yield* service.list(scope);
    }),
  goal_set: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      yield* refuseDirectorWorker(scope, "goal_set");
      const service = yield* AgentGoalsMcpService.AgentGoalsMcpService;
      return yield* service.set(scope, input);
    }),
  goal_set_status: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* AgentGoalsMcpService.AgentGoalsMcpService;
      return yield* service.setStatus(scope, input);
    }),
  report_checkin: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* AgentGoalsMcpService.AgentGoalsMcpService;
      return yield* service.reportCheckIn(scope, input);
    }),
  secret_request: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* AgentSecretsMcpService.AgentSecretsMcpService;
      return yield* service.request(scope, input);
    }),
  secret_list: () =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* AgentSecretsMcpService.AgentSecretsMcpService;
      return yield* service.list(scope);
    }),
  secret_file: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* AgentSecretsMcpService.AgentSecretsMcpService;
      return yield* service.file(scope, input);
    }),
  spend_request: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* AgentApprovalsMcpService.AgentApprovalsMcpService;
      return yield* service.spendRequest(scope, input);
    }),
  spend_status: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* AgentApprovalsMcpService.AgentApprovalsMcpService;
      return yield* service.spendStatus(scope, input);
    }),
  sign_in_needed: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* AgentApprovalsMcpService.AgentApprovalsMcpService;
      return yield* service.signInNeeded(scope, input);
    }),
} satisfies Parameters<typeof OrchestratorToolkit.toLayer>[0];

export const OrchestratorToolkitHandlersLive = OrchestratorToolkit.toLayer(handlers);
