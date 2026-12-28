import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";

/**
 * Match the V1 conversation windows. The byte budget is a hard cap on every
 * window and page except for the newest row, which is always admitted so one
 * oversized row cannot deadlock paging. A window may therefore start inside a
 * turn; the cursor continues from exactly that row.
 */
export const THREAD_HISTORY_PAGE_POLICY = {
  maxUserTurns: 10,
  maxItems: 75,
  maxEncodedBytes: 1_048_576,
} as const;

export const OLDER_THREAD_USER_TURN_LIMIT = 20;
export const THREAD_HISTORY_MAX_RAW_TURNS = 150;

/**
 * Stored-byte budget when explicitly paging through older history.
 * Stored rows still carry command output that the wire projection
 * drops (roughly a tenth survives on tool-heavy threads), so this is several
 * times the wire budget; the selector below enforces the wire budget.
 */
export const THREAD_HISTORY_QUERY_BYTE_BUDGET = 4 * THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes;

// A cold open can coincide with many other sessions reconnecting. Limit the
// initial SQL payload before decoding items and walking their node ancestry.
// Older rows stay accessible via the normal history cursor.
export const THREAD_INITIAL_QUERY_BYTE_BUDGET = THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes;

/** Extra rows let the projection query retain an inclusive cursor and prove another page exists. */
export const THREAD_HISTORY_SNAPSHOT_ROW_LIMIT = THREAD_HISTORY_PAGE_POLICY.maxItems + 2;

/** Reject absurd cursors before base64 work or JSON parse. */
export const THREAD_HISTORY_CURSOR_MAX_LENGTH = 4_096;

export type ThreadHistoryPagePolicy = {
  readonly maxUserTurns?: number | undefined;
  readonly maxItems: number;
  readonly maxEncodedBytes: number;
};

export type ThreadHistoryCursorPayload = {
  readonly v: 1;
  readonly seq: number;
  readonly st: string;
  readonly si: string;
  readonly p: number;
};

export type SelectTimelinePageResult = {
  readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly nextCursor: string | null;
  readonly hasMoreHistory: boolean;
};

export type BoundedProjectionResult = {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly historyCursor: string | null;
  readonly hasMoreHistory: boolean;
  /** Max ordinal across the authoritative full projection's local turnItems. */
  readonly latestLocalTurnOrdinal: number | null;
  readonly payloadBudgetExceeded: boolean;
};

export class InvalidThreadHistoryCursorError extends Error {
  readonly _tag = "InvalidThreadHistoryCursorError";
  constructor(message = "Invalid thread history cursor.") {
    super(message);
    this.name = "InvalidThreadHistoryCursorError";
  }
}

function bytesOfJson(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** Ordinary history-page cost: one projected row (item is nested once). */
export function projectedRowEncodedBytes(row: OrchestrationV2ProjectedTurnItem): number {
  return bytesOfJson(row);
}

/**
 * Bounded-snapshot cost: local rows also land in `projection.turnItems`, so
 * charge the nested item a second time. Inherited rows only appear in the
 * visible list.
 */
export function projectedRowBoundedSnapshotEncodedBytes(
  row: OrchestrationV2ProjectedTurnItem,
  threadId: ThreadId | string,
): number {
  const rowBytes = projectedRowEncodedBytes(row);
  if (row.visibility === "local" || String(row.sourceThreadId) === String(threadId)) {
    return rowBytes + bytesOfJson(row.item);
  }
  return rowBytes;
}

function renumberPositions(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): OrchestrationV2ProjectedTurnItem[] {
  return items.map((row, position) => (row.position === position ? row : { ...row, position }));
}

function encodeCursorPayload(payload: ThreadHistoryCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function encodeThreadHistoryCursor(input: {
  readonly snapshotSequence: number;
  readonly sourceThreadId: ThreadId | string;
  readonly sourceItemId: TurnItemId | string;
  readonly position: number;
}): string {
  return encodeCursorPayload({
    v: 1,
    seq: input.snapshotSequence,
    st: String(input.sourceThreadId),
    si: String(input.sourceItemId),
    p: input.position,
  });
}

export function decodeThreadHistoryCursor(cursor: string): ThreadHistoryCursorPayload {
  if (cursor.length === 0 || cursor.length > THREAD_HISTORY_CURSOR_MAX_LENGTH) {
    throw new InvalidThreadHistoryCursorError();
  }
  let parsed: unknown;
  try {
    const json = Buffer.from(cursor, "base64url").toString("utf8");
    parsed = JSON.parse(json) as unknown;
  } catch {
    throw new InvalidThreadHistoryCursorError();
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("v" in parsed) ||
    (parsed as { v: unknown }).v !== 1 ||
    !("seq" in parsed) ||
    typeof (parsed as { seq: unknown }).seq !== "number" ||
    !Number.isInteger((parsed as { seq: number }).seq) ||
    (parsed as { seq: number }).seq < 0 ||
    !("st" in parsed) ||
    typeof (parsed as { st: unknown }).st !== "string" ||
    (parsed as { st: string }).st.length === 0 ||
    !("si" in parsed) ||
    typeof (parsed as { si: unknown }).si !== "string" ||
    (parsed as { si: string }).si.length === 0 ||
    !("p" in parsed) ||
    typeof (parsed as { p: unknown }).p !== "number" ||
    !Number.isInteger((parsed as { p: number }).p) ||
    (parsed as { p: number }).p < 0
  ) {
    throw new InvalidThreadHistoryCursorError();
  }
  return parsed as ThreadHistoryCursorPayload;
}

export function isThreadHistoryTurnStart(item: OrchestrationV2TurnItem): boolean {
  return (
    item.type === "user_message" &&
    (item.inputIntent === "turn_start" || item.inputIntent === "queued_turn")
  );
}

/** Steering belongs to its existing turn and must not consume another page slot. */
export function isThreadHistoryUserTurn(item: OrchestrationV2TurnItem): boolean {
  return (
    isThreadHistoryTurnStart(item) && item.type === "user_message" && item.createdBy === "user"
  );
}

/**
 * Walk a chronological timeline backward from the exclusive end, collecting rows
 * through complete user turns or the row budget, whichever comes first, and
 * never past the byte budget. The newest row is always admitted so oversized
 * items cannot deadlock paging. `windowTruncated` marks the oldest input row as
 * the query's proof row: it is never selected, so the page reports older history
 * even when the budget would have admitted it.
 */
function selectOlderTimelinePage(input: {
  readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly exclusiveEndIndex: number;
  readonly snapshotSequence: number;
  readonly policy?: ThreadHistoryPagePolicy | undefined;
  readonly rowEncodedBytes?: ((row: OrchestrationV2ProjectedTurnItem) => number) | undefined;
  readonly windowTruncated?: boolean | undefined;
}): SelectTimelinePageResult {
  const policy = input.policy ?? THREAD_HISTORY_PAGE_POLICY;
  const rowCost = input.rowEncodedBytes ?? projectedRowEncodedBytes;
  const end = Math.min(Math.max(input.exclusiveEndIndex, 0), input.items.length);
  const floorIndex = input.windowTruncated === true ? 1 : 0;
  if (end <= floorIndex) {
    return { items: [], nextCursor: null, hasMoreHistory: false };
  }

  const selected: OrchestrationV2ProjectedTurnItem[] = [];
  let encodedBytes = 0;
  let userTurns = 0;
  let rawTurns = 0;
  const turnLimit = input.items.slice(0, end).some((row) => isThreadHistoryTurnStart(row.item))
    ? policy.maxUserTurns
    : undefined;
  for (let index = end - 1; index >= floorIndex; index -= 1) {
    const row = input.items[index]!;
    const rowBytes = rowCost(row);
    if (
      selected.length > 0 &&
      (encodedBytes + rowBytes > policy.maxEncodedBytes ||
        (turnLimit === undefined
          ? selected.length >= policy.maxItems
          : userTurns >= turnLimit || rawTurns >= THREAD_HISTORY_MAX_RAW_TURNS))
    ) {
      break;
    }
    selected.push(row);
    encodedBytes += rowBytes;
    if (isThreadHistoryUserTurn(row.item)) userTurns += 1;
    if (isThreadHistoryTurnStart(row.item)) rawTurns += 1;
  }
  selected.reverse();

  const oldest = selected[0];
  const oldestIndex = oldest
    ? input.items.findIndex(
        (row) =>
          row.sourceThreadId === oldest.sourceThreadId && row.sourceItemId === oldest.sourceItemId,
      )
    : -1;
  const hasMoreHistory = oldestIndex > 0;
  const nextCursor =
    hasMoreHistory && oldest
      ? encodeThreadHistoryCursor({
          snapshotSequence: input.snapshotSequence,
          sourceThreadId: oldest.sourceThreadId,
          sourceItemId: oldest.sourceItemId,
          position: oldest.position,
        })
      : null;

  return {
    items: renumberPositions(selected),
    nextCursor,
    hasMoreHistory,
  };
}

export function selectRecentTimelineWindow(input: {
  readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly snapshotSequence: number;
  readonly policy?: ThreadHistoryPagePolicy | undefined;
  readonly rowEncodedBytes?: ((row: OrchestrationV2ProjectedTurnItem) => number) | undefined;
  readonly windowTruncated?: boolean | undefined;
}): SelectTimelinePageResult {
  return selectOlderTimelinePage({
    items: input.items,
    exclusiveEndIndex: input.items.length,
    snapshotSequence: input.snapshotSequence,
    windowTruncated: input.windowTruncated,
    ...(input.policy === undefined ? {} : { policy: input.policy }),
    ...(input.rowEncodedBytes === undefined ? {} : { rowEncodedBytes: input.rowEncodedBytes }),
  });
}

function findCursorIndex(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  cursor: ThreadHistoryCursorPayload,
): number {
  const byIdentity = items.findIndex(
    (row) => String(row.sourceThreadId) === cursor.st && String(row.sourceItemId) === cursor.si,
  );
  if (byIdentity !== -1) {
    return byIdentity;
  }
  // Identity miss can happen if the cursor item was deleted; fall back to the
  // recorded position clamped into the current timeline so pagination can
  // continue from a stable-ish anchor rather than failing hard. Clamp to
  // items.length (exclusive end) so a shrunken timeline never 400s forever.
  // decodeThreadHistoryCursor already guarantees p is a non-negative integer.
  return Math.min(cursor.p, items.length);
}

export function selectHistoryPageFromCursor(input: {
  readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly cursor: string;
  readonly snapshotSequence: number;
  readonly policy?: ThreadHistoryPagePolicy | undefined;
  readonly windowTruncated?: boolean | undefined;
}): SelectTimelinePageResult {
  const decoded = decodeThreadHistoryCursor(input.cursor);
  const anchorIndex = findCursorIndex(input.items, decoded);
  return selectOlderTimelinePage({
    items: input.items,
    exclusiveEndIndex: anchorIndex,
    snapshotSequence: input.snapshotSequence,
    windowTruncated: input.windowTruncated,
    policy: input.policy ?? {
      ...THREAD_HISTORY_PAGE_POLICY,
      maxUserTurns: OLDER_THREAD_USER_TURN_LIMIT,
    },
  });
}

function isLocalProjectedRow(
  projection: OrchestrationV2ThreadProjection,
  row: OrchestrationV2ProjectedTurnItem,
): boolean {
  return row.visibility === "local" || String(row.sourceThreadId) === String(projection.thread.id);
}

function pendingRuntimeRequestIds(
  projection: Pick<OrchestrationV2ThreadProjection, "runtimeRequests">,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const request of projection.runtimeRequests) {
    if (
      request.status === "pending" &&
      request.kind !== "auth_refresh" &&
      request.kind !== "dynamic_tool_call"
    ) {
      ids.add(String(request.id));
    }
  }
  return ids;
}

function isPendingRuntimeRequestTurnItem(
  item: OrchestrationV2TurnItem,
  pendingIds: ReadonlySet<string>,
): boolean {
  return (
    (item.type === "user_input_request" || item.type === "approval_request") &&
    pendingIds.has(String(item.requestId))
  );
}

/**
 * Keep small non-window dependency items in `turnItems` without adding them to
 * `visibleTurnItems`:
 * - `run_interrupt_request`: required for visibility of `run_interrupt_result`
 *   rows when older pages or live updates arrive.
 * - `user_input_request` / `approval_request` backing a `pending` runtime
 *   request: required by `derivePendingThreadRequests` so an open question or
 *   approval card (and its Dismiss action) stays visible even after newer turns
 *   push the original request item past the bounded timeline window.
 */
function retainedDependencyTurnItems(
  projection: OrchestrationV2ThreadProjection,
  visible: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  pendingIds: ReadonlySet<string>,
): OrchestrationV2TurnItem[] {
  const visibleLocalIds = new Set<string>();
  for (const row of visible) {
    if (isLocalProjectedRow(projection, row)) {
      visibleLocalIds.add(String(row.sourceItemId));
    }
  }

  const retained: OrchestrationV2TurnItem[] = [];
  for (const item of projection.turnItems) {
    if (
      item.type !== "run_interrupt_request" &&
      !isPendingRuntimeRequestTurnItem(item, pendingIds)
    ) {
      continue;
    }
    // Already covered by local turnItems for the visible window.
    if (visibleLocalIds.has(String(item.id))) {
      continue;
    }
    retained.push(item);
  }
  return retained;
}

function localTurnItemsForVisibleWindow(
  projection: OrchestrationV2ThreadProjection,
  visible: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): OrchestrationV2TurnItem[] {
  const localIds = new Set<string>();
  for (const row of visible) {
    if (isLocalProjectedRow(projection, row)) {
      localIds.add(String(row.sourceItemId));
    }
  }
  if (localIds.size === 0) {
    return [];
  }
  return projection.turnItems.filter((item) => localIds.has(String(item.id)));
}

/**
 * Messages the bounded snapshot keeps whatever the window holds: the latest and
 * live runs' messages (a running turn can hold megabytes) and delegated
 * completions. Their bytes come out of the window budget.
 */
function alwaysRetainedMessages(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection["messages"] {
  const latestRun = projection.runs.reduce<(typeof projection.runs)[number] | null>(
    (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
    null,
  );
  const retainedRunIds = new Set<string>();
  const retainedMessageIds = new Set<string>();
  for (const run of projection.runs) {
    if (
      run.id === latestRun?.id ||
      run.status === "preparing" ||
      run.status === "starting" ||
      run.status === "running" ||
      run.status === "waiting" ||
      run.status === "queued"
    ) {
      retainedRunIds.add(String(run.id));
      retainedMessageIds.add(String(run.userMessageId));
    }
  }
  return projection.messages.filter(
    (message) =>
      retainedMessageIds.has(String(message.id)) ||
      (message.runId !== null && retainedRunIds.has(String(message.runId))) ||
      message.delegatedCompletion !== undefined,
  );
}

function messagesForBoundedProjection(
  projection: OrchestrationV2ThreadProjection,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): OrchestrationV2ThreadProjection["messages"] {
  const retainedMessageIds = new Set<string>();
  for (const item of turnItems) {
    if ("messageId" in item) {
      retainedMessageIds.add(String(item.messageId));
    }
  }
  const always = new Set(alwaysRetainedMessages(projection).map((message) => String(message.id)));
  return projection.messages.filter(
    (message) => retainedMessageIds.has(String(message.id)) || always.has(String(message.id)),
  );
}

/**
 * Max local turn ordinal over the authoritative full projection turnItems.
 * Used as a cheap partial-timeline watermark so old missing turn-item updates
 * cannot append newest when the bounded window has no local rows.
 */
export function computeLatestLocalTurnOrdinal(
  turnItems: ReadonlyArray<{ readonly ordinal: number }>,
): number | null {
  let latest: number | null = null;
  for (const item of turnItems) {
    if (latest === null || item.ordinal > latest) {
      latest = item.ordinal;
    }
  }
  return latest;
}

/**
 * Encoded timeline contribution for a bounded snapshot: visible rows plus the
 * duplicated local turnItems and any retained interrupt-request dependencies.
 */
export function boundedTimelineEncodedBytes(input: {
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): number {
  let total = 0;
  for (const row of input.visibleTurnItems) {
    total += projectedRowEncodedBytes(row);
  }
  for (const item of input.turnItems) {
    total += bytesOfJson(item);
  }
  return total;
}

/**
 * Builds a partial thread projection with full control-plane arrays and a
 * bounded recent timeline window plus matching local turnItems.
 */
export function buildBoundedThreadProjection(input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly snapshotSequence: number;
  readonly policy?: ThreadHistoryPagePolicy | undefined;
  /** The store cut the window by bytes, so its oldest row only proves older history exists. */
  readonly windowTruncated?: boolean | undefined;
}): BoundedProjectionResult {
  const policy = input.policy ?? THREAD_HISTORY_PAGE_POLICY;
  const threadId = input.projection.thread.id;
  const controlProjection = {
    ...input.projection,
    plans: input.projection.plans.filter((plan) => plan.status === "active"),
    contextHandoffs: input.projection.contextHandoffs.filter(
      (handoff) => handoff.status === "pending" || handoff.status === "ready",
    ),
  };
  const latestLocalTurnOrdinal = computeLatestLocalTurnOrdinal(input.projection.turnItems);

  const pendingRequestIds = pendingRuntimeRequestIds(controlProjection);

  // Reserve bytes for small out-of-window dependencies (interrupt requests and
  // items backing pending runtime requests) retained in `turnItems`.
  const dependencyReserve = (() => {
    // Upper bound: all dependency items in the projection. Window selection
    // uses this reserve so the final contribution stays under the cap.
    let reserve = 0;
    for (const item of controlProjection.turnItems) {
      if (
        item.type === "run_interrupt_request" ||
        isPendingRuntimeRequestTurnItem(item, pendingRequestIds)
      ) {
        reserve += bytesOfJson(item);
      }
    }
    return reserve;
  })();
  const controlBytes = bytesOfJson({
    ...controlProjection,
    messages: alwaysRetainedMessages(controlProjection),
    turnItems: [],
    visibleTurnItems: [],
  });
  // A message-backed row also lands in `messages`, so its text is charged a third time.
  const messageBytesById = new Map<string, number>();
  for (const message of controlProjection.messages) {
    messageBytesById.set(String(message.id), bytesOfJson(message));
  }
  // Control records can fill the byte target on heavy threads. Keep an eighth
  // of it for the timeline so the thread still opens on readable history.
  const windowBudget = Math.max(
    Math.floor(policy.maxEncodedBytes / 8),
    policy.maxEncodedBytes - dependencyReserve - controlBytes - 1_024,
  );
  const windowPolicy: ThreadHistoryPagePolicy = {
    maxUserTurns: policy.maxUserTurns,
    maxItems: policy.maxItems,
    maxEncodedBytes: windowBudget,
  };

  const window = selectRecentTimelineWindow({
    items: controlProjection.visibleTurnItems,
    snapshotSequence: input.snapshotSequence,
    policy: windowPolicy,
    windowTruncated: input.windowTruncated,
    rowEncodedBytes: (row) =>
      projectedRowBoundedSnapshotEncodedBytes(row, threadId) +
      ("messageId" in row.item ? (messageBytesById.get(String(row.item.messageId)) ?? 0) : 0),
  });
  const visibleTurnItems = renumberPositions(window.items);
  const windowTurnItems = localTurnItemsForVisibleWindow(controlProjection, visibleTurnItems);
  const dependencyTurnItems = retainedDependencyTurnItems(
    controlProjection,
    visibleTurnItems,
    pendingRequestIds,
  );
  const turnItemById = new Map<string, OrchestrationV2TurnItem>();
  for (const item of windowTurnItems) {
    turnItemById.set(String(item.id), item);
  }
  for (const item of dependencyTurnItems) {
    turnItemById.set(String(item.id), item);
  }
  const turnItems = [...turnItemById.values()];

  const visiblePlanIds = new Set(
    turnItems.flatMap((item) =>
      item.type === "proposed_plan" || item.type === "todo_list" ? [String(item.planId)] : [],
    ),
  );
  const visibleHandoffIds = new Set(
    turnItems.flatMap((item) => (item.type === "handoff" ? [String(item.contextHandoffId)] : [])),
  );
  const plans = input.projection.plans
    .filter((plan) => plan.status === "active" || visiblePlanIds.has(String(plan.id)))
    .map((plan) =>
      plan.status === "active"
        ? plan
        : plan.kind === "proposed_plan"
          ? { ...plan, markdown: "", detailInTurnItem: true as const }
          : { ...plan, explanation: undefined, detailInTurnItem: true as const },
    );
  const contextHandoffs = input.projection.contextHandoffs
    .filter(
      (handoff) =>
        handoff.status === "pending" ||
        handoff.status === "ready" ||
        visibleHandoffIds.has(String(handoff.id)),
    )
    .map((handoff) =>
      handoff.status === "pending" || handoff.status === "ready"
        ? handoff
        : { ...handoff, summaryText: "", detailInTurnItem: true as const },
    );

  const projection = {
    ...controlProjection,
    plans,
    contextHandoffs,
    messages: messagesForBoundedProjection(controlProjection, turnItems),
    turnItems,
    visibleTurnItems,
  };
  return {
    projection,
    historyCursor: window.nextCursor,
    hasMoreHistory: window.hasMoreHistory,
    // Always from the full projection so inherited-only windows still carry a
    // watermark for partial live reducers.
    latestLocalTurnOrdinal,
    payloadBudgetExceeded: bytesOfJson(projection) > policy.maxEncodedBytes,
  };
}
