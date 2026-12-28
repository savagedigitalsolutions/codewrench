import type { ProviderInstanceConfig, RunId, ThreadId } from "@t3tools/contracts";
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
/** Minimum available host memory (12 GiB) that still admits runs below the 95% hard ceiling. */
const HOST_MEMORY_HEADROOM_BYTES = 12 * 1024 * 1024 * 1024;
/** Hard host memory percentage ceiling above which runs are always held regardless of free bytes. */
const HOST_MEMORY_HARD_CAP_PERCENT = 95;
/** Host swap usage percentage above which new runs are held when RAM headroom is tight. */
export const HOST_SWAP_ADMISSION_PERCENT = 80;
/** Hard host swap percentage ceiling above which runs are held unless low memory pressure is confirmed. */
export const HOST_SWAP_HARD_CAP_PERCENT = 95;
/** Linux PSI `some avg60` memory stall percentage at or above which high swap holds new runs. */
export const HOST_MEMORY_PRESSURE_HOLD_PERCENT = 10;
/** How long a run that was told to wait stays out of the queue before it asks again. */
export const RUN_ADMISSION_RETRY_MS = 15_000;
const INTERACTIVE_SLOT_RETRY_MS = 2_000;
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
/**
 * Default concurrency cap for provider instances pointing at a local/LAN endpoint
 * (such as a self-hosted llama.cpp / LiteLLM gateway). Keeps concurrent local agent
 * turns bounded to 4 by default while still allowing explicit per-instance overrides
 * (`maxConcurrentRuns: number | null`).
 */
export const DEFAULT_LOCAL_PROVIDER_MAX_CONCURRENT_RUNS = 4;

const FINANCE_ADMIN_AGENT_ID = "org:finance-admin";

const LOCAL_PROVIDER_BASE_URL_ENV_NAMES = new Set([
  "ANTHROPIC_BASE_URL",
  "OPENAI_BASE_URL",
  "OLLAMA_HOST",
  "BASE_URL",
]);

function isLocalHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "0.0.0.0" ||
    normalized === "host.docker.internal" ||
    normalized.endsWith(".local") ||
    normalized.startsWith("127.") ||
    normalized.startsWith("10.") ||
    normalized.startsWith("192.168.")
  ) {
    return true;
  }
  const match = /^172\.(\d{1,3})\./.exec(normalized);
  if (match !== null) {
    const secondOctet = Number(match[1]);
    if (secondOctet >= 16 && secondOctet <= 31) return true;
  }
  return false;
}

function isLocalEndpointUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return false;
  try {
    const parsed = new URL(trimmed.includes("://") ? trimmed : `http://${trimmed}`);
    return isLocalHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export function isLocalProviderInstanceConfig(config: ProviderInstanceConfig | undefined): boolean {
  if (config === undefined) return false;
  for (const entry of config.environment ?? []) {
    if (
      LOCAL_PROVIDER_BASE_URL_ENV_NAMES.has(entry.name.toUpperCase()) &&
      isLocalEndpointUrl(entry.value)
    ) {
      return true;
    }
  }
  if (
    config.config !== null &&
    typeof config.config === "object" &&
    "baseUrl" in config.config &&
    typeof (config.config as { readonly baseUrl?: unknown }).baseUrl === "string" &&
    isLocalEndpointUrl((config.config as { readonly baseUrl: string }).baseUrl)
  ) {
    return true;
  }
  return false;
}

export function resolveProviderMaxConcurrentRuns(
  providerInstanceId: string | null | undefined,
  providerInstances: Readonly<Record<string, ProviderInstanceConfig>> | undefined,
): number | null {
  if (!providerInstanceId || providerInstances === undefined) return null;
  const config = providerInstances[providerInstanceId];
  if (config === undefined) return null;
  if (config.maxConcurrentRuns !== undefined) return config.maxConcurrentRuns;
  return isLocalProviderInstanceConfig(config) ? DEFAULT_LOCAL_PROVIDER_MAX_CONCURRENT_RUNS : null;
}

type SlotClass = "owner" | "planner" | "review" | "background";

function slotClass(row: {
  readonly thread_id: string;
  readonly message_id: string | null;
  readonly created_by: string | null;
  readonly interactive: number | null;
  readonly review_item: number;
}): SlotClass {
  if (row.thread_id.startsWith("director-planner:")) return "planner";
  if (
    row.review_item ||
    row.message_id?.startsWith("scheduled-task-message:agent-goal:org:system-auditor:")
  )
    return "review";
  // Even an owner-created thread can receive automatic wakes.
  if (
    row.message_id?.startsWith("scheduled-task-message:") ||
    row.thread_id.startsWith("director-worker:")
  )
    return "background";
  // A human can pick up an agent thread, and an agent can wake a human thread.
  // Keep the legacy thread fallback for starts without a projected message.
  if (row.interactive !== null) return row.interactive === 1 ? "owner" : "background";
  return row.created_by === "user" ? "owner" : "background";
}

function isFinanceAdminRun(row: {
  readonly thread_id: string;
  readonly message_id: string | null;
  readonly finance_admin_item: number;
}): boolean {
  if (row.finance_admin_item !== 0) return true;
  if (
    row.thread_id === `agent:${FINANCE_ADMIN_AGENT_ID}` ||
    row.thread_id.startsWith(`agent:${FINANCE_ADMIN_AGENT_ID}:`)
  ) {
    return true;
  }
  if (row.message_id?.startsWith(`scheduled-task-message:agent-goal:${FINANCE_ADMIN_AGENT_ID}:`)) {
    return true;
  }
  return false;
}

interface RunAdmissionInput {
  readonly slotClass?: SlotClass;
  readonly occupied?: Readonly<Record<SlotClass, number>>;
  /** Null means no cap: every run starts at once, as before. */
  readonly maxConcurrentRuns: number | null;
  /** Runs already started, not counting this one or any run still waiting here. */
  readonly runningRuns: number;
  /** A parent lending capacity is still using host resources. */
  readonly borrowingSlot?: boolean;
  /** Other owner requests already waiting for admission. */
  readonly waitingUserRuns: number;
  /** Older direct requests still actively retrying. */
  readonly earlierInteractiveRuns?: number;
  /** Whether this request has owner priority. */
  readonly userCreated: boolean;
  /** Whether this run belongs to the Finance and Admin lane (always first in line on local). */
  readonly financeAdmin?: boolean;
  readonly hostMemoryUsedPercent: number | null;
  readonly hostMemoryAvailableBytes?: number | null;
  readonly hostSwapUsedPercent?: number | null;
  readonly hostMemoryPressureSomeAvg60?: number | null;
  /** Optional per-provider concurrency cap (e.g. local GPU endpoint limit). */
  readonly providerLabel?: string;
  readonly providerMaxConcurrentRuns?: number | null;
  readonly providerRunningRuns?: number;
  readonly providerBorrowingSlot?: boolean;
  readonly providerWaitingFinanceRuns?: number;
  readonly providerEarlierFinanceRuns?: number;
  readonly providerWaitingUserRuns?: number;
  readonly providerEarlierInteractiveRuns?: number;
  readonly providerOccupied?: Readonly<Record<SlotClass, number>>;
}

type RunAdmissionHoldKind = "slots" | "memory" | "owner-first";

type RunAdmissionDecision =
  | { readonly admit: true }
  | {
      readonly admit: false;
      readonly kind: RunAdmissionHoldKind;
      readonly reason: string;
      readonly retryMs?: number;
    };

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
  if (cap !== null && input.runningRuns >= cap)
    return {
      admit: false,
      kind: "slots",
      reason: `Waiting for a free slot (${input.runningRuns} running)`,
    };
  const hasRunningWork = input.runningRuns > 0 || input.borrowingSlot === true;
  // Host RAM and swap backpressure protect the machine even when no concurrency slot cap is set.
  // With nothing running, waiting frees no memory, so one run always goes ahead.
  // Large-RAM hosts with >= 12 GiB genuinely available still admit work up to 95%.
  if (
    hasRunningWork &&
    input.hostMemoryUsedPercent !== null &&
    input.hostMemoryUsedPercent > HOST_MEMORY_ADMISSION_PERCENT &&
    !(
      input.hostMemoryAvailableBytes != null &&
      input.hostMemoryAvailableBytes >= HOST_MEMORY_HEADROOM_BYTES &&
      input.hostMemoryUsedPercent < HOST_MEMORY_HARD_CAP_PERCENT
    )
  )
    return {
      admit: false,
      kind: "memory",
      reason: `Waiting for memory to free up (${input.hostMemoryUsedPercent}% in use)`,
    };
  // Linux keeps cold swapped pages (such as idle tmpfs files in /tmp) on disk
  // even when tens of GiB of RAM are free and memory pressure is low.
  // Hold above HOST_SWAP_ADMISSION_PERCENT when RAM headroom is tight/unknown or
  // Linux PSI reports active memory pressure (>= HOST_MEMORY_PRESSURE_HOLD_PERCENT).
  // Above HOST_SWAP_HARD_CAP_PERCENT, admit only when RAM headroom is healthy AND
  // Linux PSI confirms low memory pressure; hold conservatively when PSI is unavailable.
  const hasHealthyRamHeadroom =
    input.hostMemoryUsedPercent !== null &&
    input.hostMemoryUsedPercent <= HOST_MEMORY_ADMISSION_PERCENT &&
    input.hostMemoryAvailableBytes != null &&
    input.hostMemoryAvailableBytes >= HOST_MEMORY_HEADROOM_BYTES;
  const memoryPressureKnown = input.hostMemoryPressureSomeAvg60 != null;
  const hasLowMemoryPressure =
    memoryPressureKnown && input.hostMemoryPressureSomeAvg60 < HOST_MEMORY_PRESSURE_HOLD_PERCENT;
  const hasHighMemoryPressure = memoryPressureKnown && !hasLowMemoryPressure;
  if (
    hasRunningWork &&
    input.hostSwapUsedPercent != null &&
    input.hostSwapUsedPercent > HOST_SWAP_ADMISSION_PERCENT &&
    !(
      hasHealthyRamHeadroom &&
      !hasHighMemoryPressure &&
      (input.hostSwapUsedPercent < HOST_SWAP_HARD_CAP_PERCENT || hasLowMemoryPressure)
    )
  )
    return {
      admit: false,
      kind: "memory",
      reason: `Waiting for swap to free up (${input.hostSwapUsedPercent}% in use)`,
    };
  // Reserve only the slots needed by older direct requests. A later retry
  // may proceed immediately when all the earlier requests also fit.
  if (
    cap !== null &&
    input.userCreated &&
    input.runningRuns + (input.earlierInteractiveRuns ?? 0) >= cap
  )
    return {
      admit: false,
      kind: "slots",
      reason: "Waiting for an earlier request to start",
    };
  // Free slots go to the owner's waiting runs before agent, schedule and Director runs.
  if (cap !== null && !input.userCreated && input.runningRuns + input.waitingUserRuns >= cap)
    return {
      admit: false,
      kind: "owner-first",
      reason: `Waiting for a free slot (${input.runningRuns} running, your own runs go first)`,
    };
  // Keep at most a quarter of the cap free. A running priority job already
  // occupies its place. The owner may use any vacancy, including these.
  if (cap !== null && !input.userCreated) {
    const reserve = Math.min(4, Math.floor(cap / 4));
    const used = input.occupied;
    const owner = Math.max(input.waitingUserRuns, Math.min(2, reserve) - (used?.owner ?? 0));
    const planner = reserve >= 3 && !used?.planner && input.slotClass !== "planner";
    const review = reserve >= 4 && !used?.review && input.slotClass !== "review";
    const needed = owner + Number(planner) + Number(review);
    if (input.runningRuns + needed >= cap)
      return {
        admit: false,
        kind: "slots",
        reason: `Waiting for a free slot (${input.runningRuns} running, ${needed} reserved for priority work)`,
      };
  }
  const providerCap = input.providerMaxConcurrentRuns ?? null;
  if (providerCap !== null) {
    const providerRunning = input.providerRunningRuns ?? 0;
    const providerWaitingFinance = input.providerWaitingFinanceRuns ?? 0;
    const providerWaitingUsers = input.providerWaitingUserRuns ?? 0;
    const providerLabel = input.providerLabel ?? "provider";
    const providerBorrowingSlot = input.providerBorrowingSlot === true;
    const financeAdmin = input.financeAdmin === true;
    if (providerBorrowingSlot) {
      // The last borrower admitted had at most providerCap runs outside its chain, so its chain can normally continue.
      // A run resumed by the owner's answer can raise that number; the borrower then waits, and the two-hour stuck-run rule clears it.
      // A borrowed child skipping the owner reserve is accepted.
      if (providerRunning >= providerCap + 1) {
        return {
          admit: false,
          kind: "slots",
          reason: `Waiting for a free ${providerLabel} slot (${providerRunning}/${providerCap} running)`,
        };
      }
    } else {
      if (providerRunning >= providerCap) {
        return {
          admit: false,
          kind: "slots",
          reason: `Waiting for a free ${providerLabel} slot (${providerRunning}/${providerCap} running)`,
        };
      }
      if (input.userCreated) {
        if (providerRunning + (input.providerEarlierInteractiveRuns ?? 0) >= providerCap) {
          return {
            admit: false,
            kind: "slots",
            reason: "Waiting for an earlier request to start",
          };
        }
      } else {
        if (providerRunning + providerWaitingUsers >= providerCap) {
          return {
            admit: false,
            kind: "owner-first",
            reason: `Waiting for a free ${providerLabel} slot (${providerRunning}/${providerCap} running, your own runs go first)`,
          };
        }
        const ownerReserve = providerCap >= 3 ? Math.min(2, Math.floor(providerCap / 3)) : 0;
        const ownerUsed = input.providerOccupied?.owner ?? 0;
        const reservedForOwner = Math.max(providerWaitingUsers, ownerReserve - ownerUsed);
        if (
          providerCap >= 3 &&
          reservedForOwner > 0 &&
          providerRunning + reservedForOwner >= providerCap
        ) {
          return {
            admit: false,
            kind: "slots",
            reason: `Waiting for a free ${providerLabel} slot (${providerRunning}/${providerCap} running, ${reservedForOwner} reserved for interactive work)`,
          };
        }
        if (financeAdmin) {
          if (
            providerRunning + reservedForOwner + (input.providerEarlierFinanceRuns ?? 0) >=
            providerCap
          ) {
            return {
              admit: false,
              kind: "slots",
              reason: `Waiting for an earlier Finance and Admin run to start on ${providerLabel}`,
            };
          }
        } else if (providerRunning + reservedForOwner + providerWaitingFinance >= providerCap) {
          // Finance and Admin stays local-only and goes ahead of other background runs.
          return {
            admit: false,
            kind: "slots",
            reason: `Waiting for a free ${providerLabel} slot (${providerRunning}/${providerCap} running, Finance and Admin runs go first)`,
          };
        }
      }
    }
  }
  return { admit: true };
}

export const hostMemoryUsedPercent = (snapshot: {
  readonly availableMemoryBytes: number;
  readonly totalMemoryBytes: number;
}) =>
  snapshot.totalMemoryBytes > 0
    ? Math.round((1 - snapshot.availableMemoryBytes / snapshot.totalMemoryBytes) * 100)
    : null;

export const hostSwapUsedPercent = (snapshot: {
  readonly availableSwapBytes?: number;
  readonly totalSwapBytes?: number;
}) =>
  snapshot.totalSwapBytes !== undefined &&
  snapshot.totalSwapBytes > 0 &&
  snapshot.availableSwapBytes !== undefined
    ? Math.round((1 - snapshot.availableSwapBytes / snapshot.totalSwapBytes) * 100)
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
        readonly financeAdmin: boolean;
        readonly providerInstanceId: string | null;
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
      const { maxConcurrentRuns, providerInstances } = yield* settings.getSettings;
      const now = yield* Clock.currentTimeMillis;
      // Repeat the partial-index predicate of orchestration_v2_projection_runs_recovery_idx
      // so SQLite seeks active runs through that index instead of scanning all historical runs.
      const active = yield* sql<{
        readonly thread_id: string;
        readonly message_id: string | null;
        readonly created_by: string | null;
        readonly interactive: number | null;
        readonly review_item: number;
        readonly finance_admin_item: number;
        readonly run_id: string;
        readonly provider_instance_id: string | null;
        readonly status: "starting" | "running";
        readonly requested_at: string;
        readonly started_at: string | null;
        readonly hold_reason: string | null;
        readonly awaiting_user: number;
        readonly parent_run_id: string | null;
      }>`
        SELECT
          r.thread_id,
          json_extract(r.payload_json, '$.userMessageId') AS message_id,
          json_extract(t.payload_json, '$.createdBy') AS created_by,
          CASE
            WHEN m.message_id IS NULL THEN NULL
            WHEN m.role = 'user'
              AND json_extract(m.payload_json, '$.createdBy') = 'user'
              AND (
                json_extract(m.payload_json, '$.creationSource') IN ('web', 'mobile')
                OR (json_extract(m.payload_json, '$.creationSource') = 'server'
                    AND m.message_id GLOB 'async-answer:*')
              )
              AND json_extract(m.payload_json, '$.scheduledTaskId') IS NULL
              AND json_extract(m.payload_json, '$.senderThreadId') IS NULL
              THEN 1
            ELSE 0
          END AS interactive,
          EXISTS (SELECT 1 FROM director_items i WHERE i.run_id = r.run_id AND i.job_kind = 'review') AS review_item,
          CASE
            WHEN EXISTS (
              SELECT 1 FROM director_items i
              WHERE (i.run_id = r.run_id OR i.thread_id = r.thread_id)
                AND i.lane_agent_id = 'org:finance-admin'
            ) OR EXISTS (
              SELECT 1 FROM scheduled_tasks st
              WHERE (st.thread_id = r.thread_id OR st.run_thread_id = r.thread_id)
                AND (
                  st.task_id LIKE 'agent-goal:org:finance-admin:%'
                  OR st.thread_id = 'agent:org:finance-admin'
                  OR st.thread_id LIKE 'agent:org:finance-admin:%'
                )
            ) THEN 1
            ELSE 0
          END AS finance_admin_item,
          r.run_id,
          json_extract(r.payload_json, '$.providerInstanceId') AS provider_instance_id,
          r.status,
          r.requested_at,
          json_extract(r.payload_json, '$.startedAt') AS started_at,
          json_extract(r.payload_json, '$.admissionHoldReason') AS hold_reason,
          EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runtime_requests q
            WHERE q.thread_id = r.thread_id AND q.status = 'pending'
              AND q.kind NOT IN ('dynamic_tool_call', 'auth_refresh')
          ) AS awaiting_user,
          (
            SELECT p.run_id FROM orchestration_v2_projection_subagents s
            JOIN orchestration_v2_projection_runs p ON p.run_id = s.run_id AND p.thread_id = s.thread_id
            WHERE s.child_thread_id = r.thread_id AND s.thread_id <> r.thread_id
              AND s.origin = 'app_owned' AND s.status IN ('pending', 'starting', 'running', 'waiting')
              AND p.status = 'running'
            ORDER BY s.rowid DESC LIMIT 1
          ) AS parent_run_id
        FROM orchestration_v2_projection_runs r
        LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
        LEFT JOIN orchestration_v2_projection_messages m
          ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
          AND m.thread_id = r.thread_id
        WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          AND r.status IN ('starting', 'running')
      `;
      const byId = new Map(active.map((row) => [row.run_id, row]));
      const own = byId.get(input.runId);
      // A run that stopped asking was cancelled or started some other way.
      for (const [runId, entry] of waiting)
        if (!byId.has(runId) || now - entry.seenAt > 3 * RUN_ADMISSION_RETRY_MS)
          waiting.delete(runId);
      for (const runId of admittedAt.keys()) if (!byId.has(runId)) admittedAt.delete(runId);
      // Only the candidate can borrow its own ancestors' slots. A parent may
      // continue working asynchronously, so still count it for unrelated work.
      // Inherit the originating run's reservation, including scheduled wakes
      // in user-created threads. Reject cycles and overly deep chains.
      const ancestors = new Set<string>();
      let root = own;
      let borrowedProviderAncestorId: string | null = null;
      const ownProviderInstanceId = own?.provider_instance_id ?? null;
      while (root?.parent_run_id) {
        const parent = byId.get(root.parent_run_id);
        if (!parent) break;
        if (parent === own || ancestors.has(parent.run_id) || ancestors.size >= 16) {
          ancestors.clear();
          borrowedProviderAncestorId = null;
          root = own;
          break;
        }
        ancestors.add(parent.run_id);
        if (
          borrowedProviderAncestorId === null &&
          ownProviderInstanceId !== null &&
          parent.provider_instance_id === ownProviderInstanceId
        ) {
          borrowedProviderAncestorId = parent.run_id;
        }
        root = parent;
      }
      const hasAncestor = (startParentId: string | null, targetRunId: string): boolean => {
        let cursorId = startParentId;
        const visited = new Set<string>();
        while (cursorId !== null && visited.size < 16) {
          if (cursorId === targetRunId) return true;
          if (visited.has(cursorId)) return false;
          visited.add(cursorId);
          cursorId = byId.get(cursorId)?.parent_run_id ?? null;
        }
        return false;
      };
      const kind = root ? slotClass(root) : "background";
      const userCreated = kind === "owner";
      const financeAdmin =
        (root !== undefined && isFinanceAdminRun(root)) ||
        (own !== undefined && isFinanceAdminRun(own));
      const providerMaxConcurrentRuns = resolveProviderMaxConcurrentRuns(
        ownProviderInstanceId,
        providerInstances,
      );
      const providerLabel =
        ownProviderInstanceId !== null
          ? ((providerInstances as Readonly<Record<string, ProviderInstanceConfig | undefined>>)[
              ownProviderInstanceId
            ]?.displayName ?? ownProviderInstanceId)
          : undefined;
      const occupied = { owner: 0, planner: 0, review: 0, background: 0 };
      const providerOccupied = { owner: 0, planner: 0, review: 0, background: 0 };
      let runningRuns = 0;
      let providerRunningRuns = 0;
      let providerRunningNonAncestorRuns = 0;
      let borrowedProviderAncestorActiveChildren = 0;
      let earlierInteractiveRuns = 0;
      let providerEarlierInteractiveRuns = 0;
      let providerEarlierFinanceRuns = 0;
      for (const row of active) {
        if (row.run_id === input.runId) continue;
        const isAncestor = ancestors.has(row.run_id);
        const sameProvider =
          ownProviderInstanceId !== null && row.provider_instance_id === ownProviderInstanceId;
        const queued = waiting.get(row.run_id);
        // A stale persisted reason alone must never reserve capacity. Only
        // count live waiters, using a stable tie break for simultaneous taps.
        if (
          userCreated &&
          own?.interactive === 1 &&
          queued?.userCreated &&
          row.status === "starting" &&
          row.interactive === 1 &&
          (row.requested_at < own.requested_at ||
            (row.requested_at === own.requested_at && row.run_id < own.run_id))
        ) {
          earlierInteractiveRuns++;
          if (sameProvider) providerEarlierInteractiveRuns++;
        }
        if (
          financeAdmin &&
          own !== undefined &&
          queued?.financeAdmin &&
          row.status === "starting" &&
          sameProvider &&
          (row.requested_at < own.requested_at ||
            (row.requested_at === own.requested_at && row.run_id < own.run_id))
        ) {
          providerEarlierFinanceRuns++;
        }
        const held = queued !== undefined || row.hold_reason !== null;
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
        ) {
          const rowClass = slotClass(row);
          if (!isAncestor) {
            runningRuns++;
            occupied[rowClass]++;
          }
          if (sameProvider) {
            providerRunningRuns++;
            if (!isAncestor) providerRunningNonAncestorRuns++;
            providerOccupied[rowClass]++;
            if (
              !isAncestor &&
              borrowedProviderAncestorId !== null &&
              hasAncestor(row.parent_run_id, borrowedProviderAncestorId)
            ) {
              borrowedProviderAncestorActiveChildren++;
            }
          }
        }
      }
      let waitingUserRuns = 0;
      let providerWaitingUserRuns = 0;
      let providerWaitingFinanceRuns = 0;
      for (const [runId, entry] of waiting) {
        if (runId === input.runId) continue;
        const sameProvider =
          ownProviderInstanceId !== null && entry.providerInstanceId === ownProviderInstanceId;
        if (entry.userCreated) {
          waitingUserRuns++;
          if (sameProvider) providerWaitingUserRuns++;
        }
        if (entry.financeAdmin && sameProvider) {
          providerWaitingFinanceRuns++;
        }
      }
      const resources = yield* host.read;
      const providerBorrowingSlot =
        borrowedProviderAncestorId !== null && borrowedProviderAncestorActiveChildren === 0;
      const decision = decideRunAdmission({
        maxConcurrentRuns,
        runningRuns,
        borrowingSlot: ancestors.size > 0,
        waitingUserRuns,
        earlierInteractiveRuns,
        slotClass: kind,
        occupied,
        userCreated,
        financeAdmin,
        hostMemoryUsedPercent: hostMemoryUsedPercent(resources),
        hostMemoryAvailableBytes: resources.availableMemoryBytes,
        hostSwapUsedPercent: hostSwapUsedPercent(resources),
        hostMemoryPressureSomeAvg60: resources.memoryPressureSomeAvg60 ?? null,
        ...(providerLabel === undefined ? {} : { providerLabel }),
        providerMaxConcurrentRuns,
        providerRunningRuns: providerBorrowingSlot
          ? providerRunningNonAncestorRuns
          : providerRunningRuns,
        providerBorrowingSlot,
        providerWaitingFinanceRuns,
        providerEarlierFinanceRuns,
        providerWaitingUserRuns,
        providerEarlierInteractiveRuns,
        providerOccupied,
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
      waiting.set(input.runId, {
        userCreated,
        financeAdmin,
        providerInstanceId: ownProviderInstanceId,
        seenAt: now,
        shown,
      });
      // Shorten only the wait for an occupied slot. Memory pressure and automatic
      // retries keep their backoff, and every attempt rechecks all limits.
      return userCreated && own?.interactive === 1 && decision.kind === "slots"
        ? { ...decision, retryMs: INTERACTIVE_SLOT_RETRY_MS }
        : decision;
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
