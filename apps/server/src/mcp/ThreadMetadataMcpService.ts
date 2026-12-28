import {
  agentToolGroupSwitchedOffMessage,
  type AskUserMcpInput,
  type AskUserMcpResult,
  CommandId,
  OrchestratorMcpFailure,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type ThreadMetadataMcpAction,
  type ThreadMetadataMcpUpdateInput,
  type ThreadMetadataMcpUpdateResult,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  capabilityDeniedMessage,
  holdsOrchestration,
  isSwitchedOff,
  type McpInvocationScope,
} from "./McpInvocationContext.ts";
import { reachProjectId } from "./agentThreadReach.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";

export class ThreadMetadataMcpService extends Context.Service<
  ThreadMetadataMcpService,
  {
    readonly update: (
      scope: McpInvocationScope,
      input: ThreadMetadataMcpUpdateInput,
    ) => Effect.Effect<ThreadMetadataMcpUpdateResult, OrchestratorMcpFailure>;
    /** Ask the user a question on the calling thread that waits for their answer. */
    readonly askUser: (
      scope: McpInvocationScope,
      input: AskUserMcpInput,
    ) => Effect.Effect<AskUserMcpResult, OrchestratorMcpFailure>;
  }
>()("t3/mcp/ThreadMetadataMcpService") {}

function failure(code: OrchestratorMcpFailure["code"], message: string): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({ code, message });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function threadLookupFailure(
  error: ThreadManagementService.ThreadManagementError,
): OrchestratorMcpFailure {
  return error._tag === "ThreadManagementThreadNotFoundError"
    ? failure("thread_not_found", error.message)
    : failure("orchestration_error", error.message);
}

function stablePart(value: string): string {
  return encodeURIComponent(value);
}

function commandId(input: {
  readonly scope: McpInvocationScope;
  readonly threadId: ThreadId;
  readonly action: ThreadMetadataMcpAction;
  readonly requestKey: string;
}): CommandId {
  return CommandId.make(
    [
      "command",
      "mcp",
      stablePart(input.scope.providerSessionId),
      "thread-update",
      stablePart(input.threadId),
      stablePart(input.action),
      stablePart(input.requestKey),
    ].join(":"),
  );
}

function metadataCommand(input: {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly projectId: OrchestrationV2AppThread["projectId"];
  readonly update: ThreadMetadataMcpUpdateInput;
}): Extract<OrchestrationV2Command, { readonly type: "thread.metadata.update" }> {
  switch (input.update.action) {
    case "rename":
      return {
        type: "thread.metadata.update",
        commandId: input.commandId,
        threadId: input.threadId,
        title: input.update.title!,
      };
    case "regenerate_title":
      return {
        type: "thread.metadata.update",
        commandId: input.commandId,
        threadId: input.threadId,
        regenerateTitle: true,
      };
    case "link_pull_request":
      return {
        type: "thread.metadata.update",
        commandId: input.commandId,
        threadId: input.threadId,
        linkedPullRequest: {
          projectId: input.projectId,
          ...input.update.pullRequest!,
        },
      };
    case "unlink_pull_request":
      return {
        type: "thread.metadata.update",
        commandId: input.commandId,
        threadId: input.threadId,
        linkedPullRequest: null,
      };
    case "move_project":
      return {
        type: "thread.metadata.update",
        commandId: input.commandId,
        threadId: input.threadId,
        projectId: input.update.projectId!,
      };
  }
}

function resultFromThread(input: {
  readonly action: ThreadMetadataMcpAction;
  readonly commandId: CommandId;
  readonly sequence: number;
  readonly thread: OrchestrationV2AppThread;
}): ThreadMetadataMcpUpdateResult {
  return {
    threadId: input.thread.id,
    projectId: input.thread.projectId,
    action: input.action,
    commandId: input.commandId,
    sequence: input.sequence,
    title: input.thread.title,
    titleRegeneration:
      input.thread.titleRegeneration === undefined || input.thread.titleRegeneration === null
        ? null
        : {
            requestId: input.thread.titleRegeneration.requestId,
            startedAt: DateTime.formatIso(input.thread.titleRegeneration.startedAt),
          },
    linkedPullRequest: input.thread.linkedPullRequest ?? null,
    updatedAt: DateTime.formatIso(input.thread.updatedAt),
  };
}

const make = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const mcpSessions = yield* McpSessionRegistry.McpSessionRegistry;

  const update = Effect.fn("ThreadMetadataMcpService.update")(function* (
    scope: McpInvocationScope,
    input: ThreadMetadataMcpUpdateInput,
  ) {
    if (!holdsOrchestration(scope)) {
      return yield* failure(
        "capability_denied",
        "This MCP credential does not grant orchestration capabilities.",
      );
    }
    const threadId = input.threadId ?? scope.threadId;
    // Renaming or relinking the agent's own thread stays available when the owner switched Other
    // Conversations off; any other thread is a conversation it may not reach.
    if (threadId !== scope.threadId && !scope.capabilities.has("orchestration")) {
      return yield* failure(
        "capability_denied",
        capabilityDeniedMessage(
          scope,
          "orchestration",
          "This MCP credential does not grant orchestration capabilities.",
        ),
      );
    }

    // Linking a pull request is what the Pull Requests tools do, so an owner's switch covers it.
    if (
      (input.action === "link_pull_request" || input.action === "unlink_pull_request") &&
      isSwitchedOff(scope, "pull-requests")
    ) {
      return yield* failure("capability_denied", agentToolGroupSwitchedOffMessage("pull-requests"));
    }

    const parentShell = yield* threadManagement
      .getThreadShell(scope.threadId)
      .pipe(
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            `Unable to locate calling thread ${scope.threadId}: ${errorMessage(error)}`,
          ),
        ),
      );
    if (parentShell === null) {
      return yield* failure("thread_not_found", `Calling thread ${scope.threadId} was not found.`);
    }
    const parent = yield* threadManagement
      .getThreadRecords(scope.threadId, [])
      .pipe(
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            `Unable to read calling thread ${scope.threadId}: ${errorMessage(error)}`,
          ),
        ),
      );
    const target =
      threadId === scope.threadId
        ? parent
        : yield* threadManagement
            .getProjectThreadRecords(
              {
                projectId: yield* reachProjectId(
                  parent.thread.projectId,
                  threadId,
                  threadManagement.getThreadShell,
                ).pipe(Effect.provideService(ServerSettings.ServerSettingsService, serverSettings)),
                threadId,
              },
              [],
            )
            .pipe(Effect.mapError(threadLookupFailure));
    if (input.action === "move_project" && input.projectId !== parent.thread.projectId) {
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError((error) =>
          failure("orchestration_error", `Unable to read server settings: ${errorMessage(error)}`),
        ),
      );
      if (!settings.enableAgentCrossProjectAccess) {
        return yield* failure(
          "capability_denied",
          "Cross-project access is disabled; enable cross-project agent access to move threads to another project.",
        );
      }
    }
    const requestKey =
      input.clientRequestId === undefined
        ? yield* crypto.randomUUIDv4.pipe(Effect.orDie)
        : input.clientRequestId;
    const updateCommandId = commandId({
      scope,
      threadId,
      action: input.action,
      requestKey,
    });
    const dispatched = yield* threadManagement
      .dispatch(
        metadataCommand({
          commandId: updateCommandId,
          threadId,
          projectId: target.thread.projectId,
          update: input,
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          failure(
            "orchestration_error",
            `Unable to ${input.action} for thread ${threadId}: ${errorMessage(error)}`,
          ),
        ),
      );
    const metadataEvent = dispatched.storedEvents.find(
      (stored) => stored.event.type === "thread.metadata-updated",
    );
    if (metadataEvent === undefined || metadataEvent.event.type !== "thread.metadata-updated") {
      return yield* failure(
        "orchestration_error",
        `Thread ${threadId} metadata update completed without a resultant state.`,
      );
    }
    return resultFromThread({
      action: input.action,
      commandId: updateCommandId,
      sequence: dispatched.sequence,
      thread: metadataEvent.event.payload,
    });
  });

  const askUser = Effect.fn("ThreadMetadataMcpService.askUser")(function* (
    scope: McpInvocationScope,
    input: AskUserMcpInput,
  ) {
    // Only the calling thread: an agent asks its own user, never on another conversation.
    const requestKey =
      input.clientRequestId === undefined
        ? yield* crypto.randomUUIDv4.pipe(Effect.orDie)
        : input.clientRequestId;
    const askCommandId = CommandId.make(
      [
        "command",
        "mcp",
        stablePart(scope.providerSessionId),
        "ask-user",
        stablePart(scope.threadId),
        stablePart(requestKey),
      ].join(":"),
    );
    const projection = yield* threadManagement
      .getThreadRecords(scope.threadId, ["runs", "turnItems"], {
        turnItemTypes: ["user_input_request"],
      })
      .pipe(
        Effect.mapError((error) =>
          failure("orchestration_error", `Unable to read calling thread: ${errorMessage(error)}`),
        ),
      );
    // MCP credential ids are distinct from projected provider-session ids and may span turns.
    // Recheck after the async read: a scope admitted before rotation must not adopt a newer run.
    if (!(yield* mcpSessions.isActive(scope))) {
      return yield* failure("parent_not_active", "This MCP session is no longer active.");
    }
    // Accepted retries keep their original run, even after it ends or another turn starts.
    const previous = projection.turnItems.find(
      (item) =>
        item.id === TurnItemId.make(`turn-item:ask-user:${encodeURIComponent(askCommandId)}`),
    );
    const run =
      previous === undefined
        ? ThreadManagementService.latestActiveRun(projection)
        : projection.runs.find((candidate) => candidate.id === previous.runId);
    if (
      run === undefined ||
      run.rootNodeId === null ||
      run.providerInstanceId !== scope.providerInstanceId
    ) {
      return yield* failure(
        "parent_not_active",
        "Asking the user requires an active run owned by this MCP provider.",
      );
    }
    const dispatched = yield* threadManagement
      .dispatch({
        type: "thread.user-input.request",
        commandId: askCommandId,
        threadId: scope.threadId,
        runId: run.id,
        providerInstanceId: scope.providerInstanceId,
        questions: input.questions.map((question, index) => ({
          id: `q${index + 1}`,
          header: question.header ?? "Question",
          question: question.question,
          options: (question.options ?? []).map((option) => ({
            label: option.label,
            description: option.description ?? option.label,
          })),
          ...(question.multiSelect === undefined ? {} : { multiSelect: question.multiSelect }),
          allowCustomAnswer: true,
        })),
      })
      .pipe(
        Effect.mapError((error) =>
          failure("orchestration_error", `Unable to ask the user: ${errorMessage(error)}`),
        ),
      );
    const requestEvent = dispatched.storedEvents.find(
      (stored) => stored.event.type === "runtime-request.updated",
    );
    if (requestEvent === undefined || requestEvent.event.type !== "runtime-request.updated") {
      return yield* failure("orchestration_error", "The question was not recorded.");
    }
    return {
      threadId: scope.threadId,
      requestId: requestEvent.event.payload.id,
      status: "asked" as const,
    };
  });

  return ThreadMetadataMcpService.of({ update, askUser });
});

export const layer: Layer.Layer<
  ThreadMetadataMcpService,
  never,
  | Crypto.Crypto
  | ThreadManagementService.ThreadManagementService
  | ServerSettings.ServerSettingsService
  | McpSessionRegistry.McpSessionRegistry
> = Layer.effect(ThreadMetadataMcpService, make);
