import { CommandId, EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addQueuedThreadAction,
  decodeThreadActionOutbox,
  describeDroppedThreadActions,
  drainQueuedThreadActions,
  encodeThreadActionOutbox,
  isQueuedThreadActionExpired,
  mergeQueuedThreadActions,
  removeQueuedThreadAction,
  shouldQueueThreadActionFailure,
  THREAD_ACTION_MAX_AGE_MS,
  withoutQueuedThreadActionSlot,
  type QueuedThreadAction,
  type ThreadActionSendOutcome,
} from "./thread-action-outbox-model";

const home = EnvironmentId.make("home");
const work = EnvironmentId.make("work");
const thread = ThreadId.make("thread-1");
const NOW = Date.parse("2026-11-10T12:00:00.000Z");
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

function approval(
  id: string,
  overrides: Partial<Extract<QueuedThreadAction, { kind: "approval" }>> = {},
): QueuedThreadAction {
  return {
    kind: "approval",
    environmentId: home,
    threadId: thread,
    requestId: RuntimeRequestId.make("request-1"),
    decision: "accept",
    commandId: CommandId.make(id),
    createdAt: at(0),
    label: "Your approval",
    ...overrides,
  };
}

const settle = (id: string, createdAt = at(0)): QueuedThreadAction => ({
  kind: "settle",
  environmentId: home,
  threadId: thread,
  commandId: CommandId.make(id),
  createdAt,
  label: "Settle",
});

const snooze = (id: string, snoozedUntil: string, createdAt = at(0)): QueuedThreadAction => ({
  kind: "snooze",
  environmentId: home,
  threadId: thread,
  commandId: CommandId.make(id),
  createdAt,
  snoozedUntil,
  label: "Snooze",
});

describe("queue model", () => {
  it("replaces a queued action for the same request or thread, and keeps others", () => {
    const first = approval("a");
    const changedMind = approval("b", { decision: "decline" });
    const otherRequest = approval("c", { requestId: RuntimeRequestId.make("request-2") });
    let queue = addQueuedThreadAction([], first);
    queue = addQueuedThreadAction(queue, settle("s"));
    queue = addQueuedThreadAction(queue, otherRequest);
    queue = addQueuedThreadAction(queue, changedMind);
    expect(queue.map((action) => action.commandId)).toEqual(["s", "c", "b"]);

    // A settle and a snooze of one thread are different actions.
    queue = addQueuedThreadAction(queue, snooze("z", at(60_000)));
    expect(queue).toHaveLength(4);
  });

  it("removes by command id and by slot", () => {
    const queue = [approval("a"), settle("s")];
    expect(removeQueuedThreadAction(queue, CommandId.make("a"))).toEqual([settle("s")]);
    expect(withoutQueuedThreadActionSlot(queue, approval("other"))).toEqual([settle("s")]);
  });

  it("round-trips through the saved file and skips an entry it cannot read", () => {
    const answer: QueuedThreadAction = {
      kind: "answer",
      environmentId: work,
      threadId: thread,
      requestId: RuntimeRequestId.make("request-3"),
      answers: { target: "release", tags: ["a", "b"] },
      commandId: CommandId.make("q"),
      createdAt: at(0),
      label: "Your answer",
    };
    const saved = [approval("a"), answer, settle("s"), snooze("z", at(60_000))];
    expect(decodeThreadActionOutbox(encodeThreadActionOutbox(saved))).toEqual(saved);

    const withJunk = JSON.parse(encodeThreadActionOutbox(saved)) as { actions: unknown[] };
    withJunk.actions.push({ kind: "teleport", environmentId: "home" });
    expect(decodeThreadActionOutbox(JSON.stringify(withJunk))).toEqual(saved);
    expect(decodeThreadActionOutbox("{}")).toEqual([]);
  });

  it("keeps actions queued before the saved queue finished loading", () => {
    const loaded = [settle("s", at(-1_000))];
    const early = [approval("a"), settle("s", at(-1_000))];
    expect(mergeQueuedThreadActions(loaded, early).map((action) => action.commandId)).toEqual([
      "s",
      "a",
    ]);
  });

  it("expires an action after a day", () => {
    expect(isQueuedThreadActionExpired(approval("a", { createdAt: at(0) }), NOW)).toBe(false);
    expect(
      isQueuedThreadActionExpired(
        approval("a", { createdAt: at(-THREAD_ACTION_MAX_AGE_MS + 1) }),
        NOW,
      ),
    ).toBe(false);
    expect(
      isQueuedThreadActionExpired(approval("a", { createdAt: at(-THREAD_ACTION_MAX_AGE_MS) }), NOW),
    ).toBe(true);
    expect(isQueuedThreadActionExpired(approval("a", { createdAt: "not a date" }), NOW)).toBe(true);
  });
});

describe("queue or fail", () => {
  it("queues when the server could not be reached", () => {
    expect(shouldQueueThreadActionFailure({ _tag: "EnvironmentRpcUnavailableError" }, false)).toBe(
      true,
    );
    expect(shouldQueueThreadActionFailure({ _tag: "RpcClientError" }, false)).toBe(true);
    expect(shouldQueueThreadActionFailure({ _tag: "ConnectionTransientError" }, false)).toBe(true);
    expect(shouldQueueThreadActionFailure(new Error("Socket is not connected"), false)).toBe(true);
    expect(shouldQueueThreadActionFailure(null, true)).toBe(true);
  });

  it("returns a failure the server decided", () => {
    expect(
      shouldQueueThreadActionFailure({ _tag: "OrchestrationDispatchCommandError" }, false),
    ).toBe(false);
    expect(shouldQueueThreadActionFailure({ _tag: "EnvironmentAuthorizationError" }, false)).toBe(
      false,
    );
    expect(shouldQueueThreadActionFailure(new Error("Request already resolved"), false)).toBe(
      false,
    );
  });
});

describe("drain", () => {
  const drain = (
    actions: ReadonlyArray<QueuedThreadAction>,
    outcomes: Record<string, ThreadActionSendOutcome> = {},
  ) => {
    const sent: string[] = [];
    return drainQueuedThreadActions({
      actions,
      environmentId: home,
      now: () => NOW,
      send: async (action) => {
        sent.push(action.commandId);
        return outcomes[action.commandId] ?? { status: "sent" };
      },
    }).then((result) => ({ ...result, sent }));
  };

  it("sends one environment's actions oldest first", async () => {
    const result = await drain([
      settle("newest", at(-1_000)),
      approval("other-env", { environmentId: work, createdAt: at(-5_000) }),
      approval("oldest", { createdAt: at(-3_000) }),
      snooze("middle", at(60_000), at(-2_000)),
    ]);
    expect(result.sent).toEqual(["oldest", "middle", "newest"]);
    expect(result.removed.map((action) => action.commandId)).toEqual([
      "oldest",
      "middle",
      "newest",
    ]);
    expect(result.unreachable).toBe(false);
  });

  it("stops at an unreachable send so nothing overtakes it", async () => {
    const result = await drain(
      [approval("first", { createdAt: at(-2_000) }), settle("second", at(-1_000))],
      { first: { status: "unreachable" } },
    );
    expect(result.sent).toEqual(["first"]);
    expect(result.removed).toEqual([]);
    expect(result.unreachable).toBe(true);
  });

  it("drops a rejected action, a stale one and a snooze whose time passed, and names them", async () => {
    const rejected = await drain([approval("a")], {
      a: { status: "rejected", reason: "Request already resolved." },
    });
    expect(rejected.removed.map((action) => action.commandId)).toEqual(["a"]);
    expect(describeDroppedThreadActions(rejected)).toBe(
      "Your approval was not sent. Request already resolved.",
    );

    const stale = await drain([approval("old", { createdAt: at(-THREAD_ACTION_MAX_AGE_MS) })]);
    expect(stale.sent).toEqual([]);
    expect(stale.expired.map((action) => action.commandId)).toEqual(["old"]);
    expect(describeDroppedThreadActions(stale)).toBe(
      "Your approval was not sent. It waited more than a day to go out.",
    );

    const late = await drain([snooze("z", at(-1))]);
    expect(late.sent).toEqual([]);
    expect(late.removed.map((action) => action.commandId)).toEqual(["z"]);

    expect(
      describeDroppedThreadActions({ rejected: rejected.rejected, expired: stale.expired }),
    ).toMatch(/^2 actions/);
    expect(describeDroppedThreadActions({ rejected: [], expired: [] })).toBeNull();
  });
});
