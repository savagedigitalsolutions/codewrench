import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS, WsRpcGroup, WsSubscribeServerConfigRpc } from "./rpc.ts";

/**
 * The client always sends `environmentThemes`, including to servers built
 * before the field existed, whose payload schema was an empty struct. What
 * makes that safe is that such a schema accepts the request rather than
 * rejecting it -- an error here would take down the config subscription.
 */
describe("subscribeServerConfig payload compatibility", () => {
  it("is accepted by a server whose schema predates the field", () => {
    const oldServerPayload = Schema.Struct({});
    const decoded = Schema.decodeExit(oldServerPayload)({ environmentThemes: true });
    expect(Exit.isSuccess(decoded)).toBe(true);
  });

  it("is carried by a server that declares it", () => {
    const decoded = Schema.decodeSync(WsSubscribeServerConfigRpc.payloadSchema)({
      environmentThemes: true,
    });
    expect(decoded).toEqual({ environmentThemes: true });
  });

  it("stays optional, so a client that never sends it still subscribes", () => {
    const decoded = Schema.decodeSync(WsSubscribeServerConfigRpc.payloadSchema)({});
    expect(decoded).toEqual({});
  });
});

describe("WebSocket RPC contracts", () => {
  it("exposes only the V2 orchestration transport surface", () => {
    const methods = [...WsRpcGroup.requests.keys()];

    expect(methods).toEqual(expect.arrayContaining(Object.values(ORCHESTRATION_V2_WS_METHODS)));
    expect(methods.filter((method) => method.startsWith("orchestrationV1."))).toEqual([]);
  });

  it("rejects server-internal commands sent to dispatchCommand", () => {
    const dispatchCommand = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatchCommand === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatchCommand.payloadSchema);

    expect(
      Exit.isFailure(
        decode({
          type: "checkpoint.rollback.fail",
          commandId: "forged-rollback-failure",
          threadId: "thread-1",
          requestId: "rollback-1",
          message: "Forged failure.",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "checkpoint.rollback",
          commandId: "rollback-1",
          threadId: "thread-1",
          scopeId: "scope-1",
          checkpointId: "checkpoint-1",
        }),
      ),
    ).toBe(true);
  });
});

describe("Director wire compatibility", () => {
  it.each([
    [WS_METHODS.directorSnapshot, {}, null],
    [
      WS_METHODS.directorConfigure,
      {
        expectedRevision: 3,
        config: { enabled: true, agentId: "director", excludedProjectIds: [], maxRunsPerDay: 24 },
      },
      { expectedRevision: 3, config: { enabled: true } },
    ],
    [
      WS_METHODS.directorAdopt,
      { expectedRevision: 3, taskId: "task", paused: false, release: true },
      { taskId: "task" },
    ],
    [
      WS_METHODS.directorReconcile,
      { id: "receipt", note: "Verified outcome" },
      { id: "receipt", note: "" },
    ],
    [WS_METHODS.directorBoardStream, {}, null],
    [
      WS_METHODS.directorCommand,
      {
        _tag: "item.create",
        title: "Draft replies",
        spec: "Never send.",
        acceptance: [{ kind: "file", target: "/tmp/drafts.md" }],
      },
      { _tag: "item.create", title: "", spec: "x" },
    ],
    [
      WS_METHODS.directorCommand,
      { _tag: "item.answer", itemId: "item_1", decision: "retry" },
      { _tag: "item.answer", itemId: "item_1", decision: "send" },
    ],
    [
      WS_METHODS.directorCommand,
      { _tag: "board.update", globalConcurrency: 12 },
      { _tag: "board.update", globalConcurrency: 13 },
    ],
    [
      WS_METHODS.directorCommand,
      { _tag: "lane.update", agentId: "agent_1", maxConcurrent: 6 },
      { _tag: "lane.update", agentId: "agent_1", maxConcurrent: 7 },
    ],
    [WS_METHODS.directorEventsPage, { kindPrefix: "shadow.", limit: 50 }, { limit: 500 }],
  ] as const)("retains request validation for %s", (method, valid, invalid) => {
    const rpc = WsRpcGroup.requests.get(method);
    if (rpc === undefined) throw new Error(`${method} is not registered`);
    const decode = Schema.decodeUnknownExit(rpc.payloadSchema);
    expect(Exit.isSuccess(decode(valid))).toBe(true);
    expect(Exit.isFailure(decode(invalid))).toBe(true);
  });
});
