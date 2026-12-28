import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import type { ProviderAdapterV2Shape } from "./ProviderAdapter.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { makeOrchestratorV2ReplayLayerWithRegistry } from "./testkit/ProviderReplayHarness.ts";

const disabledInstanceId = ProviderInstanceId.make("claudeAgent");
const enabledInstanceId = ProviderInstanceId.make("claude-2");
const disabledSelection = { instanceId: disabledInstanceId, model: "claude-sonnet-5-5" };
const enabledSelection = { instanceId: enabledInstanceId, model: "claude-sonnet-5-5" };

const makeAdapter = (instanceId: ProviderInstanceId): ProviderAdapterV2Shape =>
  ({
    instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("Provider session must not be opened during dispatch test"),
  }) as ProviderAdapterV2Shape;

const makeSnapshot = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly status: ServerProvider["status"];
}): ServerProvider => ({
  instanceId: input.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: input.displayName,
  enabled: input.enabled,
  installed: true,
  version: "1.0.0",
  status: input.status,
  auth: { status: input.enabled ? "authenticated" : "unknown" },
  checkedAt: IsoDateTime.make("2026-12-20T10:00:00.000Z"),
  slashCommands: [],
  skills: [],
  models: [
    {
      slug: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5",
      isCustom: false,
      capabilities: null,
    },
  ],
});

const makeTestLayer = (options?: { readonly viaSettingsOnly?: boolean }) => {
  const database = SqlitePersistenceMemory;
  const adapters = ProviderAdapterRegistry.makeLayer([
    makeAdapter(disabledInstanceId),
    makeAdapter(enabledInstanceId),
  ]);
  const base = makeOrchestratorV2ReplayLayerWithRegistry(
    { name: "disabled-provider-guard" },
    adapters,
    { databaseLayer: database, runEffectWorker: false },
  );
  const providerSupportLayer = options?.viaSettingsOnly
    ? ServerSettingsService.layerTest({
        providerInstances: {
          [disabledInstanceId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            displayName: "Claude",
            enabled: false,
            config: {},
          },
          [enabledInstanceId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            displayName: "Claude 2",
            enabled: true,
            config: {},
          },
        },
      })
    : Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([
          makeSnapshot({
            instanceId: disabledInstanceId,
            displayName: "Claude",
            enabled: false,
            status: "disabled",
          }),
          makeSnapshot({
            instanceId: enabledInstanceId,
            displayName: "Claude 2",
            enabled: true,
            status: "ready",
          }),
        ]),
      });

  return Layer.mergeAll(
    database,
    ProjectionStore.layer.pipe(Layer.provide(database)),
    base,
    providerSupportLayer,
  );
};

const seedFailedThread = (threadId: ThreadId, runId: RunId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("disabled-provider-project"),
      title: "Disabled provider thread",
      modelSelection: disabledSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* store.apply({
      id: EventId.make(`run-created:${runId}`),
      type: "run.created",
      threadId,
      occurredAt: now,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: disabledInstanceId,
        modelSelection: disabledSelection,
        providerThreadId: null,
        rootNodeId: null,
        activeAttemptId: null,
        userMessageId: MessageId.make(`msg:${runId}`),
        status: "failed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
  });

it.effect(
  "rejects manual continuation on a disabled provider and succeeds when switched to an enabled provider",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("disabled-continue");
      const failedRunId = RunId.make("failed-run-1");
      yield* seedFailedThread(threadId, failedRunId);

      const blocked = yield* Effect.flip(
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("continue-disabled"),
          threadId,
          messageId: MessageId.make("continue-msg-1"),
          text: "Continue where you left off.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          manualContinuationOfRunId: failedRunId,
          createdBy: "user",
          creationSource: "web",
        }),
      );
      const blockedMessage = blocked.message;
      assert.include(blockedMessage, "claudeAgent");
      assert.isTrue(blockedMessage.startsWith("Provider disabled. Switch providers"));
      assert.include(blockedMessage, "CodeWrench settings");

      const afterBlocked = yield* store.getThreadProjection(threadId);
      assert.strictEqual(afterBlocked?.runs.length, 1);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("continue-enabled"),
        threadId,
        messageId: MessageId.make("continue-msg-2"),
        text: "Continue where you left off.",
        attachments: [],
        modelSelection: enabledSelection,
        dispatchMode: { type: "start_immediately" },
        manualContinuationOfRunId: failedRunId,
        createdBy: "user",
        creationSource: "web",
      });

      const afterSwitched = yield* store.getThreadProjection(threadId);
      assert.strictEqual(afterSwitched?.runs.length, 2);
      assert.strictEqual(afterSwitched?.runs[1]?.providerInstanceId, enabledInstanceId);
      assert.strictEqual(afterSwitched?.thread.modelSelection.instanceId, enabledInstanceId);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "allows an unpinned Auto follow-up to leave a disabled thread provider for an enabled selection",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("disabled-auto-followup");
      const failedRunId = RunId.make("failed-run-auto");
      yield* seedFailedThread(threadId, failedRunId);

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("auto-followup-enabled"),
        threadId,
        messageId: MessageId.make("auto-msg-1"),
        text: "Pick up on Claude 2",
        attachments: [],
        modelSelection: enabledSelection,
        modelPinned: false,
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });

      const projection = yield* store.getThreadProjection(threadId);
      assert.strictEqual(projection?.runs.length, 2);
      assert.strictEqual(projection?.runs[1]?.providerInstanceId, enabledInstanceId);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "falls back to ServerSettings providerInstances.enabled when ProviderRegistry is absent",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("disabled-via-settings");
      const failedRunId = RunId.make("failed-run-settings");
      yield* seedFailedThread(threadId, failedRunId);

      const exit = yield* Effect.exit(
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("continue-disabled-settings"),
          threadId,
          messageId: MessageId.make("continue-settings-msg"),
          text: "Continue where you left off.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          manualContinuationOfRunId: failedRunId,
          createdBy: "user",
          creationSource: "web",
        }),
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "Provider disabled.");
    }).pipe(Effect.provide(makeTestLayer({ viaSettingsOnly: true }))),
);

it.effect("rechecks the provider when a prepared turn is released", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("disabled-between-prepare-and-release");
    yield* seedFailedThread(threadId, RunId.make("failed-before-prepare"));
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("prepare-turn"),
      threadId,
      messageId: MessageId.make("prepare-msg"),
      text: "Prepare the workspace",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      modelSelection: enabledSelection,
      createdBy: "user",
      creationSource: "web",
    });
    const prepared = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
    assert.equal(prepared.status, "preparing");
    const release = (id: string) =>
      orchestrator.dispatch({
        type: "prepared-run.release",
        commandId: CommandId.make(id),
        threadId,
        runId: prepared.id,
      });
    const blocked = yield* Effect.flip(
      release("disabled-release").pipe(
        Effect.provide(
          ServerSettingsService.layerTest({
            providerInstances: {
              [enabledInstanceId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: false,
                config: {},
              },
            },
          }),
        ),
      ),
    );
    assert.include(blocked.message, "Provider disabled.");
    assert.equal((yield* orchestrator.getThreadProjection(threadId)).runs[1]?.status, "preparing");
    yield* release("enabled-release");
    assert.equal((yield* orchestrator.getThreadProjection(threadId)).runs[1]?.status, "starting");
  }).pipe(Effect.provide(makeTestLayer())),
);
