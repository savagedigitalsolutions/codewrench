import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as Path from "effect/Path";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import type { OrchestrationV2AppThread } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ProcessRunner from "../processRunner.ts";

export class SettlementKnowledgeBaseError extends Schema.TaggedError<SettlementKnowledgeBaseError>()(
  "SettlementKnowledgeBaseError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not save the settled thread knowledge-base reference.";
  }
}

export class SettlementKnowledgeBaseConfig extends Context.Reference<{
  readonly directory: string;
  readonly syncCommand: string;
}>("t3/orchestration-v2/SettlementKnowledgeBaseConfig", {
  defaultValue: () => ({
    directory: process.env.KB_DIR ?? `${NodeOS.homedir()}/knowledge-base`,
    syncCommand:
      process.env.KB_SYNC_COMMAND ?? `${NodeOS.homedir()}/github/claude-config/scripts/kb-sync`,
  }),
}) {}

// File systems cap a name at 255 bytes. A delegated thread's ID nests its parent's, and each
// level of encoding grows it, so a long one is cut and closed with a hash of the whole ID.
const MAX_ENCODED_ID_LENGTH = 180;

export const referenceFileName = (threadId: string) => {
  const encoded = encodeURIComponent(threadId);
  if (encoded.length <= MAX_ENCODED_ID_LENGTH) return `codewrench-${encoded}.md`;
  const digest = NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 16);
  // Never end on half of a %XX escape.
  const head = encoded.slice(0, MAX_ENCODED_ID_LENGTH).replace(/%[0-9A-F]?$/i, "");
  return `codewrench-${head}-${digest}.md`;
};

type SettledThreadReference = Pick<
  OrchestrationV2AppThread,
  | "id"
  | "projectId"
  | "title"
  | "createdAt"
  | "updatedAt"
  | "settledAt"
  | "settledOverride"
  | "worktreePath"
  | "branch"
  | "linkedPullRequest"
  | "branchPullRequest"
  | "pullRequests"
>;

export class SettlementKnowledgeBase extends Context.Service<
  SettlementKnowledgeBase,
  {
    readonly save: (
      thread: SettledThreadReference,
    ) => Effect.Effect<void, SettlementKnowledgeBaseError>;
  }
>()("t3/orchestration-v2/SettlementKnowledgeBase") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const config = yield* SettlementKnowledgeBaseConfig;
  const save = Effect.fn("SettlementKnowledgeBase.save")(
    function* (thread: SettledThreadReference) {
      if (
        thread.settledOverride !== "settled" ||
        !config.directory ||
        !(yield* fs.exists(config.directory))
      )
        return;
      // Use the creation month and ID so reopening/settling updates the same reference.
      const relativePath = path.join(
        "sessions",
        DateTime.formatIso(thread.createdAt).slice(0, 7),
        referenceFileName(thread.id),
      );
      const target = path.join(config.directory, relativePath);
      const directory = path.join(
        config.directory,
        "sessions",
        DateTime.formatIso(thread.createdAt).slice(0, 7),
      );
      const urls = new Set(
        [
          thread.linkedPullRequest?.url,
          thread.branchPullRequest?.url,
          ...visibleThreadPullRequests(thread.pullRequests ?? []).map((pr) => pr.url),
        ].filter((url): url is string => Boolean(url)),
      );
      const content = [
        `# ${thread.title.replace(/[\r\n]/g, " ")}`,
        "",
        "Settled CodeWrench thread reference. Open this thread in CodeWrench for the full conversation and evidence.",
        "",
        `- Thread ID: ${thread.id}`,
        `- Project ID: ${thread.projectId}`,
        `- Created: ${DateTime.formatIso(thread.createdAt)}`,
        `- Settled: ${DateTime.formatIso(thread.settledAt ?? thread.updatedAt)}`,
        ...(thread.worktreePath ? [`- Workspace: ${thread.worktreePath}`] : []),
        ...(thread.branch ? [`- Branch: ${thread.branch}`] : []),
        ...[...urls].map((url) => `- Pull request: ${url}`),
        "",
      ].join("\n");
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const temporary = yield* fs.makeTempFileScoped({ directory, prefix: ".settlement-" });
          yield* fs.writeFileString(temporary, content);
          yield* fs.rename(temporary, target);
        }),
      );
      if (config.syncCommand && (yield* fs.exists(config.syncCommand))) {
        const result = yield* runner.run({
          command: config.syncCommand,
          args: [
            "commit-push",
            "-m",
            `session: settled CodeWrench thread ${thread.id}`,
            relativePath,
          ],
          env: { ...process.env, KB_DIR: config.directory },
          timeout: "45 seconds",
          maxOutputBytes: 16_384,
        });
        if (result.code !== 0 || result.timedOut) {
          return yield* new SettlementKnowledgeBaseError({
            cause: `kb-sync exited ${result.code}`,
          });
        }
      }
    },
    Effect.mapError((cause) => new SettlementKnowledgeBaseError({ cause })),
  );
  return SettlementKnowledgeBase.of({ save });
});

export const layer = Layer.effect(SettlementKnowledgeBase, make);
