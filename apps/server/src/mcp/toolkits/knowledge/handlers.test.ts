import { NodeServices } from "@effect/platform-node";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as KnowledgeBaseService from "../../../knowledge/KnowledgeBaseService.ts";
import { SettlementKnowledgeBaseConfig } from "../../../orchestration-v2/SettlementKnowledgeBase.ts";
import { DIRECTOR_WORKER_DENIED_TOOLS } from "../../directorWorkers.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { KnowledgeToolkit, KnowledgeToolkitHandlersLive } from "./index.ts";

const makeScope = (
  overrides?: Partial<McpInvocationContext.McpInvocationScope>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-test"),
  threadId: ThreadId.make("thread-worker-1"),
  providerSessionId: "session-worker-1",
  providerInstanceId: ProviderInstanceId.make("antigravity"),
  capabilities: new Set(),
  blockedGroups: new Set(["orchestration", "computer", "campaigns"]),
  issuedAt: 1_700_000_000_000,
  ...overrides,
});

const makeToolkitLayer = (
  kbDir: string,
  scopeOverrides?: Partial<McpInvocationContext.McpInvocationScope>,
) => {
  const kbLayer = KnowledgeBaseService.layer.pipe(
    Layer.provide(NodeServices.layer),
    Layer.provide(
      Layer.succeed(SettlementKnowledgeBaseConfig, {
        directory: kbDir,
        syncCommand: "",
      }),
    ),
  );
  const scopeLayer = Layer.succeed(
    McpInvocationContext.McpInvocationContext,
    makeScope(scopeOverrides),
  );
  return Layer.mergeAll(kbLayer, scopeLayer).pipe(
    Layer.provideMerge(
      KnowledgeToolkitHandlersLive.pipe(Layer.provide(kbLayer), Layer.provide(scopeLayer)),
    ),
  );
};

const handleTool = (
  name: "kb_search" | "kb_read" | "kb_list",
  params: Record<string, unknown>,
  kbDir: string,
  scopeOverrides?: Partial<McpInvocationContext.McpInvocationScope>,
) =>
  Effect.gen(function* () {
    const built = yield* KnowledgeToolkit;
    return yield* built
      .handle(name, params as never)
      .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption));
  }).pipe(Effect.provide(makeToolkitLayer(kbDir, scopeOverrides)));

it.layer(NodeServices.layer)("KnowledgeToolkit handlers", (it) => {
  it.effect("allows Director, department owners, and Director workers read-only KB access", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const kbDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-kb-mcp-test-" });
      yield* fs.makeDirectory(path.join(kbDir, "playbooks"), { recursive: true });
      yield* fs.writeFileString(
        path.join(kbDir, "playbooks/deploy.md"),
        "# Deploy Playbook\n\nAlways verify health checks after release.",
      );

      // Confirm directorWorkers denylist does NOT block kb_* tools.
      const denied: ReadonlyArray<string> = DIRECTOR_WORKER_DENIED_TOOLS;
      assert.isFalse(denied.includes("kb_search"));
      assert.isFalse(denied.includes("kb_read"));
      assert.isFalse(denied.includes("kb_list"));

      // Even a Director worker with orchestration switched off can list, search, and read.
      const listRes = yield* handleTool("kb_list", { prefix: "playbooks" }, kbDir);
      assert.isFalse(listRes.isFailure);
      assert.deepEqual(
        (
          listRes.result as { readonly entries: ReadonlyArray<{ readonly path: string }> }
        ).entries.map((e) => e.path),
        ["playbooks/deploy.md"],
      );

      const searchRes = yield* handleTool("kb_search", { query: "health checks" }, kbDir);
      assert.isFalse(searchRes.isFailure);
      const hits = (
        searchRes.result as {
          readonly hits: ReadonlyArray<{ readonly path: string; readonly title: string }>;
        }
      ).hits;
      assert.equal(hits.length, 1);
      assert.equal(hits[0]?.path, "playbooks/deploy.md");
      assert.equal(hits[0]?.title, "Deploy Playbook");

      const readRes = yield* handleTool(
        "kb_read",
        { path: "playbooks/deploy.md", maxChars: 100 },
        kbDir,
        { capabilities: new Set(["orchestration"]), blockedGroups: new Set() },
      );
      assert.isFalse(readRes.isFailure);
      const doc = readRes.result as {
        readonly path: string;
        readonly content: string;
        readonly truncated: boolean;
      };
      assert.equal(doc.path, "playbooks/deploy.md");
      assert.isTrue(doc.content.includes("Deploy Playbook"));
      assert.equal(doc.truncated, false);

      // Traversal error maps cleanly to OrchestratorMcpFailure with invalid_request.
      const badRead = yield* handleTool("kb_read", { path: "../secret.md" }, kbDir);
      assert.isTrue(badRead.isFailure);
      assert.equal((badRead.result as { readonly code: string }).code, "invalid_request");
    }),
  );
});
