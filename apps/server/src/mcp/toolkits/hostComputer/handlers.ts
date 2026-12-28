import * as Effect from "effect/Effect";

import * as AgentWorkspace from "../../../agents/AgentWorkspace.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as HostComputerBroker from "../../HostComputerBroker.ts";
import { readRunOrigin } from "../../hostComputerOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { HostComputerToolkit } from "./tools.ts";

/** What the owner's approval dialog calls the asker: the agent's name, else the conversation. */
const requesterLabel = Effect.fn("HostComputerToolkit.requesterLabel")(function* (
  threadId: McpInvocationContext.McpInvocationScope["threadId"],
) {
  const agents = yield* AgentWorkspace.AgentWorkspace;
  const owner = yield* agents.threadAgent(threadId).pipe(Effect.orElseSucceed(() => null));
  if (owner) {
    const agent = yield* agents.read(owner.agentId).pipe(Effect.option);
    if (agent._tag === "Some" && agent.value.profile.name.trim())
      return agent.value.profile.name.trim();
  }
  const threads = yield* ThreadManagement.ThreadManagementService;
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  const title = shell?.title.trim();
  return title ? `An agent in “${title}”` : "An agent";
});

export const HostComputerToolkitHandlersLive = HostComputerToolkit.toLayer({
  host_computer: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireMcpCapability("host-computer");
      const broker = yield* HostComputerBroker.HostComputerBroker;
      if (input.action._tag === "list_devices") {
        if (input.askFirst) {
          return {
            _tag: "refused" as const,
            reason: "invalid_action" as const,
            message: "askFirst does not go with list_devices. Send it without.",
          };
        }
        return {
          _tag: "devices" as const,
          devices: yield* broker.listDevices(scope.environmentId),
        };
      }
      const label = yield* requesterLabel(scope.threadId);
      const { startedBy, ownerMessageAt } = yield* readRunOrigin(scope);
      return yield* broker.invoke({
        scope,
        ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
        ...(input.device === undefined ? {} : { device: input.device }),
        requester: { threadId: scope.threadId, label: label.slice(0, 256), startedBy },
        ...(ownerMessageAt === undefined ? {} : { ownerMessageAt }),
        action: input.action,
        ...(input.askFirst === true ? { askFirst: true as const } : {}),
      });
    }),
});
