import type { RunId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "./IdAllocator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** The share of host memory in use above which no further run starts. The Director's own default. */
const HOST_MEMORY_ADMISSION_PERCENT = 85;
/** How long a run that was told to wait stays out of the queue before it asks again. */
export const RUN_ADMISSION_RETRY_MS = 15_000;
/**
 * A started run that has shown nothing for this long no longer holds a slot,
 * so one hung provider cannot shrink the cap for good. "Shown" means a
 * conversation item of the run was added or changed, or the run was started or
 * let through here. Deliberately long: the only cost of a wrong guess is one
 * run over the cap for a while. Nothing is stopped because of it.
 */
export const STUCK_RUN_QUIET_MS = 2 * 60 * 60_000;
/** A held run's shown reason is refreshed at most this often while only its numbers change. */
const HOLD_REASON_REFRESH_MS = 60_000;

interface RunAdmissionInput {
  /** Null means no cap: every run starts at once, as before. */
  readonly maxConcurrentRuns: number | null;
  /** Runs already started, not counting this one or any run still waiting here. */
  readonly runningRuns: number;
  /** Runs in threads the owner started that are waiting here, not counting this one. */
  readonly waitingUserRuns: number;
  /** Whether this run is in a thread the owner started. */
  readonly userCreated: boolean;
  readonly hostMemoryUsedPercent: number | null;
}

type RunAdmissionHoldKind = "slots" | "memory" | "owner-first";

type RunAdmissionDecision =
  | { readonly admit: true }
  | { readonly admit: false; readonly kind: RunAdmissionHoldKind; readonly reason: string };

/** One run the store shows as starting or running, as the cap sees it. */
interface ActiveRunFacts {
  readonly status: "starting" | "running";
  /** Whether the cap is holding it: asked here and was told to wait, or carries a shown reason. */
  readonly held: boolean;
  /** Whether a question or approval for the owner is open in its thread. */
  readonly awaitingUser: boolean;
  /** Latest sign of life in epoch milliseconds; null when none is known. */
  readonly lastActivityAt: number | null;
}

/**
 * Whether a run takes one of the slots. Three kinds do not:
 * - a run this cap is holding (it is marked starting but has not begun);
 * - a run waiting for the owner's answer or approval. It may sit for days and
 *   does no work meanwhile. It still uses memory, which the memory check
 *   measures on the host itself, so that check needs no count of them. When the
 *   owner answers, the run carries on without asking again, so the number
 *   working can pass the cap by the number of answers given at once;
 * - a run quiet for longer than STUCK_RUN_QUIET_MS.
 */
export function runHoldsSlot(run: ActiveRunFacts, now: number): boolean {
  if (run.status === "starting" && run.held) return false;
  if (run.awaitingUser) return false;
  if (run.lastActivityAt !== null && now - run.lastActivityAt > STUCK_RUN_QUIET_MS) return false;
  return true;
}

/**
 * Whether the reason shown on a held run should be written again. A new kind
 * of reason is written at once; a change of numbers only, at most once per
 * HOLD_REASON_REFRESH_MS, so a held run does not add an event every 15 seconds.
 */
export function shouldWriteHoldReason(input: {
  readonly shown: {
    readonly kind: RunAdmissionHoldKind;
    readonly reason: string;
    readonly at: number;
  } | null;
  readonly next: { readonly kind: RunAdmissionHoldKind; readonly reason: string };
  readonly now: number;
}): boolean {
  if (input.shown === null) return true;
  if (input.shown.kind !== input.next.kind) return true;
  if (input.shown.reason === input.next.reason) return false;
  return input.now - input.shown.at >= HOLD_REASON_REFRESH_MS;
}

/** Whether a run may start now. Pure, so the rule can be read and tested by itself. */
export function decideRunAdmission(input: RunAdmissionInput): RunAdmissionDecision {
  const cap = input.maxConcurrentRuns;
  if (cap === null) return { admit: true };
  if (input.runningRuns >= cap)
    return {
      admit: false,
      kind: "slots",
      reason: `Waiting for a free slot (${input.runningRuns} running)`,
    };
  // With nothing running, waiting frees no memory, so one run always goes ahead.
  if (
    input.runningRuns > 0 &&
    input.hostMemoryUsedPercent !== null &&
    input.hostMemoryUsedPercent > HOST_MEMORY_ADMISSION_PERCENT
  )
    return {
      admit: false,
      kind: "memory",
      reason: `Waiting for memory to free up (${input.hostMemoryUsedPercent}% in use)`,
    };
  // Free slots go to the owner's waiting runs before agent, schedule and Director runs.
  if (!input.userCreated && input.runningRuns + input.waitingUserRuns >= cap)
    return {
      admit: false,
      kind: "owner-first",
      reason: `Waiting for a free slot (${input.runningRuns} running, your own runs go first)`,
    };
  return { admit: true };
}

export const hostMemoryUsedPercent = (snapshot: {
  readonly availableMemoryBytes: number;
  readonly totalMemoryBytes: number;
}) =>
  snapshot.totalMemoryBytes > 0
    ? Math.round((1 - snapshot.availableMemoryBytes / snapshot.totalMemoryBytes) * 100)
    : null;

export class RunAdmission extends Context.Service<
  RunAdmission,
  {
    /** Asked each time a run is about to start its provider turn. */
    readonly check: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
    }) => Effect.Effect<RunAdmissionDecision>;
  }
>()("t3/orchestration-v2/RunAdmission") {}

export const layer = Layer.effect(
  RunAdmission,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const host = yield* HostResources.HostResources;
    const sql = yield* SqlClient.SqlClient;
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    // One decision at a time, so two runs cannot both take the last slot.
    const lock = yield* Semaphore.make(1);
    // Runs told to wait. They are already marked as starting, so they must not count as running.
    const waiting = new Map<
      string,
      {
        readonly userCreated: boolean;
        readonly seenAt: number;
        readonly shown: {
          readonly kind: RunAdmissionHoldKind;
          readonly reason: string;
          readonly at: number;
        } | null;
      }
    >();
    // When each run was let through, so one held for hours does not look stuck the moment it starts.
    const admittedAt = new Map<string, number>();

    /**
     * Writes or clears the reason the thread shows for a held run. Only a run
     * still marked starting is touched, inside the store's own guard, so this
     * can never undo a cancel, a start or a finish. It reports no failure: the
     * reason is a courtesy and must not decide whether work starts.
     */
    const writeHoldReason = Effect.fn("RunAdmission.writeHoldReason")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly reason: string | null;
      }) {
        const records = yield* projections.getThreadRecords(input.threadId, ["runs"], {
          runIds: [input.runId],
        });
        const run = records.runs.find((candidate) => candidate.id === input.runId);
        if (run === undefined || run.status !== "starting" || run.activeAttemptId === null)
          return false;
        if ((run.admissionHoldReason ?? null) === input.reason) return true;
        const { admissionHoldReason: _previous, ...rest } = run;
        const result = yield* eventSink.writeIfRunCurrent({
          threadId: input.threadId,
          runId: input.runId,
          activeAttemptId: run.activeAttemptId,
          expectedStatus: "starting",
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
              type: "run.updated",
              threadId: input.threadId,
              runId: input.runId,
              providerInstanceId: run.providerInstanceId,
              occurredAt: yield* DateTime.now,
              payload:
                input.reason === null ? rest : { ...rest, admissionHoldReason: input.reason },
            },
          ],
        });
        return result.committed;
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.run-admission.hold-reason-failed", { cause }).pipe(
          Effect.as(false),
        ),
      ),
    );

    const check = Effect.fn("RunAdmission.check")(function* (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
    }) {
      const { maxConcurrentRuns } = yield* settings.getSettings;
      if (maxConcurrentRuns === null) {
        // The cap was switched off: nothing waits, and a reason already shown is taken down.
        waiting.clear();
        admittedAt.clear();
        const held = yield* sql<{ readonly run_id: string }>`
          SELECT run_id FROM orchestration_v2_projection_runs
          WHERE run_id = ${input.runId}
            AND status = 'starting'
            AND json_extract(payload_json, '$.admissionHoldReason') IS NOT NULL
        `;
        if (held.length > 0) yield* writeHoldReason({ ...input, reason: null });
        return { admit: true } as const;
      }
      const now = yield* Clock.currentTimeMillis;
      const active = yield* sql<{
        readonly run_id: string;
        readonly status: "starting" | "running";
        readonly requested_at: string;
        readonly started_at: string | null;
        readonly hold_reason: string | null;
        readonly awaiting_user: number;
      }>`
        SELECT
          r.run_id,
          r.status,
          r.requested_at,
          json_extract(r.payload_json, '$.startedAt') AS started_at,
          json_extract(r.payload_json, '$.admissionHoldReason') AS hold_reason,
          EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runtime_requests q
            WHERE q.thread_id = r.thread_id AND q.status = 'pending'
              AND q.kind NOT IN ('dynamic_tool_call', 'auth_refresh')
          ) AS awaiting_user
        FROM orchestration_v2_projection_runs r
        WHERE r.status IN ('starting', 'running')
      `;
      const own = active.find((row) => row.run_id === input.runId);
      const activeIds = new Set(active.map((row) => row.run_id));
      // A run that stopped asking was cancelled or started some other way.
      for (const [runId, entry] of waiting)
        if (!activeIds.has(runId) || now - entry.seenAt > 3 * RUN_ADMISSION_RETRY_MS)
          waiting.delete(runId);
      for (const runId of admittedAt.keys()) if (!activeIds.has(runId)) admittedAt.delete(runId);
      const owner = yield* sql<{ readonly created_by: string | null }>`
        SELECT json_extract(payload_json, '$.createdBy') AS created_by
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${input.threadId}
      `;
      const userCreated = owner[0]?.created_by === "user";
      let runningRuns = 0;
      for (const row of active) {
        if (row.run_id === input.runId) continue;
        const held = waiting.has(row.run_id) || row.hold_reason !== null;
        const base = Math.max(
          Date.parse(row.started_at ?? row.requested_at) || 0,
          admittedAt.get(row.run_id) ?? 0,
        );
        // Only a run that already looks old is worth the extra read of its conversation items.
        let lastActivityAt: number | null = base === 0 ? null : base;
        if (
          !(row.status === "starting" && held) &&
          row.awaiting_user === 0 &&
          lastActivityAt !== null &&
          now - lastActivityAt > STUCK_RUN_QUIET_MS
        ) {
          const latest = yield* sql<{ readonly updated_at: string | null }>`
            SELECT MAX(updated_at) AS updated_at
            FROM orchestration_v2_projection_turn_items
            WHERE run_id = ${row.run_id}
          `;
          const itemAt = Date.parse(latest[0]?.updated_at ?? "") || 0;
          lastActivityAt = Math.max(lastActivityAt, itemAt);
        }
        if (
          runHoldsSlot(
            { status: row.status, held, awaitingUser: row.awaiting_user !== 0, lastActivityAt },
            now,
          )
        )
          runningRuns++;
      }
      let waitingUserRuns = 0;
      for (const [runId, entry] of waiting)
        if (runId !== input.runId && entry.userCreated) waitingUserRuns++;
      const decision = decideRunAdmission({
        maxConcurrentRuns,
        runningRuns,
        waitingUserRuns,
        userCreated,
        hostMemoryUsedPercent: hostMemoryUsedPercent(yield* host.read),
      });
      if (decision.admit) {
        const wasHeld = waiting.delete(input.runId) || (own?.hold_reason ?? null) !== null;
        admittedAt.set(input.runId, now);
        if (wasHeld) yield* writeHoldReason({ ...input, reason: null });
        return decision;
      }
      let shown = waiting.get(input.runId)?.shown ?? null;
      if (shouldWriteHoldReason({ shown, next: decision, now })) {
        const written = yield* writeHoldReason({ ...input, reason: decision.reason });
        if (written) shown = { kind: decision.kind, reason: decision.reason, at: now };
      }
      waiting.set(input.runId, { userCreated, seenAt: now, shown });
      return decision;
    });

    return RunAdmission.of({
      check: (input) =>
        check(input).pipe(
          lock.withPermits(1),
          // The cap protects the host; a failed read must never stop work from starting.
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.run-admission.check-failed", {
              runId: input.runId,
              cause,
            }).pipe(Effect.as({ admit: true } as const)),
          ),
        ),
    });
  }),
);
