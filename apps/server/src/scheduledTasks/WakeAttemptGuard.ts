import {
  agentGoalTaskId,
  goalIdFromTaskId,
  type ModelSelection,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ThreadProjection,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";
import type { ProjectionStoreV2Shape } from "../orchestration-v2/ProjectionStore.ts";
import {
  ProviderAdapterTurnStartError,
  type ProviderAdapterV2SessionRuntime,
  type ProviderAdapterV2TurnInput,
} from "../orchestration-v2/ProviderAdapter.ts";

const owner = "org:system-auditor";
const auditorTask = agentGoalTaskId(owner);
const provider = "codex";
const model = "gpt-6.3-astra";

/** The agent whose scheduled wakes must run as the proven current fire. */
export const auditorAgentId = owner;
/** The auditor's own scheduled wake threads (manual or scheduled). */
export const isAuditorWakeThread = (threadId: string) =>
  threadId.startsWith(`director-worker:wake:${auditorTask}:`);

export const wakeRefusal =
  "Scheduled wake stopped because its current task, attempt and required model could not be verified.";

// A continuation can lose its task metadata. Preserve the canonical markers and
// look up additional goals by both the scheduled binding and the auditor's own
// record. Ordinary chat and non-goal schedules never query the registry here.
export function requiresWakeProof(
  sql: SqlClient.SqlClient | undefined,
  threadId: string,
  messageId: string,
  taskId?: string,
) {
  if (
    taskId === auditorTask ||
    isAuditorWakeThread(threadId) ||
    messageId.startsWith(`scheduled-task-message:${auditorTask}:`)
  )
    return Effect.succeed(true);

  const worker = "director-worker:wake:";
  const scheduled = "scheduled-task-message:";
  if (
    (!taskId || goalIdFromTaskId(taskId) === null) &&
    !threadId.startsWith(`${worker}agent-goal:`) &&
    !messageId.startsWith(`${scheduled}agent-goal:`)
  )
    return Effect.succeed(false);

  const marker = (id: string, prefix: string) =>
    id.startsWith(`${prefix}agent-goal:`)
      ? id.slice(prefix.length).replace(/:[0-9]+:(manual|scheduled)$/, "")
      : undefined;
  const fromWorker = marker(threadId, worker);
  const fromMessage = marker(messageId, scheduled);
  const task = taskId ?? fromWorker ?? fromMessage;
  if (!sql || !task || (fromWorker && fromWorker !== task) || (fromMessage && fromMessage !== task))
    return Effect.succeed(true);
  const goal = goalIdFromTaskId(task);
  if (!goal) return Effect.succeed(true);

  return sql`
    SELECT 1 FROM scheduled_tasks WHERE task_id = ${task} AND thread_id = ${`agent:${owner}`}
    UNION ALL
    SELECT 1 FROM workbench_agents a WHERE a.id = ${owner} AND (
      json_extract(a.document, '$.primaryThreadId') = ${threadId}
      OR EXISTS (SELECT 1 FROM json_each(a.document, '$.threadIds') w WHERE w.value = ${threadId})
      OR EXISTS (SELECT 1 FROM json_each(a.document, '$.goals') g
        WHERE json_extract(g.value, '$.id') = ${goal}
           OR json_extract(g.value, '$.scheduledTaskId') = ${task})
    ) LIMIT 1
  `.pipe(
    Effect.map((rows) => rows.length > 0),
    Effect.catch(() =>
      Effect.logWarning("Could not check scheduled goal ownership. Requiring wake proof.").pipe(
        Effect.as(true),
      ),
    ),
  );
}

type Projection = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "messages" | "runs" | "attempts" | "providerThreads" | "providerSessions"
>;

/**
 * The single declared stand-in target for a fresh `org:system-auditor` scheduled wake when its
 * primary `codex` / `gpt-6.3-astra` route is unavailable.
 */
export interface AuditorStandInTarget {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly driver?: ProviderDriverKind;
}

interface ResolvedWakeTarget {
  readonly kind: "primary" | "standIn";
  readonly instanceId: string;
  readonly model: string;
  readonly driver: string;
}

function resolveWakeTarget(
  instanceId: string,
  targetModel: string | null,
  standIn?: AuditorStandInTarget | null,
): ResolvedWakeTarget | null {
  if (targetModel === null) return null;
  if (instanceId === provider && targetModel === model) {
    return { kind: "primary", instanceId: provider, model, driver: "codex" };
  }
  if (
    standIn &&
    standIn.instanceId !== "local" &&
    typeof standIn.driver === "string" &&
    standIn.driver.length > 0 &&
    standIn.driver !== "local" &&
    instanceId === standIn.instanceId &&
    targetModel === standIn.model
  ) {
    return {
      kind: "standIn",
      instanceId: standIn.instanceId,
      model: standIn.model,
      driver: standIn.driver,
    };
  }
  return null;
}

function matchesDriver(driver: string, target: ResolvedWakeTarget): boolean {
  if (target.kind === "primary") return driver === provider;
  if (driver === "local") return false;
  return driver === target.driver;
}

const matches = (selection: ModelSelection, target: ResolvedWakeTarget) =>
  selection.instanceId === target.instanceId && selection.model === target.model;

function matchesSession(
  session: OrchestrationV2ProviderSession,
  id: string,
  target: ResolvedWakeTarget,
) {
  return (
    session.id === id &&
    matchesDriver(session.driver, target) &&
    session.providerInstanceId === target.instanceId &&
    session.model === target.model &&
    (session.status === "ready" || session.status === "running")
  );
}

export function matchesWakeRuntime(
  runtime: ProviderAdapterV2SessionRuntime,
  id: string,
  standIn?: AuditorStandInTarget | null,
) {
  const target = resolveWakeTarget(runtime.instanceId, runtime.providerSession.model, standIn);
  if (target === null) return false;
  return (
    runtime.instanceId === target.instanceId &&
    matchesDriver(runtime.driver, target) &&
    runtime.providerSessionId === id &&
    matchesSession(runtime.providerSession, id, target)
  );
}

// The charter includes shell operations that cannot be gated individually. Check
// the whole wake before opening a session and again at the adapter boundary.
export function verifyWakeAttempt(
  sql: SqlClient.SqlClient | undefined,
  projection: Projection,
  threadId: ThreadId,
  runId: RunId,
  turn?: ProviderAdapterV2TurnInput,
  standIn?: AuditorStandInTarget | null,
) {
  const { thread } = projection;
  const wakeTarget = resolveWakeTarget(
    thread.modelSelection.instanceId,
    thread.modelSelection.model,
    standIn,
  );
  if (wakeTarget === null) return Effect.succeed(false);
  const active = projection.runs.filter((r) =>
    ["preparing", "starting", "running", "waiting"].includes(r.status),
  );
  const run = active[0];
  // Recovery replaces the root node and active attempt, but the original
  // user message remains attached to the first root of this same run.
  const attempts = projection.attempts.filter((a) => a.runId === runId);
  const live = attempts.filter((a) => a.status === "pending" || a.status === "running");
  const attempt = live[0];
  const message = projection.messages.find((m) => m.id === run?.userMessageId);
  const task = message?.scheduledTaskId;
  const goal = task && goalIdFromTaskId(task);
  const target = projection.providerThreads.find((p) => p.id === run?.providerThreadId);
  // The single declared stand-in applies ONLY to a fresh scheduled wake of `org:system-auditor` —
  // never to another task, a follow-up turn, resumed conversation, or mid-flight switch.
  const standInFreshOk =
    wakeTarget.kind === "primary" ||
    (task === auditorTask &&
      projection.runs.length === 1 &&
      run?.ordinal === 1 &&
      projection.attempts.every((a) => a.providerInstanceId === wakeTarget.instanceId) &&
      projection.providerThreads.every(
        (p) =>
          p.providerInstanceId === wakeTarget.instanceId && matchesDriver(p.driver, wakeTarget),
      ) &&
      projection.providerSessions.every(
        (s) =>
          s.providerInstanceId === wakeTarget.instanceId && matchesDriver(s.driver, wakeTarget),
      ));
  if (
    !sql ||
    !standInFreshOk ||
    active.length !== 1 ||
    !run ||
    run.id !== runId ||
    run.threadId !== threadId ||
    run.status !== (turn ? "running" : "starting") ||
    run.completedAt !== null ||
    thread.id !== threadId ||
    thread.origin !== "scheduled" ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.providerInstanceId !== wakeTarget.instanceId ||
    !matches(thread.modelSelection, wakeTarget) ||
    run.providerInstanceId !== wakeTarget.instanceId ||
    !matches(run.modelSelection, wakeTarget) ||
    live.length !== 1 ||
    !attempt ||
    attempt.id !== run.activeAttemptId ||
    attempt.status !== (turn ? "running" : "pending") ||
    attempt.completedAt !== null ||
    attempt.providerInstanceId !== wakeTarget.instanceId ||
    attempt.rootNodeId !== run.rootNodeId ||
    !message ||
    message.role !== "user" ||
    !task ||
    !goal ||
    message.runId !== runId ||
    message.nodeId !== attempts.find((a) => a.attemptOrdinal === 1)?.rootNodeId ||
    attempts.some((a) => a.attemptOrdinal > attempt.attemptOrdinal) ||
    message.threadId !== threadId ||
    message.text.trimStart().startsWith("/") ||
    !target ||
    target.providerSessionId === null ||
    target.appThreadId !== threadId ||
    target.id !== thread.activeProviderThreadId ||
    target.id !== attempt.providerThreadId ||
    target.providerInstanceId !== wakeTarget.instanceId ||
    !matchesDriver(target.driver, wakeTarget)
  )
    return Effect.succeed(false);

  if (turn) {
    const session = projection.providerSessions.find((s) => s.id === target.providerSessionId);
    if (
      !session ||
      !matchesSession(session, target.providerSessionId, wakeTarget) ||
      !matches(turn.modelSelection, wakeTarget) ||
      turn.attemptId !== attempt.id ||
      turn.rootNodeId !== attempt.rootNodeId ||
      turn.runOrdinal !== run.ordinal ||
      turn.appThread.id !== threadId ||
      // A newly assigned auditor goal did not pass the earlier session check.
      !turn.message.requiresWakeProof ||
      turn.message.messageId !== message.id ||
      turn.message.scheduledTaskId !== task ||
      turn.providerThread.id !== target.id ||
      turn.providerThread.providerInstanceId !== wakeTarget.instanceId ||
      turn.providerThread.driver !== target.driver ||
      !matchesDriver(turn.providerThread.driver, wakeTarget) ||
      turn.providerThread.providerSessionId !== session.id ||
      turn.providerThread.appThreadId !== threadId ||
      target.status !== "active" ||
      target.lastRunOrdinal !== run.ordinal ||
      !attempt.nativeThreadId ||
      target.nativeThreadRef?.driver !== target.driver ||
      target.nativeThreadRef.strength !== "strong" ||
      turn.providerThread.nativeThreadRef?.driver !== target.driver ||
      turn.providerThread.nativeThreadRef.strength !== "strong" ||
      target.nativeThreadRef?.nativeId !== attempt.nativeThreadId ||
      turn.providerThread.nativeThreadRef?.nativeId !== attempt.nativeThreadId
    )
      return Effect.succeed(false);
  }

  // Check both ownership directions. A second claimant (even an inactive
  // one), a changed binding or a new fire of the same task invalidates proof.
  return sql<{
    last_run_at: string;
    stand_in_instance_id: string | null;
    stand_in_model: string | null;
  }>`
    WITH goals AS (
      SELECT a.id, a.document, g.value AS goal
      FROM workbench_agents a, json_each(a.document, '$.goals') g
      WHERE json_extract(g.value, '$.id') = ${goal}
         OR json_extract(g.value, '$.scheduledTaskId') = ${task}
    ), workers AS (
      SELECT a.id FROM workbench_agents a, json_each(a.document, '$.threadIds') w
      WHERE w.value = ${threadId}
      UNION ALL
      SELECT id FROM workbench_agents WHERE json_extract(document, '$.primaryThreadId') = ${threadId}
    )
    SELECT
      t.last_run_at,
      json_extract(t.execution_json, '$.auditorStandIn.instanceId') AS stand_in_instance_id,
      json_extract(t.execution_json, '$.auditorStandIn.model') AS stand_in_model
    FROM scheduled_tasks t JOIN goals g ON g.id = ${owner}
    JOIN workers w ON w.id = g.id
    WHERE t.task_id = ${task} AND t.enabled = 1 AND t.last_run_status = 'running'
      AND t.project_id = ${thread.projectId} AND t.run_thread_id IS NULL
      AND t.thread_id = ${`agent:${owner}`}
      AND t.thread_id = json_extract(g.document, '$.primaryThreadId')
      AND json_extract(t.execution_json, '$.messageId') = ${message.id}
      AND json_extract(g.document, '$.profile.id') = g.id
      AND json_extract(g.document, '$.archivedAt') IS NULL
      AND json_extract(g.goal, '$.id') = ${goal}
      AND json_extract(g.goal, '$.scheduledTaskId') = t.task_id
      AND json_extract(g.goal, '$.status') = 'active'
      AND (SELECT count(*) FROM goals) = 1 AND (SELECT count(*) FROM workers) = 1
  `.pipe(
    Effect.map(([claim]) => {
      if (!claim) return false;
      if (wakeTarget.kind === "standIn") {
        if (
          claim.stand_in_instance_id !== wakeTarget.instanceId ||
          claim.stand_in_model !== wakeTarget.model
        ) {
          return false;
        }
      } else if (claim.stand_in_instance_id !== null || claim.stand_in_model !== null) {
        return false;
      }
      const time = Date.parse(claim.last_run_at);
      if (!Number.isFinite(time)) return false;
      const fire = `${task}:${time}:${message.id.endsWith(":manual") ? "manual" : "scheduled"}`;
      return (
        message.id === `scheduled-task-message:${fire}` &&
        threadId === `director-worker:wake:${fire}`
      );
    }),
    Effect.orElseSucceed(() => false),
  );
}

// Re-read the claim and projection in one snapshot after session preparation
// and handoff delivery. A retry cannot reuse an earlier successful check.
export function startTurn(
  sql: SqlClient.SqlClient | undefined,
  store: Pick<ProjectionStoreV2Shape, "getTurnStartContext">,
  runtime: ProviderAdapterV2SessionRuntime,
  input: ProviderAdapterV2TurnInput,
  isLoaded: Effect.Effect<boolean>,
  standIn?: AuditorStandInTarget | null,
) {
  const { threadId, runId, message, providerThread } = input;
  return Effect.gen(function* () {
    if (
      !message.requiresWakeProof &&
      !(yield* requiresWakeProof(sql, threadId, message.messageId, message.scheduledTaskId))
    )
      return yield* runtime.startTurn(input);
    const current =
      sql &&
      (yield* sql
        .withTransaction(
          store
            .getTurnStartContext(threadId, runId)
            .pipe(
              Effect.flatMap((snapshot) =>
                verifyWakeAttempt(sql, snapshot, threadId, runId, input, standIn),
              ),
            ),
        )
        .pipe(Effect.orElseSucceed(() => false)));
    if (
      !current ||
      !(yield* isLoaded) ||
      !providerThread.providerSessionId ||
      !matchesWakeRuntime(runtime, providerThread.providerSessionId, standIn)
    ) {
      return yield* new ProviderAdapterTurnStartError({
        driver: runtime.driver,
        threadId,
        providerThreadId: providerThread.id,
        runId,
        cause: wakeRefusal,
      });
    }
    return yield* runtime.startTurn(input);
  });
}
