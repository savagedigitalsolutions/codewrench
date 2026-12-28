import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { ACP_REGISTRY_PROVIDER } from "../Adapters/AcpRegistryAdapterV2.ts";
import { AcpRegistryOrchestratorReplayHarness } from "../Adapters/AcpRegistryAdapterV2.testkit.ts";
import { makeReplayServerConfig as makeCodexReplayServerConfig } from "../Adapters/CodexAdapterV2.testkit.ts";
import { GROK_PROVIDER } from "../Adapters/GrokAdapterV2.ts";
import { GrokOrchestratorReplayHarness } from "../Adapters/GrokAdapterV2.testkit.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "../ProviderContinuationRequests.ts";
import {
  makeOrchestratorV2ReplayLayerWithRegistry,
  makeReplayServerConfig,
} from "./ProviderReplayHarness.ts";
import { checkpointWorkspace } from "./ReplayFixtureWorkspace.ts";

function listTmpEntriesWithPrefix(prefix: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const entries = yield* fs.readDirectory(NodeOS.tmpdir());
    return new Set(entries.filter((entry) => entry.startsWith(prefix)));
  });
}

describe("orchestration V2 replay harness temp directory cleanup", () => {
  it.live(
    "removes makeReplayServerConfig temp directories on normal exit and when a test throws",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        let normalBaseDir = "";
        yield* Effect.scoped(
          Effect.gen(function* () {
            const config = yield* makeReplayServerConfig("cleanup-normal");
            normalBaseDir = config.baseDir;
            assert.isTrue(yield* fs.exists(normalBaseDir));
            yield* fs.writeFileString(path.join(config.stateDir, "probe.txt"), "hello");
          }),
        );
        assert.isFalse(
          yield* fs.exists(normalBaseDir),
          `expected ${normalBaseDir} to be removed after normal scope exit`,
        );

        let thrownBaseDir = "";
        const exit = yield* Effect.exit(
          Effect.scoped(
            Effect.gen(function* () {
              const config = yield* makeReplayServerConfig("cleanup-throws");
              thrownBaseDir = config.baseDir;
              assert.isTrue(yield* fs.exists(thrownBaseDir));
              yield* fs.writeFileString(path.join(config.stateDir, "probe.txt"), "boom");
              return yield* Effect.sync(() => {
                throw new Error("simulated replay test throw");
              });
            }),
          ),
        );
        assert.isTrue(Exit.isFailure(exit));
        assert.isFalse(
          yield* fs.exists(thrownBaseDir),
          `expected ${thrownBaseDir} to be removed even when test throws`,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("removes Codex replay server config temp directories when a test throws", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let baseDir = "";
      const exit = yield* Effect.exit(
        Effect.scoped(
          Effect.gen(function* () {
            const config = yield* makeCodexReplayServerConfig("cleanup-codex-throws");
            baseDir = config.baseDir;
            assert.isTrue(yield* fs.exists(baseDir));
            return yield* Effect.fail("simulated codex replay failure");
          }),
        ),
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.isFalse(
        yield* fs.exists(baseDir),
        `expected ${baseDir} to be removed when Codex replay test fails`,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "removes replay harness layer temp directories even when the provided effect throws",
    () =>
      Effect.gen(function* () {
        const scenarioName = "cleanup-layer-throw-regression";
        const prefix = `t3-orchestration-v2-replay-${scenarioName}-`;
        const before = yield* listTmpEntriesWithPrefix(prefix);

        const layer = makeOrchestratorV2ReplayLayerWithRegistry(
          { name: scenarioName },
          ProviderAdapterRegistry.makeLayer([]),
        );

        const exit = yield* Effect.exit(
          Effect.sync(() => {
            throw new Error("simulated scenario body failure");
          }).pipe(Effect.provide(layer)),
        );

        assert.isTrue(Exit.isFailure(exit));
        const after = yield* listTmpEntriesWithPrefix(prefix);
        const leftover = [...after].filter((entry) => !before.has(entry));
        assert.deepStrictEqual(leftover, []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "removes ACP registry and Grok replay temp directories even when the provided effect throws",
    () =>
      Effect.gen(function* () {
        const acpScenario = "cleanup-acp-registry-throw";
        const grokScenario = "cleanup-grok-throw";
        const prefixes = [
          `t3-orchestration-v2-replay-acp-registry-${acpScenario}-`,
          `t3-orchestration-v2-acp-registry-replay-${acpScenario}-`,
          `t3-orchestration-v2-replay-grok-${grokScenario}-`,
          `t3-orchestration-v2-grok-replay-${grokScenario}-`,
        ];
        const before = new Map<string, ReadonlySet<string>>();
        for (const prefix of prefixes) {
          before.set(prefix, yield* listTmpEntriesWithPrefix(prefix));
        }

        const acpLayer = AcpRegistryOrchestratorReplayHarness.makeProviderAdapterRegistryLayer({
          provider: ACP_REGISTRY_PROVIDER,
          protocol: "acp.ndjson-jsonrpc",
          version: "1",
          scenario: acpScenario,
          entries: [],
        });
        const acpExit = yield* Effect.exit(
          Effect.sync(() => {
            throw new Error("simulated acp registry failure");
          }).pipe(Effect.provide(acpLayer)),
        );
        assert.isTrue(Exit.isFailure(acpExit));

        const grokLayer = GrokOrchestratorReplayHarness.makeProviderAdapterRegistryLayer({
          provider: GROK_PROVIDER,
          protocol: "acp.ndjson-jsonrpc",
          version: "1",
          scenario: grokScenario,
          entries: [],
        }).pipe(Layer.provide(ProviderContinuationRequests.layer));
        const grokExit = yield* Effect.exit(
          Effect.sync(() => {
            throw new Error("simulated grok failure");
          }).pipe(Effect.provide(grokLayer)),
        );
        assert.isTrue(Exit.isFailure(grokExit));

        for (const prefix of prefixes) {
          const previous = before.get(prefix)!;
          const after = yield* listTmpEntriesWithPrefix(prefix);
          const leftover = [...after].filter((entry) => !previous.has(entry));
          assert.deepStrictEqual(leftover, [], `expected zero leftover ${prefix}* directories`);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("removes checkpointWorkspace temp directories even when the test throws", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let workspaceDir = "";
      const exit = yield* Effect.exit(
        Effect.scoped(
          Effect.gen(function* () {
            workspaceDir = yield* checkpointWorkspace("cleanup-workspace-throw");
            assert.isTrue(yield* fs.exists(workspaceDir));
            return yield* Effect.sync(() => {
              throw new Error("simulated workspace test failure");
            });
          }),
        ),
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.isFalse(
        yield* fs.exists(workspaceDir),
        `expected ${workspaceDir} to be removed even when test throws`,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
