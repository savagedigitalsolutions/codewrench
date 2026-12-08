import { assert, it } from "@effect/vitest";
import {
  NodeId,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  cancelRunlessRootTurnWork,
  isStaleSubagentRunUpdate,
  rostersEndedWithSession,
  selectEndedSubagents,
  subagentRunUpdate,
} from "./OrphanedSubagentWork.ts";

const startedAt = DateTime.makeUnsafe("2026-10-28T22:03:50.000Z");
const now = DateTime.makeUnsafe("2026-10-30T01:12:00.000Z");
const childThreadId = ThreadId.make("thread:child");
const claude = ProviderDriverKind.make("claudeAgent");
const claudeInstance = ProviderInstanceId.make("claudeAgent");

function node(
  id: string,
  overrides: Partial<OrchestrationV2ExecutionNode> = {},
): OrchestrationV2ExecutionNode {
  return {
    id: NodeId.make(id),
    threadId: childThreadId,
    runId: null,
    parentNodeId: null,
    rootNodeId: NodeId.make(id),
    kind: "root_turn",
    status: "running",
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt,
    completedAt: null,
    ...overrides,
  };
}

function reasoningItem(
  id: string,
  nodeId: string,
  overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "reasoning" }>> = {},
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(id),
    threadId: childThreadId,
    runId: null,
    nodeId: NodeId.make(nodeId),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "running",
    title: null,
    startedAt,
    completedAt: null,
    updatedAt: startedAt,
    type: "reasoning",
    text: "Rendering round 15",
    streaming: true,
    ...overrides,
  };
}

function subagent(
  id: string,
  overrides: Partial<OrchestrationV2Subagent> = {},
): OrchestrationV2Subagent {
  return {
    id: NodeId.make(id),
    threadId: ThreadId.make("thread:parent"),
    runId: RunId.make("run:parent"),
    parentNodeId: NodeId.make("node:parent-root"),
    origin: "provider_native",
    createdBy: "agent",
    driver: claude,
    providerInstanceId: claudeInstance,
    providerThreadId: null,
    childThreadId,
    nativeTaskRef: null,
    prompt: id,
    title: id,
    model: null,
    status: "running",
    result: null,
    startedAt,
    completedAt: null,
    updatedAt: startedAt,
    ...overrides,
  };
}

it("cancels a stale runless root turn and its open items, keeping settled history", () => {
  const cancellations = cancelRunlessRootTurnWork({
    nodes: [
      node("node:root"),
      node("node:run-owned", { runId: RunId.make("run:child") }),
      node("node:done", { status: "completed", completedAt: startedAt }),
    ],
    turnItems: [
      reasoningItem("item:progress", "node:root"),
      reasoningItem("item:answer", "node:root", {
        status: "completed",
        streaming: false,
        completedAt: startedAt,
      }),
      reasoningItem("item:run-owned", "node:root", { runId: RunId.make("run:child") }),
    ],
    now,
  });

  assert.deepEqual(
    cancellations.map((cancellation) => [
      cancellation.type,
      cancellation.payload.id,
      cancellation.payload.status,
    ]),
    [
      ["node", "node:root", "cancelled"],
      ["turn-item", "item:progress", "cancelled"],
    ],
  );
  const progress = cancellations[1]?.payload as OrchestrationV2TurnItem | undefined;
  assert.equal(progress?.type === "reasoning" && progress.streaming, false);
  assert.equal(progress?.type === "reasoning" && progress.text, "Rendering round 15");
});

it("skips nodes and items another cancellation already covered", () => {
  const cancellations = cancelRunlessRootTurnWork({
    nodes: [node("node:root"), node("node:other")],
    turnItems: [reasoningItem("item:a", "node:root"), reasoningItem("item:b", "node:other")],
    now,
    skipNodeIds: new Set(["node:root"]),
    skipItemIds: new Set(["item:b"]),
  });
  assert.deepEqual(
    cancellations.map((cancellation) => cancellation.payload.id),
    ["node:other"],
  );
});

const endedSession = ProviderSessionId.make("provider-session:ended");
const newerSession = ProviderSessionId.make("provider-session:newer");
const endedThreadId = ProviderThreadId.make("provider-thread:ended");
const newerThreadId = ProviderThreadId.make("provider-thread:newer");

function providerThread(
  id: ProviderThreadId,
  providerSessionId: ProviderSessionId,
  taskIds: ReadonlyArray<string> = [],
): OrchestrationV2ProviderThread {
  return {
    id,
    driver: claude,
    providerInstanceId: claudeInstance,
    providerSessionId,
    pendingBackgroundTasks: taskIds.map((taskId) => ({ taskId, kind: "subagent" as const })),
  } as unknown as OrchestrationV2ProviderThread;
}

const providerThreads = [
  providerThread(endedThreadId, endedSession, ["a40d"]),
  providerThread(newerThreadId, newerSession, ["b9mw"]),
];
// Claude subagents name no provider thread; the run that launched them does.
const runs = [
  { id: RunId.make("run:ended"), providerThreadId: endedThreadId },
  { id: RunId.make("run:newer"), providerThreadId: newerThreadId },
];

it("selects open provider-native subagents the ended session provably ran", () => {
  const subagents = [
    subagent("node:orphan", { runId: RunId.make("run:ended") }),
    subagent("node:codex-style-orphan", { runId: null, providerThreadId: endedThreadId }),
    subagent("node:finished", {
      runId: RunId.make("run:ended"),
      status: "completed",
      completedAt: startedAt,
    }),
    // Delegated app-owned work has its own runs; a provider process ending
    // says nothing about it.
    subagent("node:delegated-release", { runId: RunId.make("run:ended"), origin: "app_owned" }),
    subagent("node:other-instance", {
      runId: RunId.make("run:ended"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent-work"),
    }),
    // Newer-session work on the same app thread.
    subagent("node:newer-session-live", { runId: RunId.make("run:newer") }),
    // Nothing proves which process ran it, so it is left alone.
    subagent("node:unprovable", { runId: null }),
  ];
  assert.deepEqual(
    selectEndedSubagents({
      subagents,
      runs,
      providerThreads,
      driver: claude,
      providerInstanceId: claudeInstance,
      scope: { type: "session", providerSessionId: endedSession },
    }).map((candidate) => candidate.id),
    ["node:orphan", "node:codex-style-orphan"],
  );
});

it("leaves a reported subagent that a newer process resumed since", () => {
  const resumedAt = DateTime.makeUnsafe("2026-10-29T09:00:00.000Z");
  const subagents = [
    subagent("node:seo-orphan"),
    subagent("node:resumed", { startedAt: resumedAt }),
    subagent("node:seo-live-release-check"),
  ];
  assert.deepEqual(
    selectEndedSubagents({
      subagents,
      runs,
      providerThreads,
      driver: claude,
      providerInstanceId: claudeInstance,
      scope: {
        type: "process",
        runs: [
          { id: NodeId.make("node:seo-orphan"), startedAt },
          // The report names the run that died, not the resumed one.
          { id: NodeId.make("node:resumed"), startedAt },
        ],
      },
    }).map((candidate) => candidate.id),
    ["node:seo-orphan"],
  );
});

it("empties only the ended session's background-work lists", () => {
  assert.deepEqual(
    rostersEndedWithSession({ providerThreads, providerSessionId: endedSession }).map(
      (thread) => thread.id,
    ),
    [endedThreadId],
  );
});

describeStale();

function describeStale() {
  const t0 = DateTime.makeUnsafe("2026-10-28T22:03:50.000Z");
  const t1 = DateTime.makeUnsafe("2026-10-28T22:03:50.001Z");
  const iso = (time: DateTime.Utc) => DateTime.formatIso(time);
  const update = (startedAt: DateTime.Utc, nonterminal: boolean) => ({ startedAt, nonterminal });

  it("treats a cancelled run's late running update as stale", () => {
    const stored = { status: "cancelled", startedAt: iso(t0) };
    assert.isTrue(isStaleSubagentRunUpdate(stored, update(t0, true)));
    // A late settled update of that run is history, not a restart.
    assert.isFalse(isStaleSubagentRunUpdate(stored, update(t0, false)));
  });

  it("lets a resume (a later run) through, and keeps it over the old run's output", () => {
    assert.isFalse(
      isStaleSubagentRunUpdate({ status: "cancelled", startedAt: iso(t0) }, update(t1, true)),
    );
    const resumed = { status: "running", startedAt: iso(t1) };
    assert.isTrue(isStaleSubagentRunUpdate(resumed, update(t0, true)));
    assert.isTrue(isStaleSubagentRunUpdate(resumed, update(t0, false)));
  });

  it("never treats an update as stale without a stored run to compare", () => {
    assert.isFalse(isStaleSubagentRunUpdate(undefined, update(t0, true)));
    assert.isFalse(
      isStaleSubagentRunUpdate({ status: "cancelled", startedAt: null }, update(t0, true)),
    );
    // Completed runs are not guarded: only a cancellation ends a run early.
    assert.isFalse(
      isStaleSubagentRunUpdate({ status: "completed", startedAt: iso(t0) }, update(t0, true)),
    );
  });

  it("guards only providers whose run start identifies the run", () => {
    const event = (driver: string) =>
      ({
        type: "subagent.updated",
        payload: subagent("node:x", { driver: ProviderDriverKind.make(driver) }),
      }) as never;
    assert.equal(subagentRunUpdate(event("claudeAgent"))?.table, "subagents");
    assert.isNull(subagentRunUpdate(event("codex")));
  });

  // Contract until other adapters carry a run identity: their records keep
  // the first start across idle/resume (Codex, ACP, Cursor) or share it with
  // a session or tool call (OpenCode), so a dead run's queued output and a
  // legitimate resume look the same and nothing of theirs is dropped.
  it.each(["codex", "opencode", "some-future-provider"])(
    "never drops %s updates to any subagent run record",
    (driver) => {
      const kind = ProviderDriverKind.make(driver);
      const ref = { driver: kind, nativeId: "task:x", strength: "strong" as const };
      const events = [
        { type: "subagent.updated", payload: subagent("node:x", { driver: kind }) },
        { type: "node.updated", payload: node("node:x", { kind: "subagent", nativeItemRef: ref }) },
        { type: "node.updated", payload: node("node:root", { nativeItemRef: ref }) },
        {
          type: "turn-item.updated",
          payload: reasoningItem("item:tool", "node:root", { nativeItemRef: ref }),
        },
      ];
      for (const event of events) assert.isNull(subagentRunUpdate(event as never));
    },
  );
}
