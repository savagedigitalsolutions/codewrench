import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  createOrchestrationV2TurnItemVisibility,
  isOrchestrationV2TurnItemVisible,
} from "@t3tools/shared/orchestrationV2Timeline";

export type ApplyOrchestrationV2ProjectionEventOptions = {
  readonly partialTimeline?: boolean;
  readonly latestLocalTurnOrdinal?: number | null;
};

function findLastIndexById<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  id: unknown,
): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index]!.id === id) return index;
  }
  return -1;
}

function replaceAt<T>(items: ReadonlyArray<T>, index: number, item: T): ReadonlyArray<T> {
  if (items[index] === item) return items;
  const next = items.slice();
  next[index] = item;
  return next;
}

function upsertEntity<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  item: T,
): ReadonlyArray<T> {
  const index = findLastIndexById(items, item.id);
  if (index === -1) return [...items, item];
  return replaceAt(items, index, item);
}

function removeEntityById<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  id: unknown,
): ReadonlyArray<T> {
  const index = findLastIndexById(items, id);
  if (index === -1) return items;
  if (items.length === 1) return [];
  const next = items.slice();
  next.splice(index, 1);
  return next;
}

function findLastVisibleRowIndex(
  rows: OrchestrationV2ThreadProjection["visibleTurnItems"],
  sourceItemId: OrchestrationV2TurnItem["id"],
): number {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index]!.sourceItemId === sourceItemId) return index;
  }
  return -1;
}

function removeVisibleItem(
  rows: OrchestrationV2ThreadProjection["visibleTurnItems"],
  sourceItemId: OrchestrationV2TurnItem["id"],
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  const index = findLastVisibleRowIndex(rows, sourceItemId);
  if (index === -1) return rows;
  return renumberVisibleItems([...rows.slice(0, index), ...rows.slice(index + 1)]);
}

function renumberVisibleItems(
  rows: OrchestrationV2ThreadProjection["visibleTurnItems"],
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  let changed = false;
  for (let position = 0; position < rows.length; position += 1) {
    if (rows[position]!.position !== position) {
      changed = true;
      break;
    }
  }
  if (!changed) return rows;
  return rows.map((row, position) => (row.position === position ? row : { ...row, position }));
}

function shouldShowLocalTurnItem(
  projection: OrchestrationV2ThreadProjection,
  item: OrchestrationV2TurnItem,
): boolean {
  return isOrchestrationV2TurnItemVisible({
    item,
    runs: projection.runs,
    attempts: projection.attempts,
    items: projection.turnItems,
  });
}

function runStatusAffectsVisibility(status: OrchestrationV2Run["status"] | undefined): boolean {
  return status === "rolled_back" || status === "cancelled";
}

function attemptStatusAffectsVisibility(
  status: OrchestrationV2RunAttempt["status"] | undefined,
): boolean {
  return status === "superseded";
}

function activeVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  const rows = projection.visibleTurnItems;
  const isVisible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items: projection.turnItems,
  });
  let next: Array<(typeof rows)[number]> | null = null;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const keep = row.visibility !== "local" || isVisible(row.item);
    if (!keep) {
      next ??= rows.slice(0, index);
      continue;
    }
    next?.push(row);
  }
  return next === null ? rows : renumberVisibleItems(next);
}

function oldestLocalTurnOrdinal(
  rows: OrchestrationV2ThreadProjection["visibleTurnItems"],
): number | null {
  let oldest: number | null = null;
  for (const row of rows) {
    if (row.visibility !== "local") continue;
    if (oldest === null || row.item.ordinal < oldest) {
      oldest = row.item.ordinal;
    }
  }
  return oldest;
}

function shouldDropMissingPartialTurnItem(
  projection: OrchestrationV2ThreadProjection,
  item: OrchestrationV2TurnItem,
  latestLocalTurnOrdinal: number | null | undefined,
): boolean {
  if (findLastVisibleRowIndex(projection.visibleTurnItems, item.id) !== -1) {
    return false;
  }
  if (
    latestLocalTurnOrdinal !== null &&
    latestLocalTurnOrdinal !== undefined &&
    item.ordinal <= latestLocalTurnOrdinal
  ) {
    return true;
  }
  const oldest = oldestLocalTurnOrdinal(projection.visibleTurnItems);
  return oldest !== null && item.ordinal < oldest;
}

function compareLocalOrder(
  left: Pick<OrchestrationV2TurnItem, "ordinal" | "id">,
  right: Pick<OrchestrationV2TurnItem, "ordinal" | "id">,
): number {
  if (left.ordinal !== right.ordinal) {
    return left.ordinal - right.ordinal;
  }
  return String(left.id).localeCompare(String(right.id));
}

function upsertVisibleTurnItem(
  projection: OrchestrationV2ThreadProjection,
  item: OrchestrationV2TurnItem,
  partialTimeline: boolean,
  latestLocalTurnOrdinal: number | null | undefined,
): OrchestrationV2ThreadProjection["visibleTurnItems"] {
  const rows = projection.visibleTurnItems;
  const index = findLastVisibleRowIndex(rows, item.id);
  const previous = index === -1 ? undefined : rows[index]!;
  if (
    previous !== undefined &&
    previous.visibility === "local" &&
    previous.sourceThreadId === item.threadId &&
    previous.sourceItemId === item.id &&
    previous.item === item
  ) {
    return rows;
  }
  if (
    index === -1 &&
    partialTimeline &&
    shouldDropMissingPartialTurnItem(projection, item, latestLocalTurnOrdinal)
  ) {
    return rows;
  }

  // Hot streaming fast path: updating an existing local item in place when its
  // authoritative sort key (ordinal, id) and contiguous position are unchanged.
  if (
    previous !== undefined &&
    previous.visibility === "local" &&
    previous.position === index &&
    previous.item.ordinal === item.ordinal &&
    previous.item.id === item.id
  ) {
    return replaceAt(rows, index, {
      position: index,
      visibility: "local" as const,
      sourceThreadId: item.threadId,
      sourceItemId: item.id,
      item,
    });
  }

  const next = {
    position: 0,
    visibility: "local" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  };

  // Hot append fast path: new live items almost always arrive in monotonic
  // ordinal order at the tail of an already-numbered timeline.
  if (index === -1) {
    if (rows.length === 0) {
      return [{ ...next, position: 0 }];
    }
    const tail = rows[rows.length - 1]!;
    if (
      tail.position === rows.length - 1 &&
      tail.visibility === "local" &&
      compareLocalOrder(tail.item, item) <= 0
    ) {
      return [...rows, { ...next, position: rows.length }];
    }
  }

  const updated = index === -1 ? rows.slice() : [...rows.slice(0, index), ...rows.slice(index + 1)];
  const insertionIndex = updated.findIndex(
    (row) => row.visibility === "local" && compareLocalOrder(row.item, item) > 0,
  );
  updated.splice(insertionIndex === -1 ? updated.length : insertionIndex, 0, next);
  return renumberVisibleItems(updated);
}

/** Applies one committed event to a matching thread projection. */
export function applyOrchestrationV2ProjectionEvent(
  projection: OrchestrationV2ThreadProjection | null,
  event: OrchestrationV2DomainEvent,
  options?: ApplyOrchestrationV2ProjectionEventOptions,
): OrchestrationV2ThreadProjection | null {
  if (projection === null || event.threadId !== projection.thread.id) return projection;

  const partialTimeline = options?.partialTimeline === true;
  const latestLocalTurnOrdinal = options?.latestLocalTurnOrdinal;
  const base = { ...projection, updatedAt: event.occurredAt };
  switch (event.type) {
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.settled":
    case "thread.unsettled":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.auto-settle-set":
    case "thread.pinned":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.active-reordered":
    case "thread.pull-request-synced":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
      return { ...base, thread: event.payload };
    // Reassigning a thread's project keeps thread.updatedAt unchanged; mirror that
    // on projection.updatedAt while still bumping for renames and other updates.
    case "thread.metadata-updated":
      return {
        ...projection,
        thread: event.payload,
        updatedAt:
          event.payload.updatedAt === projection.thread.updatedAt
            ? projection.updatedAt
            : event.occurredAt,
      };
    // Visited tracking is read state, not activity: skip the updatedAt bump.
    case "thread.visited":
    case "thread.marked-unread":
      return { ...projection, thread: event.payload };
    case "run.created":
    case "run.updated": {
      const existingIndex = findLastIndexById(base.runs, event.payload.id);
      const previousStatus = existingIndex === -1 ? undefined : base.runs[existingIndex]!.status;
      const nextRuns =
        existingIndex === -1
          ? [...base.runs, event.payload]
          : replaceAt(base.runs, existingIndex, event.payload);
      const next = { ...base, runs: nextRuns };
      if (
        !runStatusAffectsVisibility(previousStatus) &&
        !runStatusAffectsVisibility(event.payload.status)
      ) {
        return next;
      }
      return { ...next, visibleTurnItems: activeVisibleTurnItems(next) };
    }
    case "run.background-work-cancelled": {
      const existingIndex = findLastIndexById(base.runs, event.payload.runId);
      if (existingIndex === -1) return base;
      const current = base.runs[existingIndex]!;
      return {
        ...base,
        runs: replaceAt(base.runs, existingIndex, {
          ...current,
          restartCancelledBackgroundWork: event.payload.restartCancelledBackgroundWork,
        }),
      };
    }
    case "run-attempt.created":
    case "run-attempt.updated": {
      const existingIndex = findLastIndexById(base.attempts, event.payload.id);
      const previousStatus =
        existingIndex === -1 ? undefined : base.attempts[existingIndex]!.status;
      const nextAttempts =
        existingIndex === -1
          ? [...base.attempts, event.payload]
          : replaceAt(base.attempts, existingIndex, event.payload);
      const next = { ...base, attempts: nextAttempts };
      if (
        !attemptStatusAffectsVisibility(previousStatus) &&
        !attemptStatusAffectsVisibility(event.payload.status)
      ) {
        return next;
      }
      return { ...next, visibleTurnItems: activeVisibleTurnItems(next) };
    }
    case "node.updated":
      return { ...base, nodes: upsertEntity(base.nodes, event.payload) };
    case "subagent.updated":
      return { ...base, subagents: upsertEntity(base.subagents, event.payload) };
    case "provider-session.attached":
    case "provider-session.updated":
      return {
        ...base,
        providerSessions: upsertEntity(base.providerSessions, event.payload),
      };
    case "provider-session.detached":
      return {
        ...base,
        providerSessions: removeEntityById(base.providerSessions, event.payload.providerSessionId),
      };
    case "provider-thread.updated":
      return { ...base, providerThreads: upsertEntity(base.providerThreads, event.payload) };
    case "provider-turn.updated": {
      const existingIndex = findLastIndexById(base.providerTurns, event.payload.id);
      const current = existingIndex === -1 ? undefined : base.providerTurns[existingIndex];
      const tokenUsage = event.payload.tokenUsage ?? current?.tokenUsage;
      const answeringModel = event.payload.answeringModel ?? current?.answeringModel;
      const mergedTurn = {
        ...event.payload,
        ...(tokenUsage === undefined ? {} : { tokenUsage }),
        ...(answeringModel === undefined ? {} : { answeringModel }),
      };
      return {
        ...base,
        providerTurns:
          existingIndex === -1
            ? [...base.providerTurns, mergedTurn]
            : replaceAt(base.providerTurns, existingIndex, mergedTurn),
      };
    }
    case "runtime-request.updated":
      return { ...base, runtimeRequests: upsertEntity(base.runtimeRequests, event.payload) };
    case "message.updated":
      return { ...base, messages: upsertEntity(base.messages, event.payload) };
    case "plan.updated":
      return { ...base, plans: upsertEntity(base.plans, event.payload) };
    case "turn-item.updated": {
      const existingIndex = findLastIndexById(projection.turnItems, event.payload.id);
      if (
        partialTimeline &&
        existingIndex === -1 &&
        shouldDropMissingPartialTurnItem(projection, event.payload, latestLocalTurnOrdinal)
      ) {
        return projection;
      }
      const previous = existingIndex === -1 ? undefined : projection.turnItems[existingIndex];
      const nextTurnItems =
        existingIndex === -1
          ? [...base.turnItems, event.payload]
          : replaceAt(base.turnItems, existingIndex, event.payload);
      const next = { ...base, turnItems: nextTurnItems };
      // Only interrupt requests can change another item's visibility. Streaming
      // text/tool updates must not recheck every row against every run.
      const visible =
        event.payload.type === "run_interrupt_request" || previous?.type === "run_interrupt_request"
          ? { ...next, visibleTurnItems: activeVisibleTurnItems(next) }
          : next;
      return {
        ...next,
        visibleTurnItems: shouldShowLocalTurnItem(next, event.payload)
          ? upsertVisibleTurnItem(visible, event.payload, partialTimeline, latestLocalTurnOrdinal)
          : removeVisibleItem(visible.visibleTurnItems, event.payload.id),
      };
    }
    case "checkpoint-scope.created":
      return { ...base, checkpointScopes: upsertEntity(base.checkpointScopes, event.payload) };
    case "checkpoint.captured":
      return { ...base, checkpoints: upsertEntity(base.checkpoints, event.payload) };
    case "checkpoint.rollback-requested":
      return base;
    case "context-handoff.updated":
      return { ...base, contextHandoffs: upsertEntity(base.contextHandoffs, event.payload) };
    case "context-transfer.created":
    case "context-transfer.updated":
      return { ...base, contextTransfers: upsertEntity(base.contextTransfers, event.payload) };
  }
}
