import { CommandId, type OrchestrationV2ThreadShell, type ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { itemHardStop } from "../director/DirectorPolicy.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

const DAY_MS = 24 * 60 * 60 * 1_000;

/** The note a question closed by the sweep keeps; the Director's digest lists these. */
export const NO_ANSWER_REASON = (days: number) => `Closed: No Answer in ${days} Days`;

/** Kinds the sweep may close: questions and approvals. Tool calls and auth refreshes are not. */
const CLOSABLE_KINDS: ReadonlySet<string> = new Set([
  "user_input",
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);

export type StaleRequestThread = Pick<
  OrchestrationV2ThreadShell,
  | "pendingRuntimeRequest"
  | "activityRunStatus"
  | "archivedAt"
  | "latestUserMessageAt"
  | "latestRunRequestedAt"
  | "latestRunStartedAt"
  | "latestRunCompletedAt"
>;

const millis = (value: DateTime.Utc | null | undefined) =>
  value == null ? null : DateTime.toEpochMillis(value);

/** When anything last happened on the thread: a message, a run, or the question itself. */
function lastActivityMs(thread: StaleRequestThread): number | null {
  const values = [
    millis(thread.pendingRuntimeRequest?.createdAt),
    millis(thread.latestUserMessageAt),
    millis(thread.latestRunRequestedAt),
    millis(thread.latestRunStartedAt),
    millis(thread.latestRunCompletedAt),
  ].filter((value): value is number => value !== null);
  return values.length === 0 ? null : Math.max(...values);
}

/**
 * Whether the waiting question or approval on a thread has gone unanswered long enough to close.
 * Never closes on a thread with a live run, one a Director "needs Owner" item points at, or one
 * whose question reads as a hard stop: those wait for Owner however long it takes.
 */
export function staleRequestDecision(input: {
  readonly thread: StaleRequestThread;
  readonly nowMs: number;
  readonly expireAfterDays: number | null;
  readonly directorAsk: boolean;
  readonly hardStop: boolean;
}): "keep" | "close" {
  const { thread } = input;
  const request = thread.pendingRuntimeRequest;
  if (request === null || input.expireAfterDays === null) return "keep";
  if (!CLOSABLE_KINDS.has(request.kind)) return "keep";
  if (thread.archivedAt !== null) return "keep";
  if (thread.activityRunStatus != null) return "keep";
  if (input.directorAsk || input.hardStop) return "keep";
  const activityMs = lastActivityMs(thread);
  if (activityMs === null) return "keep";
  return input.nowMs - activityMs >= input.expireAfterDays * DAY_MS ? "close" : "keep";
}

/**
 * Words that make a waiting question the owner's decision for the sweep's purposes: money (a dollar
 * amount, prices, totals, invoices, payroll), client wording or sends, deleting data, secrets.
 * Wider than the Director's stop rule on purpose: the Director's rule decides whether work may
 * start, and was narrowed so routine work is not stopped (#269); here a false "keep" only leaves a
 * card Owner can close himself, while a false "close" drops his decision. On 2026-11-21 a question
 * asking whether open estimates move to the new second-shooter price ("moved to the new price",
 * "changes saved totals") passed the stop rule and would have been closed unanswered.
 */
const OWNER_DECISION_PATTERNS: ReadonlyArray<RegExp> = [
  /\$\s?\d/,
  /\b(prices?|pricing|repric\w*|totals?|rates?|fees?|invoices?|invoiced|billing|payroll|refunds?|discounts?|deposits?|payments?|charges?|charged|budgets?|spend)\b/i,
  /\b(wording|templates?|client message|send gate|text a client|email (the|a) client)\b/i,
  /\b(delete|deleting|drop|dropping|wipe|purge|destructive)\b/i,
  /\b(secrets?|passwords?|api keys?|tokens?|credentials?)\b/i,
];

/** Whether the question or approval text is one the sweep must leave for Owner. */
export const ownerDecisionText = (text: string): boolean =>
  itemHardStop(text) !== null || OWNER_DECISION_PATTERNS.some((pattern) => pattern.test(text));

/** Threads an open Director "needs Owner" item points at. Empty where the Director has no table. */
const directorAskThreads = (sql: Option.Option<SqlClient.SqlClient>) =>
  Option.match(sql, {
    onNone: () => Effect.succeed(new Set<string>()),
    onSome: (client) =>
      client<{ readonly thread_id: string }>`
        SELECT thread_id FROM director_items
        WHERE state = 'needs_owner' AND thread_id IS NOT NULL
      `.pipe(
        Effect.map((rows) => new Set(rows.map((row) => row.thread_id))),
        Effect.orElseSucceed(() => new Set<string>()),
      ),
  });

/** The words a hard stop is read from: the thread title, the questions or the approval prompt. */
const requestText = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  thread: OrchestrationV2ThreadShell,
  requestId: string,
) =>
  projections
    .getThreadRecords(thread.id, ["turnItems"], {
      turnItemTypes: ["approval_request", "user_input_request"],
    })
    .pipe(
      Effect.map(({ turnItems }) => {
        const parts: string[] = [thread.title];
        for (const item of turnItems) {
          if (item.type === "user_input_request" && item.requestId === requestId) {
            parts.push(...item.questions.map((question) => question.question));
          }
          if (item.type === "approval_request" && item.requestId === requestId && item.prompt) {
            parts.push(item.prompt);
          }
        }
        return parts.join("\n");
      }),
    );

/**
 * Closes every question or approval nobody answered within the setting's days, with the note
 * "Closed: No Answer in N Days". The thread's usual settle and archive rules then apply.
 */
export const expireStaleRequests = Effect.fn("StaleRequests.expireStaleRequests")(function* (deps: {
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly sql: Option.Option<SqlClient.SqlClient>;
  readonly expireAfterDays: number | null;
  readonly commandSuffix: string;
}) {
  if (deps.expireAfterDays === null) return [] as ReadonlyArray<ThreadId>;
  const expireAfterDays = deps.expireAfterDays;
  const snapshot = yield* deps.projections.getShellSnapshot({
    location: "active",
    unsettledOnly: true,
  });
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const due = snapshot.threads.filter(
    (thread) =>
      staleRequestDecision({
        thread,
        nowMs,
        expireAfterDays,
        directorAsk: false,
        hardStop: false,
      }) === "close",
  );
  if (due.length === 0) return [];
  const asks = yield* directorAskThreads(deps.sql);
  const closed: ThreadId[] = [];
  yield* Effect.forEach(
    due,
    (thread) =>
      Effect.gen(function* () {
        const request = thread.pendingRuntimeRequest;
        if (request === null) return;
        const text = yield* requestText(deps.projections, thread, request.id);
        const decision = staleRequestDecision({
          thread,
          nowMs,
          expireAfterDays,
          directorAsk: asks.has(thread.id),
          hardStop: ownerDecisionText(text),
        });
        if (decision !== "close") return;
        yield* deps.orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(
            `server:stale-request:${thread.id}:${request.id}:${deps.commandSuffix}`,
          ),
          threadId: thread.id,
          requestId: request.id,
          decision: "cancel",
          reason: NO_ANSWER_REASON(expireAfterDays),
        });
        closed.push(thread.id);
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("closing a stale request skipped", {
                threadId: thread.id,
                cause: Cause.pretty(cause),
              }),
        ),
      ),
    { concurrency: 4, discard: true },
  );
  if (closed.length > 0) {
    yield* Effect.logInfo("closed unanswered requests", { threadIds: closed });
  }
  return closed;
});
