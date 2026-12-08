import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { SettlementKnowledgeBaseConfig } from "../orchestration-v2/SettlementKnowledgeBase.ts";
import * as KnowledgeBaseService from "./KnowledgeBaseService.ts";

const makeLayer = (directory: string) =>
  KnowledgeBaseService.layer.pipe(
    Layer.provide(NodeServices.layer),
    Layer.provide(
      Layer.succeed(SettlementKnowledgeBaseConfig, {
        directory,
        syncCommand: "",
      }),
    ),
  );

const makeTempDirs = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-kb-test-" });
  const kbDir = path.join(root, "kb");
  const outsideDir = path.join(root, "outside");
  yield* fs.makeDirectory(kbDir, { recursive: true });
  yield* fs.makeDirectory(outsideDir, { recursive: true });
  return { root, kbDir, outsideDir, fs, path };
});

it.layer(NodeServices.layer)("KnowledgeBaseService", (it) => {
  it.effect("returns graceful empty results when KB directory does not exist", () =>
    Effect.gen(function* () {
      const { root, path } = yield* makeTempDirs;
      const missingDir = path.join(root, "does-not-exist");
      const kb = yield* KnowledgeBaseService.KnowledgeBaseService.pipe(
        Effect.provide(makeLayer(missingDir)),
      );
      assert.deepEqual(yield* kb.list(), []);
      assert.deepEqual(yield* kb.search({ query: "runbook" }), []);
      const readExit = yield* Effect.exit(kb.read({ path: "ops/runbook.md" }));
      assert.isTrue(Exit.isFailure(readExit));
    }),
  );

  it.effect(
    "lists .md and .txt files while skipping dotfiles, .git, node_modules, binary/other extensions, and >512KB files",
    () =>
      Effect.gen(function* () {
        const { kbDir, fs, path } = yield* makeTempDirs;
        yield* fs.makeDirectory(path.join(kbDir, "ops"), { recursive: true });
        yield* fs.makeDirectory(path.join(kbDir, "sales"), { recursive: true });
        yield* fs.makeDirectory(path.join(kbDir, ".git"), { recursive: true });
        yield* fs.makeDirectory(path.join(kbDir, ".hidden"), { recursive: true });
        yield* fs.makeDirectory(path.join(kbDir, "node_modules/pkg"), { recursive: true });

        yield* fs.writeFileString(path.join(kbDir, "README.md"), "# Home\nWelcome");
        yield* fs.writeFileString(path.join(kbDir, "ops/runbook.md"), "# Runbook\nRestart");
        yield* fs.writeFileString(path.join(kbDir, "ops/notes.txt"), "Plain text note");
        yield* fs.writeFileString(path.join(kbDir, "ops/config.json"), '{"ignored":true}');
        yield* fs.writeFileString(path.join(kbDir, "ops/huge.md"), "x".repeat(512 * 1024 + 10));
        yield* fs.writeFileString(path.join(kbDir, "sales/playbook.md"), "# Sales Playbook");
        yield* fs.writeFileString(path.join(kbDir, ".secret.md"), "# Secret");
        yield* fs.writeFileString(path.join(kbDir, ".git/HEAD.md"), "# Git");
        yield* fs.writeFileString(path.join(kbDir, ".hidden/internal.md"), "# Hidden");
        yield* fs.writeFileString(path.join(kbDir, "node_modules/pkg/README.md"), "# Dep");

        const kb = yield* KnowledgeBaseService.KnowledgeBaseService.pipe(
          Effect.provide(makeLayer(kbDir)),
        );

        const all = yield* kb.list();
        assert.deepEqual(
          all.map((entry) => entry.path),
          ["ops/notes.txt", "ops/runbook.md", "README.md", "sales/playbook.md"].toSorted((a, b) =>
            a.localeCompare(b),
          ),
        );
        for (const entry of all) {
          assert.isTrue(entry.sizeBytes > 0);
          assert.isTrue(Number.isFinite(Date.parse(entry.updatedAt)));
        }

        const opsOnly = yield* kb.list({ prefix: "ops" });
        assert.deepEqual(
          opsOnly.map((entry) => entry.path),
          ["ops/notes.txt", "ops/runbook.md"],
        );

        const limited = yield* kb.list({ limit: 2 });
        assert.equal(limited.length, 2);
      }),
  );

  it.effect(
    "ranks filename, heading, and body search matches and filters by prefix and limit",
    () =>
      Effect.gen(function* () {
        const { kbDir, fs, path } = yield* makeTempDirs;
        yield* fs.makeDirectory(path.join(kbDir, "finance"), { recursive: true });
        yield* fs.makeDirectory(path.join(kbDir, "ops"), { recursive: true });

        yield* fs.writeFileString(
          path.join(kbDir, "ops/incident-response.md"),
          "# Incident Response\n\nFollow the escalation checklist immediately when an outage hits.",
        );
        yield* fs.writeFileString(
          path.join(kbDir, "ops/general.md"),
          "# General Notes\n\n## Incident Response\n\nSee the checklist.",
        );
        yield* fs.writeFileString(
          path.join(kbDir, "ops/archive.txt"),
          "Random log mentioning incident response once in passing.",
        );
        yield* fs.writeFileString(
          path.join(kbDir, "finance/budget.md"),
          "# Budget\n\nNo incident mention here except emergency response.",
        );

        const kb = yield* KnowledgeBaseService.KnowledgeBaseService.pipe(
          Effect.provide(makeLayer(kbDir)),
        );

        const hits = yield* kb.search({ query: "incident response" });
        assert.equal(hits.length, 4);
        assert.equal(hits[0]?.path, "ops/incident-response.md");
        assert.equal(hits[0]?.title, "Incident Response");
        assert.isTrue((hits[0]?.score ?? 0) > (hits[1]?.score ?? 0));
        assert.equal(hits[1]?.path, "ops/general.md");
        assert.isTrue((hits[1]?.score ?? 0) > (hits[2]?.score ?? 0));
        assert.equal(hits[2]?.path, "ops/archive.txt");
        assert.equal(hits[2]?.title, "archive");
        assert.isTrue(hits[0]!.snippet.toLowerCase().includes("incident response"));

        const scoped = yield* kb.search({ query: "response", prefix: "finance" });
        assert.deepEqual(
          scoped.map((hit) => hit.path),
          ["finance/budget.md"],
        );

        const capped = yield* kb.search({ query: "response", limit: 2 });
        assert.equal(capped.length, 2);

        const blank = yield* kb.search({ query: "   " });
        assert.deepEqual(blank, []);
      }),
  );

  it.effect("reads files with default truncation, capped maxChars, and exact sizeBytes", () =>
    Effect.gen(function* () {
      const { kbDir, fs, path } = yield* makeTempDirs;
      const longBody = `${"a".repeat(20_000)}${"b".repeat(60_000)}`;
      yield* fs.writeFileString(path.join(kbDir, "short.md"), "# Short\nHello");
      yield* fs.writeFileString(path.join(kbDir, "long.md"), longBody);

      const kb = yield* KnowledgeBaseService.KnowledgeBaseService.pipe(
        Effect.provide(makeLayer(kbDir)),
      );

      const shortDoc = yield* kb.read({ path: "short.md" });
      assert.deepEqual(shortDoc, {
        path: "short.md",
        content: "# Short\nHello",
        truncated: false,
        sizeBytes: Buffer.byteLength("# Short\nHello"),
      });

      const defaultTruncated = yield* kb.read({ path: "long.md" });
      assert.equal(defaultTruncated.content.length, 16_000);
      assert.equal(defaultTruncated.truncated, true);
      assert.equal(defaultTruncated.sizeBytes, Buffer.byteLength(longBody));

      const cappedMax = yield* kb.read({ path: "long.md", maxChars: 100_000 });
      assert.equal(cappedMax.content.length, 64_000);
      assert.equal(cappedMax.truncated, true);
    }),
  );

  it.effect("blocks path traversal, disallowed extensions, and symlinks escaping KB_DIR", () =>
    Effect.gen(function* () {
      const { kbDir, outsideDir, fs, path } = yield* makeTempDirs;
      yield* fs.writeFileString(path.join(outsideDir, "secret.md"), "# Secret outside KB");
      yield* fs.writeFileString(path.join(kbDir, "safe.md"), "# Safe\nInside KB");
      yield* fs.makeDirectory(path.join(kbDir, "nested"), { recursive: true });
      yield* fs.symlink(path.join(outsideDir, "secret.md"), path.join(kbDir, "escape.md"));
      yield* fs.symlink(outsideDir, path.join(kbDir, "escape-dir"));
      // Symlink loop inside KB should not hang traversal.
      yield* fs.symlink(kbDir, path.join(kbDir, "nested/loop"));

      const kb = yield* KnowledgeBaseService.KnowledgeBaseService.pipe(
        Effect.provide(makeLayer(kbDir)),
      );

      const listed = yield* kb.list();
      assert.deepEqual(
        listed.map((entry) => entry.path),
        ["safe.md"],
      );

      const searched = yield* kb.search({ query: "Secret" });
      assert.deepEqual(searched, []);

      for (const badPath of [
        "../outside/secret.md",
        "/etc/passwd",
        "escape.md",
        "escape-dir/secret.md",
        ".git/config.md",
        "node_modules/pkg/README.md",
        "safe.json",
        "safe.md\0.txt",
        "",
      ]) {
        const exit = yield* Effect.exit(kb.read({ path: badPath }));
        assert.isTrue(Exit.isFailure(exit), `Expected failure for path: ${badPath}`);
      }

      const badPrefixExit = yield* Effect.exit(kb.list({ prefix: "../outside" }));
      assert.isTrue(Exit.isFailure(badPrefixExit));
    }),
  );
});
