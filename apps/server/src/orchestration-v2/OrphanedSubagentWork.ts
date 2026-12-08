import type {
  NodeId,
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as EventSink from "./EventSink.ts";
import type * as IdAllocator from "./IdAllocator.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

/**
 * Provider-native subagents run inside their provider's process and only that
 * process can report their end. When the process is gone (server restart, the
 * provider session released, or a Claude query process closed) their records
 * would stay running forever, and the child thread would show "Working" with
 * no run behind it. These helpers cancel exactly those records. Callers decide
 * that the owning process is gone; ownership is proven from records, never
 * inferred from age or from a missing roster entry.
 */

const NONTERMINAL_STATUSES: ReadonlySet<string> = new Set(["pending", "running", "waiting"]);

function isNonterminalWorkStatus(status: string): boolean {
  return NONTERMINAL_STATUSES.has(status);
}

type Node = OrchestrationV2ExecutionNode;
type TurnItem = OrchestrationV2TurnItem;

export type RunlessRootTurnCancellation =
  | { readonly type: "node"; readonly payload: Node }
  | { readonly type: "turn-item"; readonly payload: TurnItem };

/**
 * A provider-native subagent thread has no runs: its work is a runless root
 * turn, plus items under it (Claude's live progress item). Returns each open
 * root turn as cancelled, followed by its open runless items. Settled items,
 * messages and anything with a run are left alone.
 */
export function cancelRunlessRootTurnWork(input: {
  readonly nodes: ReadonlyArray<Node>;
  readonly turnItems: ReadonlyArray<TurnItem>;
  readonly now: DateTime.Utc;
  readonly skipNodeIds?: ReadonlySet<string>;
  readonly skipItemIds?: ReadonlySet<string>;
}): Array<RunlessRootTurnCancellation> {
  const cancellations: Array<RunlessRootTurnCancellation> = [];
  const cancelledItemIds = new Set(input.skipItemIds ?? []);
  for (const node of input.nodes) {
    if (
      node.kind !== "root_turn" ||
      node.runId !== null ||
      !isNonterminalWorkStatus(node.status) ||
      input.skipNodeIds?.has(node.id) === true
    ) {
      continue;
    }
    cancellations.push({
      type: "node",
      payload: { ...node, status: "cancelled", completedAt: input.now },
    });
    for (const item of input.turnItems) {
      if (
        item.nodeId !== node.id ||
        item.runId !== null ||
        !isNonterminalWorkStatus(item.status) ||
        cancelledItemIds.has(item.id)
      ) {
        continue;
      }
      cancelledItemIds.add(item.id);
      cancellations.push({
        type: "turn-item",
        payload: {
          ...item,
          status: "cancelled",
          completedAt: input.now,
          updatedAt: input.now,
          ...(item.type === "reasoning" || item.type === "assistant_message"
            ? { streaming: false }
            : {}),
        },
      });
    }
  }
  return cancellations;
}

/** One subagent run a closed process reported, named by when that run started. */
export interface EndedSubagentRun {
  readonly id: NodeId;
  readonly startedAt: DateTime.Utc | null;
}

/** What proves which subagents the ended process ran. */
export type EndedProcessScope =
  // The provider session's process is gone. A subagent is its own when the
  // provider thread it runs on is still bound to that session: a turn only
  // ever runs on the session its provider thread names, so work on a thread
  // bound to another (newer) session is that session's.
  | { readonly type: "session"; readonly providerSessionId: ProviderSessionId }
  // A process reported the subagent runs it held. A run started since (a
  // resume in a newer process) is a different run and stays.
  | { readonly type: "process"; readonly runs: ReadonlyArray<EndedSubagentRun> };

function sameInstant(left: DateTime.Utc | null, right: DateTime.Utc | null): boolean {
  return left === null || right === null
    ? left === right
    : DateTime.toEpochMillis(left) === DateTime.toEpochMillis(right);
}

/**
 * The provider thread a subagent runs on: its own (Codex-style child provider
 * threads), else the thread of the run that launched it (Claude).
 */
function subagentProviderThreadId(
  subagent: OrchestrationV2Subagent,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "providerThreadId">>,
): ProviderThreadId | null {
  if (subagent.providerThreadId !== null) return subagent.providerThreadId;
  if (subagent.runId === null) return null;
  return runs.find((run) => run.id === subagent.runId)?.providerThreadId ?? null;
}

/** Open provider-native subagents the ended process provably ran. */
export function selectEndedSubagents(input: {
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "providerThreadId">>;
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly scope: EndedProcessScope;
}): Array<OrchestrationV2Subagent> {
  const { scope } = input;
  const sessionProviderThreadIds =
    scope.type === "session"
      ? new Set(
          input.providerThreads
            .filter((thread) => thread.providerSessionId === scope.providerSessionId)
            .map((thread) => thread.id),
        )
      : null;
  return input.subagents.filter((subagent) => {
    if (
      subagent.origin !== "provider_native" ||
      subagent.driver !== input.driver ||
      subagent.providerInstanceId !== input.providerInstanceId ||
      !isNonterminalWorkStatus(subagent.status)
    ) {
      return false;
    }
    if (scope.type === "process") {
      const ended = scope.runs.find((run) => run.id === subagent.id);
      return ended !== undefined && sameInstant(ended.startedAt, subagent.startedAt);
    }
    const providerThreadId = subagentProviderThreadId(subagent, input.runs);
    return providerThreadId !== null && sessionProviderThreadIds?.has(providerThreadId) === true;
  });
}

/** Background-work lists only the ended session's process could still empty. */
export function rostersEndedWithSession(input: {
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly providerSessionId: ProviderSessionId;
}): Array<OrchestrationV2ProviderThread> {
  return input.providerThreads.filter(
    (thread) =>
      thread.providerSessionId === input.providerSessionId &&
      (thread.pendingBackgroundTasks?.length ?? 0) > 0,
  );
}

/**
 * Settle a thread's work that ended with a provider process: cancel the open
 * records of the subagents it provably ran (entity, parent row and node, the
 * child thread's runless root turn) and, when the whole session ended, empty
 * the background-work lists of its provider threads. Reads and writes happen
 * in one transaction, so a newer process's write cannot slip in between.
 */
export const settleWorkEndedWithProcess = Effect.fn(
  "OrphanedSubagentWork.settleWorkEndedWithProcess",
)(function* (input: {
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly threadId: ThreadId;
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerSessionId: ProviderSessionId;
  readonly scope: EndedProcessScope;
  /**
   * Checked inside the transaction: the session was opened again under the
   * same id, so a live process may hold its provider threads.
   */
  readonly sessionReopened?: Effect.Effect<boolean>;
}) {
  const store = input.projectionStore;
  const build = Effect.gen(function* () {
    if (input.sessionReopened !== undefined && (yield* input.sessionReopened)) return [];
    const { subagents, providerThreads } = yield* store.getThreadRecords(input.threadId, [
      "subagents",
      "providerThreads",
    ]);
    const runIds = [
      ...new Set(
        subagents.flatMap((subagent): Array<RunId> =>
          subagent.runId === null || subagent.providerThreadId !== null ? [] : [subagent.runId],
        ),
      ),
    ];
    const runs =
      input.scope.type === "session" && runIds.length > 0
        ? (yield* store.getThreadRecords(input.threadId, ["runs"], { runIds })).runs
        : [];
    const ended = selectEndedSubagents({
      subagents,
      runs,
      providerThreads,
      driver: input.driver,
      providerInstanceId: input.providerInstanceId,
      scope: input.scope,
    });
    const rosters =
      input.scope.type === "session"
        ? rostersEndedWithSession({
            providerThreads,
            providerSessionId: input.scope.providerSessionId,
          })
        : [];
    if (ended.length === 0 && rosters.length === 0) return [];

    const now = yield* DateTime.now;
    const events: Array<OrchestrationV2DomainEvent> = [];
    const allocateEventId = (threadId: ThreadId) =>
      input.idAllocator.allocate.event({ threadId, providerSessionId: input.providerSessionId });
    const base = (threadId: ThreadId) => ({
      threadId,
      driver: input.driver,
      providerInstanceId: input.providerInstanceId,
      occurredAt: now,
    });
    const parent =
      ended.length === 0
        ? { nodes: [], turnItems: [] }
        : yield* store.getThreadRecords(input.threadId, ["nodes", "turnItems"], {
            nodeIds: ended.map((subagent) => subagent.id),
            turnItemTypes: ["subagent"],
            turnItemStatuses: ["pending", "running", "waiting"],
          });

    for (const subagent of ended) {
      events.push({
        ...base(input.threadId),
        id: yield* allocateEventId(input.threadId),
        type: "subagent.updated",
        ...(subagent.runId === null ? {} : { runId: subagent.runId }),
        nodeId: subagent.id,
        payload: { ...subagent, status: "cancelled", completedAt: now, updatedAt: now },
      });
      const node = parent.nodes.find(
        (candidate) => candidate.id === subagent.id && isNonterminalWorkStatus(candidate.status),
      );
      if (node !== undefined) {
        events.push({
          ...base(input.threadId),
          id: yield* allocateEventId(input.threadId),
          type: "node.updated",
          ...(node.runId === null ? {} : { runId: node.runId }),
          nodeId: node.id,
          payload: { ...node, status: "cancelled", completedAt: now },
        });
      }
      for (const item of parent.turnItems) {
        if (item.type !== "subagent" || item.subagentId !== subagent.id) continue;
        events.push({
          ...base(input.threadId),
          id: yield* allocateEventId(input.threadId),
          type: "turn-item.updated",
          ...(item.runId === null ? {} : { runId: item.runId }),
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          payload: { ...item, status: "cancelled", completedAt: now, updatedAt: now },
        });
      }
      const childThreadId = subagent.childThreadId;
      if (childThreadId === null) continue;
      const child = yield* store.getThreadRecords(childThreadId, ["nodes", "turnItems"], {
        nodeStatuses: ["pending", "running", "waiting"],
        turnItemRunIds: [null],
        turnItemStatuses: ["pending", "running", "waiting"],
      });
      for (const cancellation of cancelRunlessRootTurnWork({
        nodes: child.nodes,
        turnItems: child.turnItems,
        now,
      })) {
        events.push(
          cancellation.type === "node"
            ? {
                ...base(childThreadId),
                id: yield* allocateEventId(childThreadId),
                type: "node.updated",
                nodeId: cancellation.payload.id,
                payload: cancellation.payload,
              }
            : {
                ...base(childThreadId),
                id: yield* allocateEventId(childThreadId),
                type: "turn-item.updated",
                ...(cancellation.payload.nodeId === null
                  ? {}
                  : { nodeId: cancellation.payload.nodeId }),
                payload: cancellation.payload,
              },
        );
      }
    }
    for (const providerThread of rosters) {
      events.push({
        id: yield* allocateEventId(input.threadId),
        type: "provider-thread.updated",
        threadId: input.threadId,
        driver: providerThread.driver,
        providerInstanceId: providerThread.providerInstanceId,
        occurredAt: now,
        payload: { ...providerThread, pendingBackgroundTasks: [], updatedAt: now },
      });
    }
    return events;
  });
  const stored = yield* input.eventSink.writeComputed({ build });
  return stored.length;
});

// Providers whose adapter starts every resumed subagent run strictly after the
// run it replaces (ClaudeAdapterV2 laterInstant), so a run's start identifies
// the run. Other adapters' start times are not run identities (OpenCode uses a
// tool part's start), so their records are not guarded.
const RUN_START_IDENTIFIES_RUN: ReadonlySet<string> = new Set(["claudeAgent"]);

export type SubagentRunRecordTable = "subagents" | "nodes" | "turn_items";

export interface SubagentRunUpdate {
  readonly table: SubagentRunRecordTable;
  readonly id: string;
  /** The start of the run this update belongs to. */
  readonly startedAt: DateTime.Utc;
  readonly nonterminal: boolean;
}

/**
 * An update to a provider-native subagent's run records (entity, parent node
 * and row, child root turn, runless work in the child thread), naming the
 * record's run by its start. Null for every other event.
 */
export function subagentRunUpdate(event: OrchestrationV2DomainEvent): SubagentRunUpdate | null {
  const of = (
    table: SubagentRunRecordTable,
    id: string,
    status: string,
    startedAt: DateTime.Utc,
  ) => ({
    table,
    id,
    startedAt,
    nonterminal: isNonterminalWorkStatus(status),
  });
  switch (event.type) {
    case "subagent.updated": {
      const subagent = event.payload;
      return subagent.origin === "provider_native" &&
        RUN_START_IDENTIFIES_RUN.has(subagent.driver) &&
        subagent.startedAt !== null
        ? of("subagents", subagent.id, subagent.status, subagent.startedAt)
        : null;
    }
    case "node.updated": {
      const node = event.payload;
      return (node.kind === "subagent" || (node.kind === "root_turn" && node.runId === null)) &&
        node.nativeItemRef !== null &&
        RUN_START_IDENTIFIES_RUN.has(node.nativeItemRef.driver) &&
        node.startedAt !== null
        ? of("nodes", node.id, node.status, node.startedAt)
        : null;
    }
    case "turn-item.updated": {
      const item = event.payload;
      if (item.startedAt === null) return null;
      if (item.type === "subagent") {
        return RUN_START_IDENTIFIES_RUN.has(item.driver)
          ? of("turn_items", item.id, item.status, item.startedAt)
          : null;
      }
      // Work inside a child thread (a subagent's tool call): runless, and it
      // only ever runs in the process that started it.
      return item.runId === null &&
        item.nodeId !== null &&
        item.type !== "approval_request" &&
        item.type !== "user_input_request" &&
        item.nativeItemRef !== null &&
        RUN_START_IDENTIFIES_RUN.has(item.nativeItemRef.driver)
        ? of("turn_items", item.id, item.status, item.startedAt)
        : null;
    }
    default:
      return null;
  }
}

/**
 * Output a process queued before it died, landing late. Runs only move
 * forward: an update from an older run than the stored one is stale, and a
 * cancelled run never runs again under the same start. A resume is a new run
 * with a later start and is let through; so is a late settled update (history)
 * of the stored run.
 */
export function isStaleSubagentRunUpdate(
  stored: { readonly status: string | null; readonly startedAt: string | null } | undefined,
  update: Pick<SubagentRunUpdate, "startedAt" | "nonterminal">,
): boolean {
  if (stored === undefined || stored.startedAt === null) return false;
  const storedStart = Date.parse(stored.startedAt);
  const updateStart = DateTime.toEpochMillis(update.startedAt);
  if (Number.isNaN(storedStart)) return false;
  if (updateStart < storedStart) return true;
  return update.nonterminal && stored.status === "cancelled" && updateStart === storedStart;
}
