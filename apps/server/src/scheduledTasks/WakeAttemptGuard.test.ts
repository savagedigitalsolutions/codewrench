import { assert, it } from "@effect/vitest";
import {
  MessageId,
  ModelSelection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import type {
  ProviderAdapterV2SessionRuntime,
  ProviderAdapterV2TurnInput,
} from "../orchestration-v2/ProviderAdapter.ts";
import * as WakeGuard from "./WakeAttemptGuard.ts";

const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const OWNER = "org:system-auditor";
const AUDITOR_TASK_ID = `agent-goal:${OWNER}`;
const NOW = "2026-11-12T10:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const FIRE = `${AUDITOR_TASK_ID}:${NOW_MS}:scheduled`;
const PROJECT_ID = ProjectId.make("project-1");
const STAND_IN: WakeGuard.AuditorStandInTarget = {
  instanceId: ProviderInstanceId.make("antigravity_antigravity_alpha"),
  model: "gemini-4-neon",
  driver: ProviderDriverKind.make("antigravity"),
};

type Projection = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "messages" | "runs" | "attempts" | "providerThreads" | "providerSessions"
>;

function makeFixture(opts: {
  readonly instanceId: string;
  readonly driver: string;
  readonly model: string;
  readonly runOrdinal?: number;
  readonly extraPriorRun?: boolean;
  readonly priorCodexAttempt?: boolean;
  readonly priorCodexProviderThread?: boolean;
  readonly trigger?: "scheduled" | "manual";
}) {
  const fire = `${AUDITOR_TASK_ID}:${NOW_MS}:${opts.trigger ?? "scheduled"}`;
  const threadId = ThreadId.make(`director-worker:wake:${fire}`);
  const runId = RunId.make("run-auditor-1");
  const attemptId = RunAttemptId.make("attempt-1");
  const rootNodeId = NodeId.make("node-root-1");
  const messageId = MessageId.make(`scheduled-task-message:${fire}`);
  const providerThreadId = ProviderThreadId.make("pt-1");
  const providerSessionId = ProviderSessionId.make("ps-1");
  const instanceId = ProviderInstanceId.make(opts.instanceId);
  const driver = ProviderDriverKind.make(opts.driver);
  const selection: ModelSelection = { instanceId, model: opts.model };
  const ordinal = opts.runOrdinal ?? 1;

  const run: OrchestrationV2Run = {
    id: runId,
    threadId,
    ordinal,
    status: "running",
    userMessageId: messageId,
    providerInstanceId: instanceId,
    providerThreadId,
    modelSelection: selection,
    rootNodeId,
    activeAttemptId: attemptId,
    completedAt: null,
  } as unknown as OrchestrationV2Run;

  const priorRun: OrchestrationV2Run = {
    ...run,
    id: RunId.make("run-auditor-0"),
    ordinal: 1,
    status: "completed",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.3-astra",
    },
    completedAt: NOW,
  } as unknown as OrchestrationV2Run;

  const attempt: OrchestrationV2RunAttempt = {
    id: attemptId,
    runId,
    attemptOrdinal: opts.priorCodexAttempt ? 2 : 1,
    status: "running",
    providerInstanceId: instanceId,
    providerThreadId,
    rootNodeId,
    nativeThreadId: "native-1",
    completedAt: null,
  } as unknown as OrchestrationV2RunAttempt;

  const priorAttempt: OrchestrationV2RunAttempt = {
    ...attempt,
    id: RunAttemptId.make("attempt-0"),
    attemptOrdinal: 1,
    status: "failed",
    providerInstanceId: ProviderInstanceId.make("codex"),
    completedAt: NOW,
  } as unknown as OrchestrationV2RunAttempt;

  const providerThread: OrchestrationV2ProviderThread = {
    id: providerThreadId,
    appThreadId: threadId,
    providerInstanceId: instanceId,
    driver,
    status: "active",
    lastRunOrdinal: ordinal,
    providerSessionId,
    nativeThreadRef: { driver, nativeId: "native-1", strength: "strong" },
  } as unknown as OrchestrationV2ProviderThread;

  const priorProviderThread: OrchestrationV2ProviderThread = {
    ...providerThread,
    id: ProviderThreadId.make("pt-0"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    status: "inactive",
    nativeThreadRef: {
      driver: ProviderDriverKind.make("codex"),
      nativeId: "native-0",
      strength: "strong",
    },
  } as unknown as OrchestrationV2ProviderThread;

  const session: OrchestrationV2ProviderSession = {
    id: providerSessionId,
    driver,
    providerInstanceId: instanceId,
    model: opts.model,
    status: "running",
  } as unknown as OrchestrationV2ProviderSession;

  const projection: Projection = {
    thread: {
      id: threadId,
      projectId: PROJECT_ID,
      origin: "scheduled",
      archivedAt: null,
      deletedAt: null,
      providerInstanceId: instanceId,
      activeProviderThreadId: providerThreadId,
      modelSelection: selection,
    },
    runs: opts.extraPriorRun ? [priorRun, run] : [run],
    attempts: opts.priorCodexAttempt ? [priorAttempt, attempt] : [attempt],
    providerThreads: opts.priorCodexProviderThread
      ? [priorProviderThread, providerThread]
      : [providerThread],
    providerSessions: [session],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId: rootNodeId,
        role: "user",
        text: "Audit system",
        scheduledTaskId: AUDITOR_TASK_ID,
      },
    ],
  } as unknown as Projection;

  const turn: ProviderAdapterV2TurnInput = {
    threadId,
    runId,
    attemptId,
    rootNodeId,
    runOrdinal: ordinal,
    appThread: { id: threadId },
    message: {
      messageId,
      scheduledTaskId: AUDITOR_TASK_ID,
      requiresWakeProof: true,
    },
    providerThread: {
      id: providerThreadId,
      appThreadId: threadId,
      providerInstanceId: instanceId,
      driver,
      providerSessionId,
      nativeThreadRef: { driver, nativeId: "native-1", strength: "strong" },
    },
    modelSelection: selection,
  } as unknown as ProviderAdapterV2TurnInput;

  const runtime: ProviderAdapterV2SessionRuntime = {
    instanceId,
    driver,
    providerSessionId,
    providerSession: session,
  } as unknown as ProviderAdapterV2SessionRuntime;

  return { threadId, runId, messageId, providerSessionId, projection, turn, runtime };
}

const seedAuditorRows = (
  sql: SqlClient.SqlClient,
  opts: {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly auditorStandIn?: { readonly instanceId: string; readonly model: string } | null;
  },
) =>
  Effect.gen(function* () {
    const agentDoc = yield* encodeUnknownJson({
      profile: { id: OWNER },
      primaryThreadId: `agent:${OWNER}`,
      threadIds: [opts.threadId],
      archivedAt: null,
      goals: [
        {
          id: OWNER,
          scheduledTaskId: AUDITOR_TASK_ID,
          status: "active",
        },
      ],
    });
    yield* sql`
      INSERT INTO workbench_agents (id, revision, document)
      VALUES (${OWNER}, 1, ${agentDoc})
    `;
    const executionPayload: Record<string, unknown> = { messageId: opts.messageId };
    if (opts.auditorStandIn !== undefined) {
      executionPayload.auditorStandIn = opts.auditorStandIn;
    }
    yield* sql`
      INSERT INTO scheduled_tasks (
        task_id, title, prompt, enabled, schedule_json, project_id, thread_id, run_thread_id,
        workspace_strategy_json, model_selection_json, job_kind, runtime_mode, interaction_mode,
        created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
        last_run_status, last_run_error, run_count, precheck_json, execution_json
      ) VALUES (
        ${AUDITOR_TASK_ID},
        'System Auditor',
        'Audit system',
        1,
        '{"kind":"interval","everyMinutes":60}',
        ${PROJECT_ID},
        ${`agent:${OWNER}`},
        NULL,
        '{"type":"project"}',
        '{"instanceId":"codex","model":"gpt-6.3-astra"}',
        NULL,
        'full-access',
        'default',
        'system',
        'system',
        ${NOW},
        ${NOW},
        ${NOW},
        ${NOW},
        'running',
        NULL,
        1,
        NULL,
        ${yield* encodeUnknownJson(executionPayload)}
      )
    `;
  });

it.effect("allows fresh auditor wake on primary codex and on its single declared stand-in", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const primary = makeFixture({
      instanceId: "codex",
      driver: "codex",
      model: "gpt-6.3-astra",
    });
    yield* seedAuditorRows(sql, {
      threadId: primary.threadId,
      messageId: primary.messageId,
    });
    assert.isTrue(
      yield* WakeGuard.verifyWakeAttempt(
        sql,
        primary.projection,
        primary.threadId,
        primary.runId,
        primary.turn,
        STAND_IN,
      ),
    );
    assert.isTrue(
      WakeGuard.matchesWakeRuntime(primary.runtime, primary.providerSessionId, STAND_IN),
    );

    const standIn = makeFixture({
      instanceId: "antigravity_antigravity_alpha",
      driver: "antigravity",
      model: "gemini-4-neon",
    });
    const stampedJson = yield* encodeUnknownJson({
      messageId: standIn.messageId,
      auditorStandIn: {
        instanceId: "antigravity_antigravity_alpha",
        model: "gemini-4-neon",
      },
    });
    yield* sql`UPDATE scheduled_tasks SET execution_json = ${stampedJson} WHERE task_id = ${AUDITOR_TASK_ID}`;
    assert.isTrue(
      yield* WakeGuard.verifyWakeAttempt(
        sql,
        standIn.projection,
        standIn.threadId,
        standIn.runId,
        standIn.turn,
        STAND_IN,
      ),
    );
    assert.isTrue(
      WakeGuard.matchesWakeRuntime(standIn.runtime, standIn.providerSessionId, STAND_IN),
    );

    // Without the declared stand-in, the stand-in route is refused.
    assert.isFalse(
      yield* WakeGuard.verifyWakeAttempt(
        sql,
        standIn.projection,
        standIn.threadId,
        standIn.runId,
        standIn.turn,
        null,
      ),
    );
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "refuses a stand-in wake when execution_json has no matching auditorStandIn stamp, and accepts when stamped",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const standIn = makeFixture({
        instanceId: "antigravity_antigravity_alpha",
        driver: "antigravity",
        model: "gemini-4-neon",
      });
      yield* seedAuditorRows(sql, {
        threadId: standIn.threadId,
        messageId: standIn.messageId,
      });

      // No stamp in execution_json -> MUST be refused even though STAND_IN is declared in the guide.
      assert.isFalse(
        yield* WakeGuard.verifyWakeAttempt(
          sql,
          standIn.projection,
          standIn.threadId,
          standIn.runId,
          standIn.turn,
          STAND_IN,
        ),
      );

      // Mismatched stamp in execution_json -> MUST be refused.
      const wrongStamp = yield* encodeUnknownJson({
        messageId: standIn.messageId,
        auditorStandIn: {
          instanceId: "antigravity_antigravity_alpha",
          model: "gemini-4-other",
        },
      });
      yield* sql`UPDATE scheduled_tasks SET execution_json = ${wrongStamp} WHERE task_id = ${AUDITOR_TASK_ID}`;
      assert.isFalse(
        yield* WakeGuard.verifyWakeAttempt(
          sql,
          standIn.projection,
          standIn.threadId,
          standIn.runId,
          standIn.turn,
          STAND_IN,
        ),
      );

      // Matching stamp in execution_json -> accepted.
      const matchingStamp = yield* encodeUnknownJson({
        messageId: standIn.messageId,
        auditorStandIn: {
          instanceId: "antigravity_antigravity_alpha",
          model: "gemini-4-neon",
        },
      });
      yield* sql`UPDATE scheduled_tasks SET execution_json = ${matchingStamp} WHERE task_id = ${AUDITOR_TASK_ID}`;
      assert.isTrue(
        yield* WakeGuard.verifyWakeAttempt(
          sql,
          standIn.projection,
          standIn.threadId,
          standIn.runId,
          standIn.turn,
          STAND_IN,
        ),
      );
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("refuses a stand-in target when its driver cannot be resolved", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const standIn = makeFixture({
      instanceId: "antigravity_antigravity_alpha",
      driver: "antigravity",
      model: "gemini-4-neon",
    });
    yield* seedAuditorRows(sql, {
      threadId: standIn.threadId,
      messageId: standIn.messageId,
      auditorStandIn: {
        instanceId: "antigravity_antigravity_alpha",
        model: "gemini-4-neon",
      },
    });
    const unresolvedStandIn: WakeGuard.AuditorStandInTarget = {
      instanceId: ProviderInstanceId.make("antigravity_antigravity_alpha"),
      model: "gemini-4-neon",
    };
    assert.isFalse(
      yield* WakeGuard.verifyWakeAttempt(
        sql,
        standIn.projection,
        standIn.threadId,
        standIn.runId,
        standIn.turn,
        unresolvedStandIn,
      ),
    );
    assert.isFalse(
      WakeGuard.matchesWakeRuntime(standIn.runtime, standIn.providerSessionId, unresolvedStandIn),
    );
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect("refuses any third account, wrong model, or local stand-in", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const thirdAccount = makeFixture({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      model: "claude-opus-5-5",
    });
    yield* seedAuditorRows(sql, {
      threadId: thirdAccount.threadId,
      messageId: thirdAccount.messageId,
    });
    assert.isFalse(
      yield* WakeGuard.verifyWakeAttempt(
        sql,
        thirdAccount.projection,
        thirdAccount.threadId,
        thirdAccount.runId,
        thirdAccount.turn,
        STAND_IN,
      ),
    );
    assert.isFalse(
      WakeGuard.matchesWakeRuntime(thirdAccount.runtime, thirdAccount.providerSessionId, STAND_IN),
    );

    const wrongModel = makeFixture({
      instanceId: "antigravity_antigravity_alpha",
      driver: "antigravity",
      model: "gemini-4-other",
    });
    assert.isFalse(
      yield* WakeGuard.verifyWakeAttempt(
        sql,
        wrongModel.projection,
        wrongModel.threadId,
        wrongModel.runId,
        wrongModel.turn,
        STAND_IN,
      ),
    );

    const localStandIn: WakeGuard.AuditorStandInTarget = {
      instanceId: ProviderInstanceId.make("local"),
      model: "qwen-local",
      driver: ProviderDriverKind.make("local"),
    };
    const localRun = makeFixture({
      instanceId: "local",
      driver: "local",
      model: "qwen-local",
    });
    assert.isFalse(
      yield* WakeGuard.verifyWakeAttempt(
        sql,
        localRun.projection,
        localRun.threadId,
        localRun.runId,
        localRun.turn,
        localStandIn,
      ),
    );
  }).pipe(Effect.provide(SqlitePersistenceMemory)),
);

it.effect(
  "refuses switching an existing, follow-up, or retried auditor conversation onto the stand-in",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const followUp = makeFixture({
        instanceId: "antigravity_antigravity_alpha",
        driver: "antigravity",
        model: "gemini-4-neon",
        runOrdinal: 2,
        extraPriorRun: true,
      });
      yield* seedAuditorRows(sql, {
        threadId: followUp.threadId,
        messageId: followUp.messageId,
        auditorStandIn: {
          instanceId: "antigravity_antigravity_alpha",
          model: "gemini-4-neon",
        },
      });
      assert.isFalse(
        yield* WakeGuard.verifyWakeAttempt(
          sql,
          followUp.projection,
          followUp.threadId,
          followUp.runId,
          followUp.turn,
          STAND_IN,
        ),
      );

      const switchedAttempt = makeFixture({
        instanceId: "antigravity_antigravity_alpha",
        driver: "antigravity",
        model: "gemini-4-neon",
        priorCodexAttempt: true,
      });
      assert.isFalse(
        yield* WakeGuard.verifyWakeAttempt(
          sql,
          switchedAttempt.projection,
          switchedAttempt.threadId,
          switchedAttempt.runId,
          switchedAttempt.turn,
          STAND_IN,
        ),
      );

      const switchedProviderThread = makeFixture({
        instanceId: "antigravity_antigravity_alpha",
        driver: "antigravity",
        model: "gemini-4-neon",
        priorCodexProviderThread: true,
      });
      assert.isFalse(
        yield* WakeGuard.verifyWakeAttempt(
          sql,
          switchedProviderThread.projection,
          switchedProviderThread.threadId,
          switchedProviderThread.runId,
          switchedProviderThread.turn,
          STAND_IN,
        ),
      );

      // Even if a prior check passed, WakeAttemptGuard never accepts a stand-in with mismatched driver.
      const wrongDriver = makeFixture({
        instanceId: "antigravity_antigravity_alpha",
        driver: "codex",
        model: "gemini-4-neon",
      });
      assert.isFalse(
        yield* WakeGuard.verifyWakeAttempt(
          sql,
          wrongDriver.projection,
          wrongDriver.threadId,
          wrongDriver.runId,
          wrongDriver.turn,
          STAND_IN,
        ),
      );
      void FIRE;
    }).pipe(Effect.provide(SqlitePersistenceMemory)),
);
