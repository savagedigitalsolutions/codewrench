import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ProcessRunner from "../processRunner.ts";
import * as KnowledgeBase from "./SettlementKnowledgeBase.ts";

const thread: Parameters<KnowledgeBase.SettlementKnowledgeBase["Service"]["save"]>[0] = {
  id: ThreadId.make("thread-123"),
  projectId: ProjectId.make("portal"),
  title: "Applicant approval",
  createdAt: DateTime.makeUnsafe("2026-10-22T12:00:00Z"),
  updatedAt: DateTime.makeUnsafe("2026-10-24T12:00:00Z"),
  settledAt: DateTime.makeUnsafe("2026-10-24T12:00:00Z"),
  settledOverride: "settled",
  branch: "fix/applicants",
  worktreePath: "/workspace/portal",
};

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const directory = path.join(root, "kb");
  yield* fs.makeDirectory(directory);
  const outcome = { code: 0 };
  const calls: ProcessRunner.ProcessRunInput[] = [];
  const syncCommand = path.join(directory, "kb-sync");
  yield* fs.writeFileString(syncCommand, "test executable placeholder");
  const layer = KnowledgeBase.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(KnowledgeBase.SettlementKnowledgeBaseConfig, { directory, syncCommand }),
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.sync(() => {
              calls.push(input);
              return {
                code: ChildProcessSpawner.ExitCode(outcome.code),
                stdout: "",
                stderr: "",
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        }),
      ),
    ),
  );
  return {
    fs,
    directory,
    calls,
    layer,
    outcome,
    target: path.join(directory, "sessions/2026-10/codewrench-thread-123.md"),
  };
});

describe("settlement knowledge-base reference", () => {
  it.effect("writes and syncs one stable reference across settlements", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        yield* Effect.gen(function* () {
          const kb = yield* KnowledgeBase.SettlementKnowledgeBase;
          yield* kb.save(thread);
          expect(yield* fixture.fs.readFileString(fixture.target)).toContain(
            "Thread ID: thread-123",
          );
          yield* kb.save({
            ...thread,
            title: "Approval deployed",
            settledAt: DateTime.makeUnsafe("2026-11-01T12:00:00Z"),
          });
          const content = yield* fixture.fs.readFileString(fixture.target);
          expect(content).toContain("# Approval deployed");
          expect(content).toContain("2026-11-01");
          expect(
            yield* fixture.fs.readDirectory(
              (yield* Path.Path).join(fixture.directory, "sessions/2026-10"),
            ),
          ).toEqual(["codewrench-thread-123.md"]);
          expect(fixture.calls).toHaveLength(2);
          expect(fixture.calls[0]?.args).toEqual([
            "commit-push",
            "-m",
            "session: settled CodeWrench thread thread-123",
            "sessions/2026-10/codewrench-thread-123.md",
          ]);
          expect(fixture.calls[0]?.env?.KB_DIR).toBe(fixture.directory);
        }).pipe(Effect.provide(fixture.layer));
      }),
    ).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
  );

  it.effect("keeps the local reference and reports a sync failure", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        fixture.outcome.code = 6;
        yield* Effect.gen(function* () {
          const kb = yield* KnowledgeBase.SettlementKnowledgeBase;
          const result = yield* Effect.result(kb.save(thread));
          expect(result._tag).toBe("Failure");
          expect(yield* fixture.fs.readFileString(fixture.target)).toContain("Applicant approval");
          fixture.outcome.code = 0;
          yield* kb.save(thread);
          expect(fixture.calls).toHaveLength(2);
        }).pipe(Effect.provide(fixture.layer));
      }),
    ).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
  );

  it.effect("saves a thread whose ID is too long for a file name", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        const longId = ThreadId.make(
          `thread:provider:claudeAgent:native-thread:${"provider-thread%3Aprovider%3A".repeat(12)}end`,
        );
        const otherId = ThreadId.make(`${longId}-2`);
        yield* Effect.gen(function* () {
          const kb = yield* KnowledgeBase.SettlementKnowledgeBase;
          yield* kb.save({ ...thread, id: longId });
          yield* kb.save({ ...thread, id: longId, title: "Settled again" });
          yield* kb.save({ ...thread, id: otherId });
          const names = yield* fixture.fs.readDirectory(
            (yield* Path.Path).join(fixture.directory, "sessions/2026-10"),
          );
          expect(names.toSorted()).toEqual(
            [
              KnowledgeBase.referenceFileName(longId),
              KnowledgeBase.referenceFileName(otherId),
            ].toSorted(),
          );
          for (const name of names) expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
          expect(
            yield* fixture.fs.readFileString(
              (yield* Path.Path).join(
                fixture.directory,
                "sessions/2026-10",
                KnowledgeBase.referenceFileName(longId),
              ),
            ),
          ).toContain(`Thread ID: ${longId}`);
        }).pipe(Effect.provide(fixture.layer));
      }),
    ).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
  );

  it("keeps the short names it already wrote", () => {
    expect(KnowledgeBase.referenceFileName("thread-123")).toBe("codewrench-thread-123.md");
    expect(KnowledgeBase.referenceFileName(`a%${"b".repeat(400)}`)).not.toMatch(/%[0-9A-F]?-/i);
  });

  it.effect("does not export a re-engaged thread", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        yield* Effect.gen(function* () {
          const kb = yield* KnowledgeBase.SettlementKnowledgeBase;
          yield* kb.save({ ...thread, settledOverride: "active" });
          expect(yield* fixture.fs.exists(fixture.target)).toBe(false);
          expect(fixture.calls).toHaveLength(0);
        }).pipe(Effect.provide(fixture.layer));
      }),
    ).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
  );

  it.effect("does not create a knowledge base on hosts without one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* setup;
        yield* fixture.fs.remove(fixture.directory, { recursive: true });
        yield* Effect.gen(function* () {
          const kb = yield* KnowledgeBase.SettlementKnowledgeBase;
          yield* kb.save(thread);
          expect(yield* fixture.fs.exists(fixture.directory)).toBe(false);
          expect(fixture.calls).toHaveLength(0);
        }).pipe(Effect.provide(fixture.layer));
      }),
    ).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
  );
});
