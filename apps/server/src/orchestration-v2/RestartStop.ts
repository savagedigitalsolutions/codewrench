import type {
  EventId,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  RunId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

/**
 * Who stopped a run, read from its interrupt requests. A release owner stopping
 * work for a planned restart marks the request `forServerRestart`; any other
 * request is a person's stop, and a person's stop is final.
 */
export function restartStopKind(
  runId: RunId,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): "none" | "server_restart" | "person" {
  let kind: "none" | "server_restart" = "none";
  for (const item of turnItems) {
    if (item.runId !== runId || item.type !== "run_interrupt_request") continue;
    if (item.forServerRestart !== true) return "person";
    kind = "server_restart";
  }
  return kind;
}

/** The prompt that resumes a run the server's own restart cut short. */
export const RESTART_CONTINUATION_NOTE =
  "The CodeWrench server restarted while you were working. Before repeating any outside action that may have been half-finished (a message sent, a push, a merge, a deploy, a database or file write), check whether it already happened. Then continue where you left off.";

export const RESTART_GATE_REASONS = {
  question:
    "The CodeWrench server restarted while this turn was waiting on your answer to its question, and that question ended with the restart, so the turn was not resumed and messages queued after it wait too. Send your answer as a message to continue.",
  request:
    "The CodeWrench server restarted while this turn was waiting on your approval or input, and that request ended with the restart, so the turn was not resumed and messages queued after it wait too. Send a message to continue.",
  stopped:
    "This turn was stopped before the CodeWrench server restarted, so messages queued after it were not started. Send or resume them to continue.",
} as const;

/** The reason recovery records on a request the restart itself ended. */
export function restartEndedRequestReason(trigger: "startup" | "shutdown"): string {
  return `The server ${trigger === "startup" ? "restarted" : "shut down"} before this runtime request was resolved.`;
}

const RESTART_ENDED_REASONS = new Set([
  restartEndedRequestReason("startup"),
  restartEndedRequestReason("shutdown"),
]);

type GateRequest = OrchestrationV2ThreadProjection["runtimeRequests"][number];

/** Ended by a server restart or shutdown, not answered, dismissed or declined. */
function endedByRestart(request: GateRequest): boolean {
  return (
    (request.status === "expired" || request.status === "cancelled") &&
    request.responseCapability.type === "not_resumable" &&
    RESTART_ENDED_REASONS.has(request.responseCapability.reason)
  );
}

/**
 * Why a run must not be resumed after a restart, or null. A run holds when it
 * was blocked on a native approval or input request (one the provider itself
 * waits on) that is still pending, or that a restart ended unanswered. Each
 * request is judged on its own: an answered one never excuses another. No
 * later request can supersede a restart-ended one within the same run: the
 * recovery pass that ends a request also cuts the run, and work resumes only in
 * a new run, whose own requests are what count for it. A request someone
 * answered, declined or dismissed, or that the provider withdrew, does not hold
 * the run. Message-answered questions (asynchronous ask_user) never hold it:
 * they do not block the turn, survive the restart, and keep the thread's
 * attention while the work resumes. Only the run's own requests count.
 */
export function restartGateReason(
  runId: RunId,
  projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "runtimeRequests">,
): string | null {
  const nodeIds = new Set(
    (projection.nodes ?? []).filter((node) => node.runId === runId).map((node) => node.id),
  );
  const open = (projection.runtimeRequests ?? []).filter(
    (request) =>
      nodeIds.has(request.nodeId) &&
      request.responseCapability.type !== "message" &&
      (request.status === "pending" || endedByRestart(request)),
  );
  if (open.length === 0) return null;
  return open.some((request) => request.kind === "user_input")
    ? RESTART_GATE_REASONS.question
    : RESTART_GATE_REASONS.request;
}

const RESTART_NOT_RESUMED_TITLE = "Not resumed after restart";

/**
 * Whether recovery already left this run stopped. The notice is the durable
 * record of that decision: a graceful shutdown tears provider sessions down
 * afterwards, and that teardown can withdraw the request it was waiting on, so
 * the request alone no longer shows the run was blocked.
 */
export function restartHeld(
  runId: RunId,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): boolean {
  return turnItems.some(
    (item) =>
      item.runId === runId &&
      item.type === "system_notice" &&
      item.title === RESTART_NOT_RESUMED_TITLE,
  );
}

/** The thread's visible record of a run recovery left stopped, one per run. */
export function restartNotResumedNotice(input: {
  readonly run: OrchestrationV2Run;
  readonly reason: string;
  readonly eventId: EventId;
  readonly itemId: TurnItemId;
  readonly ordinal: number;
  readonly now: DateTime.Utc;
}): OrchestrationV2DomainEvent {
  const { run } = input;
  return {
    id: input.eventId,
    type: "turn-item.updated",
    threadId: run.threadId,
    runId: run.id,
    ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
    providerInstanceId: run.providerInstanceId,
    occurredAt: input.now,
    payload: {
      id: input.itemId,
      threadId: run.threadId,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerThreadId: run.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.ordinal,
      status: "completed",
      title: RESTART_NOT_RESUMED_TITLE,
      startedAt: input.now,
      completedAt: input.now,
      updatedAt: input.now,
      type: "system_notice",
      message: input.reason,
    },
  };
}
