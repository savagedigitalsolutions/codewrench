import { assert, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthStandardClientScopes,
  CommandId,
  MessageId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type OrchestrationV2Command,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { ThreadManagementService } from "./orchestration-v2/ThreadManagementService.ts";
import { OrchestrationEventStore } from "./persistence/Services/OrchestrationEventStore.ts";
import * as TestClock from "effect/testing/TestClock";
import * as KeyValueStore from "effect/unstable/persistence/KeyValueStore";
import * as ProviderQuotaStore from "./provider/ProviderQuotaStore.ts";

import {
  clientLaunchInput,
  hasCompatibleOrchestrationProtocol,
  releaseQuotaAfterResetCredit,
  resolveAvailableEditorsForConfig,
  shouldUseBoundedThreadSnapshot,
  stampClientCommand,
  subscribeOrchestrationV2Thread,
} from "./ws.ts";

it("accepts only the current orchestration protocol before websocket RPC setup", () => {
  assert.isTrue(
    hasCompatibleOrchestrationProtocol(
      new URL(`https://host.test/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}`),
    ),
  );
  assert.isFalse(hasCompatibleOrchestrationProtocol(new URL("https://host.test/ws")));
  assert.isFalse(
    hasCompatibleOrchestrationProtocol(
      new URL(`https://host.test/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION - 1}`),
    ),
  );
});

const OWNER = { subject: "desktop", scopes: [...AuthStandardClientScopes, AuthAccessWriteScope] };
const LINKED_ACCOUNT = { subject: "cloud-connect:relay", scopes: AuthStandardClientScopes };
const GUEST = { subject: "one-time-token", scopes: AuthStandardClientScopes };
const STAMPED_COMMANDS = (["message.dispatch", "queued-run.edit", "promote"] as const).map(
  (kind): OrchestrationV2Command => {
    const base = { commandId: CommandId.make("command"), threadId: ThreadId.make("thread") };
    const runId = RunId.make("run-queued");
    if (kind === "queued-run.edit") return { ...base, type: kind, runId, text: "Changed" };
    if (kind === "promote")
      return {
        ...base,
        type: "queued-message.promote-to-steer",
        queuedRunId: runId,
        targetRunId: RunId.make("run-active"),
      };
    return {
      ...base,
      type: kind,
      messageId: MessageId.make("message"),
      text: "Tidy my downloads",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    };
  },
);

it.each(STAMPED_COMMANDS)("marks the owner's own $type, and never a paired guest's", (command) => {
  for (const session of [OWNER, LINKED_ACCOUNT])
    assert.propertyVal(stampClientCommand(session, command), "ownerSession", true);
  assert.notProperty(stampClientCommand(GUEST, command), "ownerSession");
  // The schema drops a mark a client writes itself; one that got past it is taken off here.
  const forged = Object.assign({}, command, { ownerSession: true });
  assert.notProperty(stampClientCommand(GUEST, forged), "ownerSession");
});

it("marks a thread the owner launches, and never one a paired guest launches", () => {
  const input = {
    commandId: CommandId.make("command"),
    projectId: ProjectId.make("project"),
    title: "Tidy up",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: { type: "root" },
    initialMessage: { text: "Tidy my downloads", attachments: [] },
  } as const;
  assert.propertyVal(clientLaunchInput(OWNER, input), "ownerSession", true);
  assert.notProperty(clientLaunchInput(GUEST, input), "ownerSession");
  const forged = { ...input, ownerSession: true };
  assert.notProperty(clientLaunchInput(GUEST, forged), "ownerSession");
});

it("keeps full thread snapshot fallback unless the client opts into bounded history", () => {
  assert.isFalse(shouldUseBoundedThreadSnapshot({}));
  assert.isFalse(shouldUseBoundedThreadSnapshot({ acceptBoundedSnapshot: false }));
  assert.isTrue(shouldUseBoundedThreadSnapshot({ acceptBoundedSnapshot: true }));
});

it.effect("resumes a current session directly into live events with its completion marker", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:current");
    const stream = yield* subscribeOrchestrationV2Thread({
      threadId,
      afterSequence: 42,
      requestCompletionMarker: true,
    }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadManagementService)({
            ensureLegacyTranscript: () => Effect.void,
            streamStoredEventsFrom: (input) => {
              assert.deepEqual(input, { threadId, afterSequence: 42 });
              return Stream.empty;
            },
          }),
          Layer.mock(OrchestrationEventStore)({
            latestAgentSequence: () => Effect.succeed(42),
            getAgentReplayStats: () => Effect.die("unexpected replay stats read"),
            readAgentEvents: () => Stream.die("unexpected replay read"),
          }),
        ),
      ),
    );
    assert.deepEqual(Array.from(yield* Stream.runCollect(stream)), [{ kind: "synchronized" }]);
  }),
);

it.effect("does not block server config when editor discovery never resolves", () =>
  Effect.gen(function* () {
    const discoveryInterrupted = yield* Deferred.make<void>();
    const responseFiber = yield* resolveAvailableEditorsForConfig(
      Effect.never.pipe(
        Effect.onInterrupt(() => Deferred.succeed(discoveryInterrupted, undefined)),
      ),
    ).pipe(Effect.forkChild);

    yield* TestClock.adjust(Duration.seconds(5));

    const availableEditors = yield* Fiber.join(responseFiber);
    yield* Deferred.await(discoveryInterrupted);
    assert.deepEqual(availableEditors, []);
  }),
);

it.effect(
  "releases stored quota holds only when reset credit redemption reports reset or alreadyRedeemed",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claude-2");
      const exhaustedProvider = {
        instanceId,
        driver: "claudeAgent",
        usageLimits: {
          checkedAt: "1970-01-01T00:00:00.000Z",
          windows: [
            {
              id: "seven_day",
              label: "Weekly",
              usedPercent: 100,
              resetsAt: "1970-01-01T06:00:00.000Z",
            },
          ],
        },
        models: [{ slug: "claude-fable-5-2", name: "Fable", isCustom: false }],
      } as unknown as ServerProvider;
      const providerRegistry = { getProviders: Effect.succeed([exhaustedProvider]) };

      for (const outcome of ["noCredit", "nothingToReset"] as const) {
        yield* Effect.gen(function* () {
          const quota = yield* ProviderQuotaStore.ProviderQuotaStore;
          yield* quota.record(instanceId, "1970-01-01T06:00:00.000Z", exhaustedProvider);
          yield* TestClock.adjust("5 seconds");
          const result = yield* releaseQuotaAfterResetCredit({
            instanceId,
            outcome,
            providerRegistry,
          });
          assert.deepEqual(result, { outcome });
          assert.isTrue((yield* quota.inspect(exhaustedProvider)).blocked);
        }).pipe(
          Effect.provide(ProviderQuotaStore.layer.pipe(Layer.provide(KeyValueStore.layerMemory))),
        );
      }

      for (const outcome of ["reset", "alreadyRedeemed"] as const) {
        yield* Effect.gen(function* () {
          const quota = yield* ProviderQuotaStore.ProviderQuotaStore;
          yield* quota.record(instanceId, "1970-01-01T06:00:00.000Z", exhaustedProvider);
          yield* TestClock.adjust("5 seconds");
          const result = yield* releaseQuotaAfterResetCredit({
            instanceId,
            outcome,
            providerRegistry,
          });
          assert.deepEqual(result, { outcome });
          assert.isFalse((yield* quota.inspect(exhaustedProvider)).blocked);
          assert.isTrue(yield* quota.hasEarlyClear(exhaustedProvider));
        }).pipe(
          Effect.provide(ProviderQuotaStore.layer.pipe(Layer.provide(KeyValueStore.layerMemory))),
        );
      }
    }),
);
