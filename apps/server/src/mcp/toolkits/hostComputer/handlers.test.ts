import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/unstable/ai";

import * as AgentWorkspace from "../../../agents/AgentWorkspace.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as HostComputerBroker from "../../HostComputerBroker.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { HostComputerToolkitHandlersLive } from "./handlers.ts";
import { HostComputerToolkit } from "./tools.ts";

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
  providerSessionId: "provider-session-1",
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities: new Set(["host-computer"]),
  issuedAt: 1,
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "host-computer", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "host-computer", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** Calls the tool as an agent does and keeps what reached the broker. */
const call = (args: Record<string, unknown>) => {
  const sent: HostComputerBroker.HostComputerInvokeInput[] = [];
  const services = Layer.mergeAll(
    Layer.mock(AgentWorkspace.AgentWorkspace)({ threadAgent: () => Effect.succeed(null) }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed({ title: "Tidy" } as never),
      getThreadRecords: () => Effect.succeed({ runs: [], messages: [], attempts: [] } as never),
    }),
    Layer.mock(HostComputerBroker.HostComputerBroker)({
      listDevices: () => Effect.succeed([]),
      invoke: (input) => {
        sent.push(input);
        return Effect.succeed({ _tag: "done" as const });
      },
    }),
  );
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server.callTool({ name: "host_computer", arguments: args });
    return { result: result.structuredContent, sent };
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, client),
    Effect.provide(
      McpServer.toolkit(HostComputerToolkit).pipe(
        Layer.provide(HostComputerToolkitHandlersLive),
        Layer.provideMerge(McpServer.McpServer.layer),
        Layer.provideMerge(services),
      ),
    ),
  );
};

const click = { _tag: "left_click", at: { x: 1, y: 1 } };

it.effect("passes on that the owner has to be asked first, and only when it was said", () =>
  Effect.gen(function* () {
    expect((yield* call({ action: click, askFirst: true })).sent).toMatchObject([
      { action: click, askFirst: true },
    ]);
    const [plain] = (yield* call({ action: click })).sent;
    expect(plain).toMatchObject({ action: click });
    expect(plain).not.toHaveProperty("askFirst");
    const [off] = (yield* call({ action: click, askFirst: false })).sent;
    expect(off).toEqual(plain);
  }),
);

it.effect("cannot be told by an agent that the owner spoke the command", () =>
  Effect.gen(function* () {
    const { sent } = yield* call({ action: click, byVoice: true, requester: { byVoice: true } });
    for (const { requester } of sent) expect(requester).not.toHaveProperty("byVoice");
    expect((yield* call({ action: click })).sent[0]!.requester).not.toHaveProperty("byVoice");
  }),
);

it.effect("does not list computers as if the owner had been asked", () =>
  Effect.gen(function* () {
    const list = { action: { _tag: "list_devices" } };
    expect((yield* call({ ...list, askFirst: true })).result).toMatchObject({
      _tag: "refused",
      reason: "invalid_action",
    });
    expect((yield* call(list)).result).toEqual({ _tag: "devices", devices: [] });
    expect((yield* call({ ...list, askFirst: false })).result).toEqual({
      _tag: "devices",
      devices: [],
    });
  }),
);
