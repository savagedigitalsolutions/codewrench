import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  PlanId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as Statement from "effect/unstable/sql/Statement";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isAutoSettlementCandidate, resolveAutoSettlementAt } from "./ThreadSettlementService.ts";

const SqlLayer = ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistenceMemory));
const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
const old = DateTime.subtract(now, { days: 10 });
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "test-model" };
const encodeNumbers = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.Number)));

const createThread = Effect.fn(function* (
  name: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:settlement:${name}`);
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:settlement"),
    title: name,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feature",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: old,
    updatedAt: old,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
  yield* store.apply({
    id: EventId.make(`event:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: old,
    payload: thread,
  });
  return threadId;
});

const createRun = Effect.fn(function* (
  threadId: ThreadId,
  status: OrchestrationV2Run["status"] = "completed",
  ordinal = 1,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const runId = RunId.make(`run:${threadId}:${ordinal}`);
  yield* store.apply({
    id: EventId.make(`event:${runId}`),
    type: "run.created",
    threadId,
    occurredAt: old,
    payload: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${runId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: old,
      startedAt: status === "queued" ? null : old,
      completedAt: ["completed", "rolled_back", "failed"].includes(status) ? old : null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  return runId;
});

const createItem = Effect.fn(function* (
  threadId: ThreadId,
  runId: RunId,
  status: "idle" | "running" | "completed",
  persistent = false,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.apply({
    id: EventId.make(`event:item:${runId}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: old,
    payload: {
      id: TurnItemId.make(`item:${runId}`),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "dynamic_tool",
      status,
      title: null,
      startedAt: old,
      completedAt: status === "completed" ? old : null,
      updatedAt: old,
      toolName: "background",
      input: persistent ? { persistent: true } : null,
      output: null,
    },
  });
});

it.effect.each([
  ["sql", SqlLayer],
  ["memory", ProjectionStore.layerMemory],
] as const)(
  "%s: discovers settlement work with the same activity and background semantics as the shell",
  ([, testLayer]) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const idle = yield* createThread("idle");
      const completed = yield* createThread("completed");
      yield* createRun(completed);
      for (const [name, overrides] of [
        ["archived", { archivedAt: old }],
        ["deleted", { deletedAt: old }],
        ["settled", { settledOverride: "settled" }],
        ["unsettled", { settledOverride: "active" }],
        ["pinned", { pinnedAt: old }],
        ["auto-settle-disabled", { autoSettleDisabledAt: old }],
      ] satisfies ReadonlyArray<readonly [string, Partial<OrchestrationV2AppThread>]>) {
        yield* createRun(yield* createThread(name, overrides));
      }
      for (const status of ["preparing", "starting", "running", "waiting"] as const) {
        yield* createRun(yield* createThread(status), status);
      }
      const queued = yield* createThread("queued");
      const queuedRunId = yield* createRun(queued, "queued");
      yield* store.apply({
        id: EventId.make("event:settlement:queued-notification"),
        type: "message.updated",
        threadId: queued,
        runId: queuedRunId,
        occurredAt: old,
        payload: {
          createdBy: "system",
          creationSource: "server",
          id: MessageId.make(`message:${queuedRunId}`),
          threadId: queued,
          runId: queuedRunId,
          nodeId: null,
          role: "user",
          text: "Automatic notification wakeup",
          attachments: [],
          notification: {
            source: { kind: "command" },
            outcome: "completed",
            summary: "Command finished",
          },
          streaming: false,
          createdAt: old,
          updatedAt: old,
        },
      });
      const blocked = yield* createThread("blocked");
      yield* store.apply({
        id: EventId.make("event:settlement:request"),
        type: "runtime-request.updated",
        threadId: blocked,
        occurredAt: old,
        payload: {
          id: RuntimeRequestId.make("request:settlement"),
          nodeId: NodeId.make("node:settlement"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "not_resumable", reason: "Process stopped" },
          createdAt: old,
          resolvedAt: null,
        },
      });
      const recent = yield* createThread("recent-message");
      yield* createRun(recent);
      yield* store.apply({
        id: EventId.make("event:settlement:message"),
        type: "message.updated",
        threadId: recent,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: MessageId.make("message:settlement:recent"),
          threadId: recent,
          runId: null,
          nodeId: null,
          role: "user",
          text: "Next turn",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* createRun(
        yield* createThread("snoozed", {
          snoozedUntil: DateTime.add(now, { days: 1 }),
          snoozedAt: now,
        }),
      );
      const woke = yield* createThread("woke", {
        snoozedUntil: DateTime.add(now, { days: 1 }),
        snoozedAt: DateTime.subtract(old, { days: 1 }),
      });
      yield* createRun(woke);
      const background = yield* createThread("idle-background");
      yield* createItem(background, yield* createRun(background), "idle");
      const persistent = yield* createThread("persistent-monitor");
      yield* createItem(persistent, yield* createRun(persistent), "running", true);
      const rolledBack = yield* createThread("rolled-back-background");
      yield* createItem(rolledBack, yield* createRun(rolledBack, "rolled_back"), "running");
      yield* createRun(rolledBack, "completed", 2);
      const roster = yield* createThread("provider-roster");
      yield* createRun(roster);
      yield* store.apply({
        id: EventId.make("event:settlement:roster"),
        type: "provider-thread.updated",
        threadId: roster,
        occurredAt: old,
        payload: {
          id: ProviderThreadId.make("provider-thread:settlement"),
          appThreadId: roster,
          ownerNodeId: null,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          providerSessionId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: old,
          updatedAt: old,
          pendingBackgroundTasks: [{ taskId: "running-task", kind: "command" }],
        },
      });
      const candidates = yield* store.getSettlementCandidates();
      const shell = yield* store.getShellSnapshot({ location: "active" });
      const eligible = candidates.filter((thread) =>
        isAutoSettlementCandidate(thread, DateTime.toEpochMillis(now)),
      );
      assert.deepEqual(
        new Set(eligible.map((thread) => thread.id)),
        new Set([idle, completed, queued, woke, background, persistent, rolledBack]),
      );
      assert.deepEqual(
        new Set(eligible.map((thread) => thread.id)),
        new Set(
          shell.threads
            .filter((thread) => isAutoSettlementCandidate(thread, DateTime.toEpochMillis(now)))
            .map((thread) => thread.id),
        ),
      );
      for (const candidate of candidates) {
        const expected = shell.threads.find((thread) => thread.id === candidate.id)!;
        assert.deepEqual(candidate.pendingBackgroundTasks, expected.pendingBackgroundTasks);
        const settings = {
          pullRequest: null,
          nowMs: DateTime.toEpochMillis(now),
          autoSettleAfterDays: 7,
          autoSettleOnMerge: false,
        };
        assert.deepEqual(
          resolveAutoSettlementAt({ ...settings, thread: candidate }),
          resolveAutoSettlementAt({ ...settings, thread: expected }),
        );
      }
      assert.equal(
        DateTime.formatIso((yield* store.getThread(completed)).createdAt),
        DateTime.formatIso(old),
      );
      assert.equal(
        (yield* store.getThread(ThreadId.make("missing")).pipe(Effect.flip))._tag,
        "ProjectionStoreThreadNotFoundError",
      );
    }).pipe(Effect.provide(testLayer)),
);

const pullRequestLink = (number: number) => ({
  host: "github.com",
  repository: "owner/repository",
  number,
  url: `https://github.com/owner/repository/pull/${number}`,
  source: "manual" as const,
  linkedAt: DateTime.formatIso(old),
  snapshot: null,
  stack: null,
});

it.effect.each([
  ["sql", SqlLayer],
  ["memory", ProjectionStore.layerMemory],
] as const)(
  "%s: lists only active threads with pull request links, oldest first",
  ([, testLayer]) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* createThread("no-links");
      yield* createThread("empty-links", { pullRequests: [] });
      yield* createThread("archived-link", {
        archivedAt: old,
        pullRequests: [pullRequestLink(1)],
      });
      const settled = yield* createThread("settled-link", {
        settledOverride: "settled",
        settledAt: old,
        updatedAt: DateTime.subtract(now, { days: 12 }),
        pullRequests: [pullRequestLink(2)],
      });
      const open = yield* createThread("open-link", {
        pullRequests: [pullRequestLink(3), pullRequestLink(4)],
      });

      const threads = yield* store.getThreadsWithPullRequests();
      assert.deepEqual(
        threads.map((thread) => [thread.id, thread.settledOverride, thread.pullRequests?.length]),
        [
          [settled, "settled", 1],
          [open, null, 2],
        ],
      );
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  ["sql", SqlLayer],
  ["memory", ProjectionStore.layerMemory],
] as const)("%s: an unsettled-only shell read skips settled threads", ([, testLayer]) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const open = yield* createThread("unsettled-open");
    const reopened = yield* createThread("unsettled-reopened", { settledOverride: "active" });
    yield* createThread("unsettled-manual", { settledOverride: "settled", settledAt: old });
    yield* createThread("unsettled-auto", { settledAt: old });
    yield* createThread("unsettled-archived", { archivedAt: old });

    const shell = yield* store.getShellSnapshot({ location: "active", unsettledOnly: true });
    assert.deepEqual(new Set(shell.threads.map((thread) => thread.id)), new Set([open, reopened]));
    assert.equal(shell.archivedThreads.length, 0);
    const all = yield* store.getShellSnapshot({ location: "active" });
    assert.equal(all.threads.length, 4);
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  ["sql", SqlLayer],
  ["memory", ProjectionStore.layerMemory],
] as const)(
  "%s: an unsettled-only shell read keeps pinned and attention-rescued settled threads",
  ([, testLayer]) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const open = yield* createThread("rescue-open");
      yield* createThread("rescue-plain-settled", {
        settledOverride: "settled",
        settledAt: old,
      });
      const pinned = yield* createThread("rescue-pinned-settled", {
        settledOverride: "settled",
        settledAt: old,
        pinnedAt: old,
      });
      const running = yield* createThread("rescue-running-settled", {
        settledOverride: "settled",
        settledAt: old,
      });
      yield* createRun(running, "running");
      const pendingRequest = yield* createThread("rescue-pending-request-settled", {
        settledOverride: "settled",
        settledAt: old,
      });
      yield* store.apply({
        id: EventId.make("event:rescue:pending-request"),
        type: "runtime-request.updated",
        threadId: pendingRequest,
        occurredAt: old,
        payload: {
          id: RuntimeRequestId.make("request:rescue:pending"),
          nodeId: NodeId.make("node:rescue:pending"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: { type: "not_resumable", reason: "Waiting" },
          createdAt: old,
          resolvedAt: null,
        },
      });
      const authRefreshOnly = yield* createThread("rescue-auth-refresh-settled", {
        settledOverride: "settled",
        settledAt: old,
      });
      yield* store.apply({
        id: EventId.make("event:rescue:auth-refresh"),
        type: "runtime-request.updated",
        threadId: authRefreshOnly,
        occurredAt: old,
        payload: {
          id: RuntimeRequestId.make("request:rescue:auth-refresh"),
          nodeId: NodeId.make("node:rescue:auth-refresh"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "auth_refresh",
          status: "pending",
          responseCapability: { type: "not_resumable", reason: "Auth" },
          createdAt: old,
          resolvedAt: null,
        },
      });
      const unreviewedFailure = yield* createThread("rescue-unreviewed-failure-settled", {
        settledOverride: "settled",
        settledAt: old,
        lastVisitedAt: DateTime.subtract(old, { minutes: 5 }),
      });
      yield* createRun(unreviewedFailure, "failed");
      const reviewedFailure = yield* createThread("rescue-reviewed-failure-settled", {
        settledOverride: "settled",
        settledAt: old,
        lastVisitedAt: now,
      });
      yield* createRun(reviewedFailure, "failed");
      const proposedPlan = yield* createThread("rescue-proposed-plan-settled", {
        settledOverride: "settled",
        settledAt: old,
        interactionMode: "plan",
      });
      yield* store.apply({
        id: EventId.make("event:rescue:proposed-plan"),
        type: "plan.updated",
        threadId: proposedPlan,
        occurredAt: old,
        payload: {
          id: PlanId.make("plan:rescue:proposed"),
          threadId: proposedPlan,
          runId: null,
          nodeId: NodeId.make("node:rescue:plan"),
          status: "active",
          kind: "proposed_plan",
          markdown: "# Ship it",
        },
      });

      const shell = yield* store.getShellSnapshot({ location: "active", unsettledOnly: true });
      assert.deepEqual(
        new Set(shell.threads.map((thread) => thread.id)),
        new Set([open, pinned, running, pendingRequest, unreviewedFailure, proposedPlan]),
      );
      assert.isFalse(shell.threads.some((thread) => thread.id === authRefreshOnly));
      assert.isFalse(shell.threads.some((thread) => thread.id === reviewedFailure));
      assert.deepEqual(shell.settledCountsByProject, {
        [ProjectId.make("project:settlement")]: { total: 3, automation: 0 },
      });
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  ["sql", SqlLayer],
  ["memory", ProjectionStore.layerMemory],
] as const)(
  "%s: reports per-project omitted settled counts and automation breakdown for unsettledOnly reads",
  ([, testLayer]) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const projectA = ProjectId.make("project:counts:a");
      const projectB = ProjectId.make("project:counts:b");

      const emptyUnsettled = yield* store.getShellSnapshot({
        location: "active",
        unsettledOnly: true,
      });
      assert.deepEqual(emptyUnsettled.settledCountsByProject, {});

      yield* createThread("open-a", { projectId: projectA });
      yield* createThread("settled-human-a", {
        projectId: projectA,
        settledOverride: "settled",
        settledAt: old,
      });
      yield* createThread("settled-scheduled-a", {
        projectId: projectA,
        origin: "scheduled",
        settledAt: old,
      });
      yield* createThread("settled-mcp-b", {
        projectId: projectB,
        createdBy: "agent",
        creationSource: "mcp",
        settledAt: old,
      });
      yield* createThread("settled-reopened-a", {
        projectId: projectA,
        settledAt: old,
        settledOverride: "active",
      });
      yield* createThread("settled-archived-a", {
        projectId: projectA,
        settledAt: old,
        archivedAt: old,
      });
      const parentId = yield* createThread("parent-a", { projectId: projectA });
      yield* createThread("settled-subagent-a", {
        projectId: projectA,
        settledAt: old,
        lineage: {
          parentThreadId: parentId,
          relationshipToParent: "subagent",
          rootThreadId: parentId,
        },
      });
      yield* store.apply({
        id: EventId.make("event:director-worker:settled"),
        type: "thread.created",
        threadId: ThreadId.make("director-worker:settled"),
        occurredAt: old,
        payload: {
          createdBy: "agent",
          creationSource: "server",
          id: ThreadId.make("director-worker:settled"),
          projectId: projectA,
          title: "Director worker",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "feature",
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: ThreadId.make("director-worker:settled"),
          },
          forkedFrom: null,
          createdAt: old,
          updatedAt: old,
          archivedAt: null,
          settledOverride: "settled",
          settledAt: old,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });

      const activeUnsettled = yield* store.getShellSnapshot({
        location: "active",
        unsettledOnly: true,
      });
      assert.deepEqual(activeUnsettled.settledCountsByProject, {
        [projectA]: { total: 2, automation: 1 },
        [projectB]: { total: 1, automation: 1 },
      });

      const scopedProjectB = yield* store.getShellSnapshot({
        location: "active",
        projectId: projectB,
        unsettledOnly: true,
      });
      assert.deepEqual(scopedProjectB.settledCountsByProject, {
        [projectB]: { total: 1, automation: 1 },
      });

      const fullActive = yield* store.getShellSnapshot({ location: "active" });
      assert.isUndefined(fullActive.settledCountsByProject);

      const archiveUnsettled = yield* store.getShellSnapshot({
        location: "archive",
        unsettledOnly: true,
      });
      assert.isUndefined(archiveUnsettled.settledCountsByProject);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "reads settlement candidates and thread metadata without loading historical or archived payloads",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const source = yield* createThread("historical-source", { archivedAt: old });
      const sourceRun = yield* createRun(source);
      const threadId = yield* createThread("fork", {
        forkedFrom: { type: "run", threadId: source, runId: sourceRun },
      });
      const runId = yield* createRun(threadId);
      yield* createItem(threadId, runId, "completed");
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = '{broken' WHERE thread_id = ${threadId}`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}' WHERE thread_id = ${source}`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
      SELECT 'history:' || value, i.thread_id, i.run_id, i.node_id, i.provider_thread_id, i.provider_turn_id,
        i.parent_item_id, i.ordinal + value, i.type, i.status, i.updated_at, i.payload_json
      FROM orchestration_v2_projection_turn_items i, json_each(${encodeNumbers(Array.from({ length: 2000 }, (_, i) => i + 1))})
      WHERE i.thread_id = ${threadId}`;
      const queries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const record: Statement.Transformer = (statement) =>
        Effect.sync(() => {
          queries.push(statement.compile());
          return statement;
        });
      const candidates = yield* store
        .getSettlementCandidates()
        .pipe(Effect.provideService(Statement.CurrentTransformer, record));
      assert.deepEqual(
        candidates.map((thread) => thread.id),
        [threadId],
      );
      assert.isTrue(queries.every(([query]) => !query.includes("COUNT(")));
      const pendingQuery = queries.find(([query]) =>
        query.includes("FROM orchestration_v2_projection_turn_items"),
      );
      assert.isDefined(pendingQuery);
      const metadata = yield* store.getThread(threadId);
      assert.equal(metadata.id, threadId);
      assert.equal((yield* store.getThreadProjection(threadId).pipe(Effect.exit))._tag, "Failure");
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${pendingQuery![0]}`,
        pendingQuery![1],
      );
      assert.isTrue(plan.some((row) => row.detail.includes("turn_items_shell_pending_idx")));
      const countsPlan = yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN
      SELECT thread_id, run_id, COUNT(*) FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId} AND run_id IS NOT NULL GROUP BY thread_id, run_id`;
      assert.isTrue(
        countsPlan.some((row) =>
          row.detail.includes(
            "COVERING INDEX orchestration_v2_projection_turn_items_thread_run_idx",
          ),
        ),
      );
      assert.isFalse(countsPlan.some((row) => row.detail.includes("TEMP B-TREE")));
      const messagePlan = yield* sql<{ readonly detail: string }>`EXPLAIN QUERY PLAN
      SELECT updated_at FROM orchestration_v2_projection_messages
      WHERE thread_id = ${threadId} AND role = 'user' ORDER BY updated_at DESC, message_id DESC LIMIT 1`;
      assert.isTrue(messagePlan.some((row) => row.detail.includes("messages_latest_user_idx")));
      assert.isFalse(messagePlan.some((row) => row.detail.includes("TEMP B-TREE")));
    }).pipe(Effect.provide(SqlLayer)),
);

it.effect("shell failure lookups stay on the thread's own turn items", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const failed = yield* createThread("failed-latest");
    yield* createRun(failed, "failed");
    const queries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const record: Statement.Transformer = (statement) =>
      Effect.sync(() => {
        queries.push(statement.compile());
        return statement;
      });
    const shell = yield* store
      .getShellSnapshot()
      .pipe(Effect.provideService(Statement.CurrentTransformer, record));
    assert.deepEqual(
      shell.threads.map((thread) => thread.id),
      [failed],
    );
    const shellQuery = queries.find(([query]) =>
      query.includes("AS blocking_failure_payload_json"),
    );
    assert.isDefined(shellQuery);
    const plan = yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${shellQuery![0]}`,
      shellQuery![1],
    );
    // A failed run's root node is often null, and every runless item shares that
    // node_id, so a node_ordinal lookup walks the whole history once per thread.
    const itemLookups = plan.filter((row) => row.detail.startsWith("SEARCH item "));
    assert.lengthOf(itemLookups, 2);
    assert.isTrue(
      itemLookups.every((row) => row.detail.includes("turn_items_thread_run_error_idx")),
    );
  }).pipe(Effect.provide(SqlLayer)),
);

const insertSchedule = Effect.fn(function* (input: {
  readonly name: string;
  readonly enabled: boolean;
  readonly threadId: ThreadId | null;
  readonly runThreadId: ThreadId | null;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO scheduled_tasks ${sql.insert({
    task_id: `task:${input.name}`,
    title: input.name,
    prompt: "Check the inbox",
    enabled: input.enabled ? 1 : 0,
    schedule_json: '{"type":"interval","everyMs":3600000}',
    project_id: "project:settlement",
    thread_id: input.threadId,
    run_thread_id: input.runThreadId,
    workspace_strategy_json: '{"type":"root"}',
    model_selection_json: '{"instanceId":"codex","model":"test-model"}',
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_by: "agent",
    creation_source: "mcp",
    created_at: DateTime.formatIso(old),
    updated_at: DateTime.formatIso(old),
    next_run_at: null,
    last_run_at: null,
    last_run_status: "never",
    last_run_error: null,
    run_count: 0,
  })}`;
});

const settledByAgent = {
  createdBy: "agent",
  settledOverride: "settled",
  settledAt: old,
} satisfies Partial<OrchestrationV2AppThread>;

it.effect.each([
  ["sql", SqlLayer],
  ["memory", ProjectionStore.layerMemory],
] as const)("%s: offers only finished agent threads for automatic archive", ([, testLayer]) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const finished = yield* createThread("archive-finished", settledByAgent);
    yield* createRun(finished);
    const system = yield* createThread("archive-system", {
      ...settledByAgent,
      createdBy: "system",
    });
    for (const [name, overrides] of [
      ["archive-user", { createdBy: "user" }],
      ["archive-open", { settledOverride: null, settledAt: null }],
      ["archive-kept-open", { settledOverride: "active" }],
      ["archive-pinned", { pinnedAt: old }],
      ["archive-archived", { archivedAt: old }],
      ["archive-deleted", { deletedAt: old }],
    ] satisfies ReadonlyArray<readonly [string, Partial<OrchestrationV2AppThread>]>) {
      yield* createRun(yield* createThread(name, { ...settledByAgent, ...overrides }));
    }
    for (const status of ["queued", "preparing", "starting", "running", "waiting"] as const) {
      yield* createRun(yield* createThread(`archive-${status}`, settledByAgent), status);
    }
    const blocked = yield* createThread("archive-blocked", settledByAgent);
    yield* store.apply({
      id: EventId.make("event:archive:request"),
      type: "runtime-request.updated",
      threadId: blocked,
      occurredAt: old,
      payload: {
        id: RuntimeRequestId.make("request:archive"),
        nodeId: NodeId.make("node:archive"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "not_resumable", reason: "Process stopped" },
        createdAt: old,
        resolvedAt: null,
      },
    });

    const candidates = yield* store.getArchiveCandidates();
    assert.deepEqual(candidates.map((thread) => thread.id).toSorted(), [finished, system]);
    assert.deepEqual(candidates[0]?.settledAt, old);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("sql: keeps the thread an enabled schedule works in out of automatic archive", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const bound = yield* createThread("schedule-bound", settledByAgent);
    const remembered = yield* createThread("schedule-remembered", settledByAgent);
    const paused = yield* createThread("schedule-paused", settledByAgent);
    yield* insertSchedule({ name: "bound", enabled: true, threadId: bound, runThreadId: null });
    yield* insertSchedule({
      name: "remembered",
      enabled: true,
      threadId: null,
      runThreadId: remembered,
    });
    yield* insertSchedule({ name: "paused", enabled: false, threadId: paused, runThreadId: null });

    const candidates = yield* store.getArchiveCandidates();
    assert.deepEqual(
      candidates.map((thread) => thread.id),
      [paused],
    );
  }).pipe(Effect.provide(SqlLayer)),
);

it.effect.each([
  ["sql", SqlLayer],
  ["memory", ProjectionStore.layerMemory],
] as const)(
  "%s: getArchiveCandidates(settledBefore) filters out newer settled threads and preserves pending background tasks",
  ([, testLayer]) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const oldThread = yield* createThread("archive-old", settledByAgent);
      const recentAt = DateTime.makeUnsafe("2026-09-03T00:00:00Z");
      const recentThread = yield* createThread("archive-recent", {
        ...settledByAgent,
        settledAt: recentAt,
      });
      const cutoff = DateTime.makeUnsafe("2026-08-30T00:00:00Z");

      // Attach a pending background task to oldThread on a completed run so we
      // also verify `selectPendingBackgroundProviderThreadRows` preserves it.
      yield* createRun(oldThread, "completed", 1);
      yield* store.apply({
        id: EventId.make("event:archive:pt"),
        type: "provider-thread.updated",
        threadId: oldThread,
        occurredAt: old,
        payload: {
          id: ProviderThreadId.make("provider-thread:archive:bg"),
          appThreadId: oldThread,
          ownerNodeId: null,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          providerSessionId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: old,
          updatedAt: old,
          pendingBackgroundTasks: [
            {
              kind: "background_task",
              taskId: "bg-task-1",
              description: "Still finishing background work",
            },
          ],
        },
      });

      const filtered = yield* store.getArchiveCandidates(cutoff);
      assert.deepEqual(
        filtered.map((thread) => thread.id),
        [oldThread],
      );
      assert.deepEqual(
        filtered[0]?.pendingBackgroundTasks?.map((task) => task.taskId),
        ["bg-task-1"],
      );

      const unfiltered = yield* store.getArchiveCandidates();
      assert.deepEqual(
        unfiltered.map((thread) => thread.id).toSorted(),
        [oldThread, recentThread].toSorted(),
      );
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  ["sql", SqlLayer],
  ["memory", ProjectionStore.layerMemory],
] as const)(
  "%s: getSettlementCandidates excludes non-automatic queued runs while keeping automatic queued runs",
  ([, testLayer]) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const regularQueued = yield* createThread("queued-regular");
      const notificationQueued = yield* createThread("queued-notification");
      const delegatedQueued = yield* createThread("queued-delegated");

      const regularRunId = yield* createRun(regularQueued, "queued", 1);
      yield* store.apply({
        id: EventId.make("event:msg:regular"),
        type: "message.updated",
        threadId: regularQueued,
        runId: regularRunId,
        occurredAt: old,
        payload: {
          createdBy: "agent",
          creationSource: "mcp",
          id: MessageId.make(`message:${regularRunId}`),
          threadId: regularQueued,
          runId: regularRunId,
          nodeId: null,
          role: "user",
          text: "Queued work from planner",
          attachments: [],
          streaming: false,
          createdAt: old,
          updatedAt: old,
        },
      });

      const notificationRunId = yield* createRun(notificationQueued, "queued", 1);
      yield* store.apply({
        id: EventId.make("event:msg:notification"),
        type: "message.updated",
        threadId: notificationQueued,
        runId: notificationRunId,
        occurredAt: old,
        payload: {
          createdBy: "system",
          creationSource: "server",
          id: MessageId.make(`message:${notificationRunId}`),
          threadId: notificationQueued,
          runId: notificationRunId,
          nodeId: null,
          role: "user",
          text: "Notification delivery",
          attachments: [],
          notification: {
            source: { kind: "subagent", childThreadId: regularQueued },
            outcome: "completed",
            summary: "Subagent finished",
          },
          streaming: false,
          createdAt: old,
          updatedAt: old,
        },
      });

      const delegatedRunId = yield* createRun(delegatedQueued, "queued", 1);
      yield* store.apply({
        id: EventId.make("event:msg:delegated"),
        type: "message.updated",
        threadId: delegatedQueued,
        runId: delegatedRunId,
        occurredAt: old,
        payload: {
          createdBy: "system",
          creationSource: "server",
          id: MessageId.make(`message:${delegatedRunId}`),
          threadId: delegatedQueued,
          runId: delegatedRunId,
          nodeId: null,
          role: "user",
          text: "Delegated completion",
          attachments: [],
          delegatedCompletion: {
            parentRunId: regularRunId,
            generation: 1,
            taskIds: [],
          },
          streaming: false,
          createdAt: old,
          updatedAt: old,
        },
      });

      const candidates = yield* store.getSettlementCandidates();
      assert.deepEqual(
        candidates.map((thread) => thread.id).toSorted(),
        [delegatedQueued, notificationQueued].toSorted(),
      );
    }).pipe(Effect.provide(testLayer)),
);
