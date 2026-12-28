import type {
  ProjectionRecordField,
  ProjectionRecords,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  CommandId,
  OrchestratorMcpFailure,
  type ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { isClaudeAccount, isClaudeOnlyLane } from "../director/ClaudeOnlyLanes.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationMcp from "./OrchestratorMcpService.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { crossProjectReach, reachProjectId } from "./agentThreadReach.ts";

export const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "The operation could not be completed.",
  });

const canonicalPrivateOwner = (id: ThreadId) => {
  const lane = id.startsWith("agent:") ? id.slice("agent:".length) : null;
  return isClaudeOnlyLane(lane) ? lane : null;
};

// The credential is per invocation, even when the service using this policy is long-lived.
// A reserved thread id can restrict access, but only an active workspace binding can grant it.
const threadAccess = Effect.gen(function* () {
  const agents = yield* AgentWorkspace.AgentWorkspace;
  const localOwner = Effect.gen(function* () {
    const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    if (Option.isNone(scope) || !isClaudeAccount(scope.value.providerInstanceId)) return null;
    const owner = yield* agents.threadAgent(scope.value.threadId);
    return owner && !owner.archived && isClaudeOnlyLane(owner.agentId) ? owner.agentId : null;
  });

  const classify = Effect.fnUntraced(function* (threadId: ThreadId) {
    const lane = canonicalPrivateOwner(threadId) ?? (yield* agents.threadAgent(threadId))?.agentId;
    if (!isClaudeOnlyLane(lane)) return "ordinary" as const;
    return lane === (yield* localOwner) ? ("private" as const) : ("hidden" as const);
  });

  // One cached workspace read for the whole result, including archived and secondary bindings.
  const visibility = Effect.gen(function* () {
    const owner = yield* localOwner;
    const hidden = new Set<string>();
    for (const agent of yield* agents.list) {
      if (!isClaudeOnlyLane(agent.profile.id) || agent.profile.id === owner) continue;
      if (agent.primaryThreadId) hidden.add(agent.primaryThreadId);
      for (const id of agent.threadIds ?? []) hidden.add(id);
    }
    return (threadId: ThreadId) => {
      const lane = canonicalPrivateOwner(threadId);
      return !hidden.has(threadId) && (lane === null || lane === owner);
    };
  });
  return { classify, visibility };
});

export const visibleThreads = threadAccess.pipe(
  Effect.flatMap((access) => access.visibility),
  Effect.mapError(unavailable),
);

function withoutParent<T extends Pick<OrchestrationV2ThreadShell, "id" | "lineage">>(thread: T) {
  return {
    ...thread,
    lineage: { rootThreadId: thread.id, parentThreadId: null, relationshipToParent: null },
  };
}

/**
 * The orchestration and metadata tools load records directly. Scope their view of thread
 * management to MCP so even attached threads pass the check, and filter before pagination.
 */
export const threadManagementLayer = Layer.effect(
  ThreadManagement.ThreadManagementService,
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const access = yield* threadAccess;
    const allowed = (id: ThreadId) =>
      access.classify(id).pipe(
        Effect.map((kind) => kind !== "hidden"),
        Effect.orElseSucceed(() => false),
      );
    const hidePrivateParent = Effect.fnUntraced(function* <K extends ProjectionRecordField>(
      records: ProjectionRecords<K>,
    ) {
      const parent = records.thread.lineage.parentThreadId;
      if (!parent || (yield* allowed(parent))) return records;
      return { ...records, thread: withoutParent(records.thread) };
    });
    return ThreadManagement.ThreadManagementService.of({
      ...threads,
      getThreadShell: (id) =>
        Effect.flatMap(allowed(id), (ok) =>
          ok ? threads.getThreadShell(id) : Effect.succeed(null),
        ),
      getProjectThreadRecords: (input, fields, filter) =>
        Effect.gen(function* () {
          if (!(yield* allowed(input.threadId)))
            return yield* new ThreadManagement.ThreadManagementThreadNotFoundError(input);
          return yield* hidePrivateParent(
            yield* threads.getProjectThreadRecords(input, fields, filter),
          );
        }),
      getThreadRecords: (threadId, fields, filter) =>
        Effect.gen(function* () {
          if (!(yield* allowed(threadId)))
            return yield* new OrchestratorProjectionError({ threadId });
          return yield* hidePrivateParent(
            yield* threads.getThreadRecords(threadId, fields, filter),
          );
        }),
      getTimelinePage: (threadId, options) =>
        Effect.gen(function* () {
          if (!(yield* allowed(threadId)))
            return yield* new OrchestratorProjectionError({ threadId });
          return yield* threads.getTimelinePage(threadId, { ...options, canReadSource: allowed });
        }),
      listProjectThreads: (input) =>
        Effect.gen(function* () {
          const visible = yield* access.visibility.pipe(
            Effect.mapError(
              (cause) =>
                new ThreadManagement.ThreadManagementProjectThreadsListError({
                  projectId: input.projectId,
                  cause,
                }),
            ),
          );
          return (yield* threads.listProjectThreads(input))
            .filter((thread) => visible(thread.id))
            .map((thread) =>
              thread.lineage.parentThreadId && !visible(thread.lineage.parentThreadId)
                ? { ...withoutParent(thread), visibleItemCount: thread.itemCount }
                : thread,
            );
        }),
    });
  }),
);

/**
 * How far a tool reaches. Most tools leave the calling thread (other threads, projects, the
 * scheduler, new conversations) and need Other Conversations, so that is the default and a tool
 * that only touches the calling thread has to say so. An agent whose owner switched Other
 * Conversations off keeps the second kind.
 */
export type ThreadReach = "own-thread" | "other-conversations";

const cannotControlThreads = (scope: McpInvocationContext.McpInvocationScope) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: McpInvocationContext.capabilityDeniedMessage(
      scope,
      "orchestration",
      "This credential cannot control threads.",
    ),
  });

/** The refusal for a call that would leave the calling thread when the owner switched it off. */
export const requireOtherConversations = (scope: McpInvocationContext.McpInvocationScope) =>
  scope.capabilities.has("orchestration") ? Effect.void : Effect.fail(cannotControlThreads(scope));

export const readCaller = Effect.fn("mcp.readCaller")(function* (
  reach: ThreadReach = "other-conversations",
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (reach === "own-thread") {
    if (!McpInvocationContext.holdsOrchestration(scope)) return yield* cannotControlThreads(scope);
  } else {
    yield* requireOtherConversations(scope);
  }
  const threads = yield* ThreadManagement.ThreadManagementService;
  const caller = yield* threads.getThreadShell(scope.threadId).pipe(Effect.mapError(unavailable));
  if (caller === null || caller.deletedAt !== null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The calling thread was not found.",
    });
  }
  return { scope, threads, caller };
});

function assertLiveCaller({
  caller,
  scope,
}: {
  caller: OrchestrationV2ThreadShell;
  scope: McpInvocationContext.McpInvocationScope;
}) {
  return caller.archivedAt !== null ||
    caller.activeRunId === null ||
    caller.providerInstanceId !== scope.providerInstanceId
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "The calling provider no longer owns an active thread run.",
        }),
      )
    : Effect.void;
}
export const readMutationCaller = Effect.fn("mcp.readMutationCaller")(function* (
  reach: ThreadReach = "other-conversations",
) {
  const context = yield* readCaller(reach);
  yield* assertLiveCaller(context);
  return context;
});

/** Resolve the project the caller may reach before looking up a caller-supplied thread. */
export const readThread = Effect.fn("mcp.readThread")(function* <
  K extends ProjectionRecordField = never,
>(threadId?: ThreadId, fields: ReadonlyArray<K> = []) {
  const { scope, threads, caller } = yield* readCaller("own-thread");
  const targetId = threadId ?? caller.id;
  if (targetId !== caller.id) yield* requireOtherConversations(scope);
  const access = yield* threadAccess;
  const source = yield* access.classify(caller.id).pipe(Effect.mapError(unavailable));
  const target =
    targetId === caller.id
      ? source
      : yield* access.classify(targetId).pipe(Effect.mapError(unavailable));
  if (source === "hidden" || target === "hidden") {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The thread was not found in the calling project.",
    });
  }
  const projectId = yield* reachProjectId(caller.projectId, targetId, threads.getThreadShell);
  const projection = yield* threads
    .getProjectThreadRecords({ projectId, threadId: targetId }, fields, {
      turnItemTypes: ["user_input_request"],
    })
    .pipe(
      Effect.mapError((error) =>
        error._tag === "ThreadManagementThreadNotFoundError"
          ? new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: "The thread was not found in the calling project.",
            })
          : unavailable(),
      ),
    );
  return {
    scope,
    threads,
    caller,
    projection,
    privateSource: source === "private",
    privateTarget: target === "private",
  };
});

export const readWritableThread = Effect.fn("mcp.readWritableThread")(function* <
  K extends ProjectionRecordField = never,
>(threadId?: ThreadId, fields: ReadonlyArray<K> = []) {
  const context = yield* readThread(threadId, fields);
  yield* assertLiveCaller(context);
  // Cross-project reach also lets a caller direct a thread with broader permissions than its own.
  if (yield* crossProjectReach) return context;
  yield* OrchestrationMcp.resolveRuntimeMode(
    context.caller.runtimeMode,
    context.projection.thread.runtimeMode,
  );
  yield* OrchestrationMcp.resolveInteractionMode(
    context.caller.interactionMode,
    context.projection.thread.interactionMode,
  );
  return context;
});

export const newCommandId = Effect.fn("mcp.newCommandId")(function* () {
  const crypto = yield* Crypto.Crypto;
  return CommandId.make(`mcp:${yield* crypto.randomUUIDv4.pipe(Effect.orDie)}`);
});
