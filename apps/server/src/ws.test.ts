import { assert, it } from "@effect/vitest";
import {
  ORCHESTRATION_PROTOCOL_VERSION,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as KeyValueStore from "effect/unstable/persistence/KeyValueStore";
import * as ProviderQuotaStore from "./provider/ProviderQuotaStore.ts";

import {
  hasCompatibleOrchestrationProtocol,
  releaseQuotaAfterResetCredit,
  resolveAvailableEditorsForConfig,
  shouldUseBoundedThreadSnapshot,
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

it("keeps full thread snapshot fallback unless the client opts into bounded history", () => {
  assert.isFalse(shouldUseBoundedThreadSnapshot({}));
  assert.isFalse(shouldUseBoundedThreadSnapshot({ acceptBoundedSnapshot: false }));
  assert.isTrue(shouldUseBoundedThreadSnapshot({ acceptBoundedSnapshot: true }));
});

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
