import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/unstable/process";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as ServerConfig from "../../config.ts";
import type * as AcpSessionRuntime from "../../provider/acp/AcpSessionRuntime.ts";
import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import * as IdAllocator from "../IdAllocator.ts";
import { ProviderAdapterV2RuntimePolicy } from "../ProviderAdapter.ts";
import { NATIVE_SESSION_MISSING_CODE } from "../NativeSessionRecovery.ts";
import type { ShellGuardConfig } from "../../provider/ShellGuardService.ts";
import {
  antigravityContextWindow,
  antigravitySessionFailureFromAgentText,
  antigravitySessionFailureFromToolOutput,
  canReuseAntigravityContextUsage,
  makeAntigravityAcpAdapterFlavor,
  makeAntigravityAdapterV2,
} from "./AntigravityAdapterV2.ts";

const flavor = makeAntigravityAcpAdapterFlavor({
  instanceId: ProviderInstanceId.make("antigravity-test"),
  crypto: undefined as never,
  fileSystem: undefined as never,
  path: undefined as never,
  idAllocator: undefined as never,
  serverConfig: undefined as never,
  selfInvocation: undefined as never,
  makeRuntime: () => Effect.die("not spawned in this test"),
  withProcess: (_stop, task) => task,
  defaultModel: Effect.succeed(undefined),
});

function permissionRequest(
  toolCallId: string,
  options: ReadonlyArray<EffectAcpSchema.PermissionOption>,
): EffectAcpSchema.RequestPermissionRequest {
  return {
    sessionId: "session-1",
    options,
    toolCall: { toolCallId, title: "Which branch?" },
  };
}

describe("AntigravityAdapterV2 flavor", () => {
  it("treats a lost checkpoint reply as a session that cannot continue", () => {
    const failure = antigravitySessionFailureFromAgentText(
      "Agent execution error: could not find doneCh for checkpoint\n",
    );
    assert.equal(failure?.code, NATIVE_SESSION_MISSING_CODE);
    assert.include(failure?.message ?? "", "could not find doneCh for checkpoint");
    assert.strictEqual(
      flavor.sessionFailureReply?.classify,
      antigravitySessionFailureFromAgentText,
    );
    assert.isTrue(
      (flavor.sessionFailureReply?.prefixes ?? []).some((prefix) =>
        "Agent execution error: could not find doneCh for checkpoint".startsWith(prefix),
      ),
    );
    // Other execution errors and ordinary replies that mention the error stay replies.
    assert.isUndefined(
      antigravitySessionFailureFromAgentText("Agent execution error: quota exceeded"),
    );
    // A context overflow is left to compaction, which keeps the native session.
    assert.isUndefined(
      antigravitySessionFailureFromAgentText("Agent execution error: prompt is too long"),
    );
    assert.isUndefined(
      antigravitySessionFailureFromAgentText(
        "The log said: Agent execution error: could not find doneCh for checkpoint",
      ),
    );
    assert.isUndefined(
      antigravitySessionFailureFromAgentText(
        "Agent execution error: could not find doneCh for checkpoint is what Antigravity emits when a session corrupts.",
      ),
    );
  });

  it("treats standalone lost-connection replies as a lost native session without misclassifying prose", () => {
    const keepaliveFailure = antigravitySessionFailureFromAgentText(
      "Agent connection was lost and could not be re-established: Failed to rebuild agent: sent 1011 (internal error) keepalive ping timeout; no close frame received",
    );
    assert.equal(keepaliveFailure?.class, "provider_error");
    assert.equal(keepaliveFailure?.code, NATIVE_SESSION_MISSING_CODE);
    assert.include(
      keepaliveFailure?.message ?? "",
      "Failed to rebuild agent: sent 1011 (internal error) keepalive ping timeout",
    );

    const closeFailure = antigravitySessionFailureFromAgentText(
      "Agent connection was lost and could not be re-established: Failed to rebuild agent: received 1000 (OK); then sent 1000 (OK)\n",
    );
    assert.equal(closeFailure?.code, NATIVE_SESSION_MISSING_CODE);
    assert.isTrue(
      (flavor.sessionFailureReply?.prefixes ?? []).some((prefix) =>
        "Agent connection was lost and could not be re-established: Failed to rebuild agent: received 1000 (OK); then sent 1000 (OK)".startsWith(
          prefix,
        ),
      ),
    );

    // Ordinary prose quoting, discussing, or continuing past the phrase must stay a normal reply.
    assert.isUndefined(
      antigravitySessionFailureFromAgentText(
        "The log said: Agent connection was lost and could not be re-established: Failed to rebuild agent: sent 1011",
      ),
    );
    assert.isUndefined(
      antigravitySessionFailureFromAgentText(
        "Agent connection was lost and could not be re-established: Failed to rebuild agent: sent 1011\n\nHere is how to recover.",
      ),
    );
    assert.isUndefined(
      antigravitySessionFailureFromAgentText(
        "Agent connection was lost and could not be re-established is emitted when agy_acp_server drops its websocket.",
      ),
    );
    assert.isUndefined(
      antigravitySessionFailureFromAgentText(
        "Agent connection was lost and could not be re-established:   ",
      ),
    );
  });

  it("extracts AcpRequestError code and errorMessage on failed prompts", () => {
    const rpcError = new EffectAcpErrors.AcpRequestError({
      code: -32603,
      errorMessage: "Session transport closed after keepalive timeout",
      method: "session/prompt",
    });
    const failure = flavor.promptFailure?.(rpcError);
    assert.equal(failure?.class, "provider_error");
    assert.equal(failure?.code, "-32603");
    assert.equal(failure?.message, "Session transport closed after keepalive timeout");

    const fallback = flavor.promptFailure?.(new Error("internal defect"));
    assert.equal(fallback?.class, "provider_error");
    assert.isNull(fallback?.code);
    assert.equal(fallback?.message, "Provider turn failed.");
  });

  it("treats a failed-tool doneCh executor termination as a lost native session", () => {
    const failure = antigravitySessionFailureFromToolOutput(
      'Agent execution terminated due to error. ("agent executor error: could not find doneCh for checkpoint")\n',
    );
    assert.equal(failure?.code, NATIVE_SESSION_MISSING_CODE);
    assert.include(failure?.message ?? "", "could not find doneCh for checkpoint");
    assert.strictEqual(
      flavor.sessionFailureReply?.classifyFailedToolOutput,
      antigravitySessionFailureFromToolOutput,
    );
    assert.isUndefined(antigravitySessionFailureFromToolOutput("Command exited with status 1"));
    assert.isUndefined(
      antigravitySessionFailureFromToolOutput(
        'Note: Agent execution terminated due to error. ("agent executor error: could not find doneCh for checkpoint")',
      ),
    );
  });

  it("marks completed subagent tool calls completed with extracted result and meaningful title/prompt", () => {
    const single = flavor.extractSubagentUpdate?.({
      toolCallId: "trajectory:4",
      title: "Running start_subagent",
      kind: "other",
      status: "completed",
      data: {
        rawInput: {
          Role: "Codebase Researcher",
          Prompt: "Inspect ThreadSettlementServiceV2.sweep for non-git errors",
          Model: "flash",
        },
        rawOutput: "Found GitCommandError in GitManager.branchPullRequest.",
      },
    });
    assert.equal(single?.status, "completed");
    assert.equal(single?.title, "Codebase Researcher");
    assert.equal(single?.prompt, "Inspect ThreadSettlementServiceV2.sweep for non-git errors");
    assert.equal(single?.model, "flash");
    assert.equal(single?.result, "Found GitCommandError in GitManager.branchPullRequest.");
    assert.isTrue(flavor.subagentsIdleOnTurnCompletion);

    const batch = flavor.extractSubagentUpdate?.({
      toolCallId: "trajectory:5",
      title: "Running start_subagent",
      kind: "other",
      status: "inProgress",
      data: {
        rawInput: {
          Subagents: [
            { Role: "Server Fixer", Prompt: "Fix settlement sweep", Model: "inherit" },
            { Role: "Test Runner", Prompt: "Verify server tests", Model: "pro" },
          ],
        },
      },
    });
    assert.equal(batch?.status, "running");
    assert.equal(batch?.title, "Server Fixer (+1 more)");
    assert.equal(batch?.prompt, "Fix settlement sweep");
    assert.isNull(batch?.model);
    assert.isNull(batch?.result);

    const fallback = flavor.extractSubagentUpdate?.({
      toolCallId: "trajectory:6",
      title: "Running start_subagent",
      kind: "other",
      status: "completed",
      data: {
        content: [
          { type: "content", content: { type: "text", text: "Subagent finished cleanly." } },
        ],
      },
    });
    assert.equal(fallback?.status, "completed");
    assert.equal(fallback?.title, "Antigravity subagent");
    assert.equal(fallback?.prompt, "Subagent finished cleanly.");
    assert.equal(fallback?.result, "Subagent finished cleanly.");

    const failed = flavor.extractSubagentUpdate?.({
      toolCallId: "trajectory:7",
      title: "Running start_subagent",
      kind: "other",
      status: "failed",
      data: {
        rawInput: { Description: "Audit stale secrets" },
        rawOutput: { error: "Timed out waiting for response" },
      },
    });
    assert.equal(failed?.status, "failed");
    assert.equal(failed?.title, "Audit stale secrets");
    assert.equal(failed?.prompt, "Audit stale secrets");
    assert.equal(failed?.result, "Timed out waiting for response");
  });

  it("maps runtime modes to the agent's native permission modes", () => {
    const mode = (runtimeMode: "approval-required" | "auto-accept-edits" | "full-access") =>
      flavor.sessionModeForPolicy?.(
        ProviderAdapterV2RuntimePolicy.make({
          runtimeMode,
          interactionMode: "default",
          cwd: "/workspace",
        }),
      );
    assert.equal(mode("approval-required"), "default");
    assert.equal(mode("auto-accept-edits"), "auto_edit");
    assert.equal(mode("full-access"), "yolo");
  });

  it("exposes Antigravity's /compact command through the v2 compaction path", () => {
    assert.isTrue(flavor.supportsCompaction);
  });

  it("reports Antigravity's 1M Gemini context window and reuses usage across effort-only changes", () => {
    const id = ProviderInstanceId.make("antigravity-test");
    const neonMedium = {
      instanceId: id,
      model: "gemini-4-neon",
      options: [{ id: "effort", value: "medium" }],
    };
    const neonHigh = {
      instanceId: id,
      model: "gemini-4-neon",
      options: [{ id: "effort", value: "high" }],
    };
    const neonDefaultEffort = { instanceId: id, model: "gemini-4-neon" };
    const carbon = { instanceId: id, model: "gemini-4-carbon" };

    assert.equal(antigravityContextWindow(neonMedium), 1_000_000);
    assert.equal(flavor.getModelContextWindow?.(carbon), 1_000_000);
    assert.equal(flavor.getModelContextWindow?.({ instanceId: id, model: "default" }), 1_000_000);
    assert.isUndefined(
      flavor.getModelContextWindow?.({ instanceId: id, model: "claude-opus-5-5" }),
    );

    assert.isTrue(canReuseAntigravityContextUsage(neonMedium, neonHigh));
    assert.isTrue(canReuseAntigravityContextUsage(neonMedium, neonDefaultEffort));
    assert.isTrue(flavor.canReuseContextUsage?.(neonMedium, neonHigh));
    assert.isFalse(canReuseAntigravityContextUsage(neonMedium, carbon));
    assert.isFalse(
      canReuseAntigravityContextUsage(neonMedium, {
        ...neonMedium,
        options: [{ id: "mode", value: "plan" }],
      }),
    );
  });

  it("routes interaction_* permission requests to the question card", () => {
    const question = flavor.extractPermissionQuestion?.(
      permissionRequest("interaction_1", [
        { optionId: "main", name: "main", kind: "allow_once" },
        { optionId: "dev", name: "dev", kind: "allow_once" },
      ]),
    );
    assert.isDefined(question);
    assert.deepEqual(
      question?.question.options.map((option) => option.label),
      ["main", "dev"],
    );
    assert.deepEqual(question?.respond({ interaction_1: "dev" }), {
      outcome: { outcome: "selected", optionId: "dev" },
    });
    assert.isUndefined(question?.respond({ interaction_1: "nope" }));
    assert.isUndefined(
      flavor.extractPermissionQuestion?.(
        permissionRequest("tool_1", [{ optionId: "allow", name: "Allow", kind: "allow_once" }]),
      ),
    );
  });

  it("advertises only the approval decisions the request can honor", () => {
    const options = flavor.approvalOptions?.(
      permissionRequest("tool_1", [
        { optionId: "once", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ]),
    );
    assert.deepEqual(
      options?.map((option) => option.decision),
      ["accept", "decline", "cancel"],
    );
  });
});

const sessionLayer = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-antigravity-v2-adapter-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
);

describe("AntigravityAdapterV2 client file system", () => {
  it.effect("confines agent file requests to the workspace under full access", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      // effect-acp keeps the last handler registered per method; so does this.
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      let writeTextFile: Parameters<RuntimeService["handleWriteTextFile"]>[0] | undefined;
      const crypto = yield* Crypto.Crypto;
      const instanceId = ProviderInstanceId.make("antigravity-containment-test");
      const adapter = makeAntigravityAdapterV2({
        instanceId,
        crypto,
        selfInvocation: yield* resolveSelfInvocation(),
        fileSystem,
        path,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        serverConfig,
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(Crypto.Crypto, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
              handleWriteTextFile: (handler) =>
                Effect.sync(() => {
                  writeTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleWriteTextFile(handler))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.succeed(undefined),
      });
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-workspace-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-outside-",
      });
      const outsideFile = path.join(outside, "secret.txt");
      yield* fileSystem.writeFileString(outsideFile, "secret");
      const attachment = path.join(serverConfig.attachmentsDir, "pasted.txt");
      yield* fileSystem.writeFileString(attachment, "pasted");

      const threadId = ThreadId.make("thread-antigravity-containment");
      const runtimePolicy = ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-containment"),
        modelSelection,
        runtimePolicy,
      });
      yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
      if (readTextFile === undefined || writeTextFile === undefined) {
        return yield* Effect.die("Antigravity sessions must serve client file requests");
      }
      const context = (method: string) => ({ requestId: `test-${method}`, method });

      const insidePath = path.join(workspace, "src", "inside.ts");
      yield* writeTextFile(
        { sessionId: "mock-session-1", path: insidePath, content: "inside" },
        context("fs/write_text_file"),
      );
      assert.equal(yield* fileSystem.readFileString(insidePath), "inside");
      const pasted = yield* readTextFile(
        { sessionId: "mock-session-1", path: attachment },
        context("fs/read_text_file"),
      );
      assert.equal(pasted.content, "pasted");

      const outsideRead = yield* readTextFile(
        { sessionId: "mock-session-1", path: outsideFile },
        context("fs/read_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(outsideRead));
      const outsideWrite = yield* writeTextFile(
        { sessionId: "mock-session-1", path: path.join(outside, "planted.txt"), content: "x" },
        context("fs/write_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(outsideWrite));
      assert.isFalse(yield* fileSystem.exists(path.join(outside, "planted.txt")));

      // An in-workspace symlink to an outside file must not carry a read or
      // write out of the workspace.
      const linkPath = path.join(workspace, "linked-secret.txt");
      yield* fileSystem.symlink(outsideFile, linkPath);
      const linkedRead = yield* readTextFile(
        { sessionId: "mock-session-1", path: linkPath },
        context("fs/read_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(linkedRead), "a read through an escaping symlink is denied");
      const linkedWrite = yield* writeTextFile(
        { sessionId: "mock-session-1", path: linkPath, content: "overwritten" },
        context("fs/write_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(linkedWrite), "a write through an escaping symlink is denied");
      assert.equal(yield* fileSystem.readFileString(outsideFile), "secret");
      // A dangling in-workspace symlink to an outside path must not create it.
      const plantedTarget = path.join(outside, "created-through-link.txt");
      const danglingLink = path.join(workspace, "dangling.txt");
      yield* fileSystem.symlink(plantedTarget, danglingLink);
      const danglingWrite = yield* writeTextFile(
        { sessionId: "mock-session-1", path: danglingLink, content: "planted" },
        context("fs/write_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(danglingWrite), "a write through a dangling symlink is denied");
      assert.isFalse(yield* fileSystem.exists(plantedTarget));
      // A new file under an in-workspace directory link to outside is denied.
      yield* fileSystem.symlink(outside, path.join(workspace, "linked-dir"));
      const linkedDirWrite = yield* writeTextFile(
        {
          sessionId: "mock-session-1",
          path: path.join(workspace, "linked-dir", "new.txt"),
          content: "planted",
        },
        context("fs/write_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(linkedDirWrite), "a write under an escaping directory link");
      assert.isFalse(yield* fileSystem.exists(path.join(outside, "new.txt")));
      // A symlink that stays inside the workspace keeps working.
      const insideLink = path.join(workspace, "inside-link.ts");
      yield* fileSystem.symlink(insidePath, insideLink);
      const viaInsideLink = yield* readTextFile(
        { sessionId: "mock-session-1", path: insideLink },
        context("fs/read_text_file"),
      );
      assert.equal(viaInsideLink.content, "inside");
    }).pipe(Effect.provide(sessionLayer), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 workspace changes", () => {
  it.effect("confines file requests to the workspace of the turn in progress", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const crypto = yield* Crypto.Crypto;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-workspace-change-test");
      const adapter = makeAntigravityAdapterV2({
        instanceId,
        crypto,
        selfInvocation: yield* resolveSelfInvocation(),
        fileSystem,
        path,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        serverConfig,
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_HANG_PROMPT_FOREVER: "1" },
            },
          }).pipe(
            Effect.provideService(Crypto.Crypto, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.succeed(undefined),
      });
      const workspaceA = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-a-" });
      const workspaceB = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-b-" });
      yield* fileSystem.writeFileString(path.join(workspaceA, "a.txt"), "from a");
      yield* fileSystem.writeFileString(path.join(workspaceB, "b.txt"), "from b");
      const policyFor = (cwd: string) =>
        ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
        });
      const threadId = ThreadId.make("thread-antigravity-workspace-change");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-workspace-change"),
        modelSelection,
        runtimePolicy: policyFor(workspaceA),
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: policyFor(workspaceA),
      });
      // The session opened for A now runs a turn for B.
      const now = yield* DateTime.now;
      yield* session
        .startTurn({
          appThread: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project-antigravity-workspace-change"),
            title: "Antigravity workspace change",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: workspaceB,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId: RunId.make("run-antigravity-workspace-change"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt-antigravity-workspace-change"),
          rootNodeId: NodeId.make("node-antigravity-workspace-change"),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message-antigravity-workspace-change"),
            text: "read b.txt",
            attachments: [],
          },
          modelSelection,
          runtimePolicy: policyFor(workspaceB),
        })
        .pipe(Effect.forkScoped);
      yield* session.events.pipe(
        Stream.filter((event) => event.type === "provider_turn.updated"),
        Stream.runHead,
      );
      if (readTextFile === undefined) {
        return yield* Effect.die("Antigravity sessions must serve client file requests");
      }
      const context = { requestId: "test-read", method: "fs/read_text_file" };
      const fromB = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(workspaceB, "b.txt") },
        context,
      );
      assert.equal(fromB.content, "from b");
      const fromA = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(workspaceA, "a.txt") },
        context,
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(fromA), "the previous workspace is no longer readable");
    }).pipe(Effect.provide(sessionLayer), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 client file system under restrictive policies", () => {
  // Antigravity asks before each of its own edits, so T3 serves an opted-in
  // write whatever the thread's policy says, confined to the workspace.
  it.effect("serves in-workspace reads and writes and still refuses outside paths", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const crypto = yield* Crypto.Crypto;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const policies = [
        {
          name: "read-only sandbox",
          policy: {
            runtimeMode: "full-access",
            approvalPolicy: "never",
            sandboxPolicy: { type: "readOnly" },
          },
        },
        { name: "approval-required", policy: { runtimeMode: "approval-required" } },
      ] as const;
      for (const { name, policy } of policies) {
        let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
        let writeTextFile: Parameters<RuntimeService["handleWriteTextFile"]>[0] | undefined;
        const instanceId = ProviderInstanceId.make(`antigravity-restrictive-${policy.runtimeMode}`);
        const adapter = makeAntigravityAdapterV2({
          instanceId,
          crypto,
          selfInvocation: yield* resolveSelfInvocation(),
          fileSystem,
          path,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          serverConfig,
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(Crypto.Crypto, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleReadTextFile: (handler) =>
                  Effect.sync(() => {
                    readTextFile = handler;
                  }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
                handleWriteTextFile: (handler) =>
                  Effect.sync(() => {
                    writeTextFile = handler;
                  }).pipe(Effect.andThen(runtime.handleWriteTextFile(handler))),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed(undefined),
        });
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-ag-restrictive-",
        });
        const outside = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-ag-restrictive-outside-",
        });
        yield* fileSystem.writeFileString(path.join(workspace, "existing.ts"), "existing");
        const threadId = ThreadId.make(`thread-antigravity-restrictive-${policy.runtimeMode}`);
        const runtimePolicy = ProviderAdapterV2RuntimePolicy.make({
          ...policy,
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            `provider-session-antigravity-restrictive-${policy.runtimeMode}`,
          ),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        if (readTextFile === undefined || writeTextFile === undefined) {
          return yield* Effect.die("Antigravity sessions must serve client file requests");
        }
        const context = (method: string) => ({ requestId: `test-${method}`, method });
        const read = yield* readTextFile(
          { sessionId: "mock-session-1", path: path.join(workspace, "existing.ts") },
          context("fs/read_text_file"),
        );
        assert.equal(read.content, "existing", name);
        const written = path.join(workspace, "src", "edited.ts");
        yield* writeTextFile(
          { sessionId: "mock-session-1", path: written, content: "edited" },
          context("fs/write_text_file"),
        );
        assert.equal(yield* fileSystem.readFileString(written), "edited", name);
        const outsideWrite = yield* writeTextFile(
          { sessionId: "mock-session-1", path: path.join(outside, "x.ts"), content: "x" },
          context("fs/write_text_file"),
        ).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(outsideWrite), name);
        assert.isFalse(yield* fileSystem.exists(path.join(outside, "x.ts")), name);
      }
    }).pipe(Effect.provide(sessionLayer), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 saved session pre-resume guard", () => {
  const writeConversationDb = Effect.fn("writeConversationDb")(function* (
    profileDirectory: string,
    sessionId: string,
    rows: ReadonlyArray<{
      readonly idx: number;
      readonly stepType: number;
      readonly status: number;
      readonly taskDetails: Uint8Array | null;
    }>,
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const conversationsDir = path.join(profileDirectory, "antigravity-acp", "conversations");
    yield* fileSystem.makeDirectory(conversationsDir, { recursive: true });
    const dbPath = path.join(conversationsDir, `${sessionId}.db`);
    yield* Effect.sync(() => {
      const db = new NodeSqlite.DatabaseSync(dbPath);
      try {
        db.exec(
          "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, task_details BLOB)",
        );
        const insert = db.prepare(
          "INSERT INTO steps (idx, step_type, status, task_details) VALUES (?, ?, ?, ?)",
        );
        for (const row of rows) {
          insert.run(row.idx, row.stepType, row.status, row.taskDetails);
        }
      } finally {
        db.close();
      }
    });
  });

  it.effect(
    "refuses to resume a poisoned Antigravity DB and falls back cleanly to a fresh session",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const crypto = yield* Crypto.Crypto;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-ag-profile-",
        });
        const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-ws-" });
        const poisonedSessionId = "a103d954-baad-40dc-b5ef-e1e82f49e187";
        const healthySessionId = "ecbcb447-baad-40dc-b5ef-e1e82f49e187";
        yield* writeConversationDb(profileDirectory, poisonedSessionId, [
          { idx: 1377, stepType: 21, status: 2, taskDetails: new Uint8Array([1, 2, 3]) },
        ]);
        yield* writeConversationDb(profileDirectory, healthySessionId, [
          { idx: 42, stepType: 21, status: 3, taskDetails: new Uint8Array([1, 2, 3]) },
        ]);

        const requestedResumeIds: Array<string | undefined> = [];
        const instanceId = ProviderInstanceId.make("antigravity-poisoned-resume-test");
        const adapter = makeAntigravityAdapterV2({
          instanceId,
          crypto,
          selfInvocation: yield* resolveSelfInvocation(),
          fileSystem,
          path,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          serverConfig,
          profileDirectory,
          makeRuntime: (input) => {
            requestedResumeIds.push(input.resumeSessionId);
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(Effect.provideService(Crypto.Crypto, crypto));
          },
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed(undefined),
        });

        const runtimePolicy = ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const threadId = ThreadId.make("thread-antigravity-poisoned-resume");

        // Opening with a poisoned native session skips spawning it and starts a fresh session.
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-ag-poisoned"),
          initialNativeThreadId: poisonedSessionId,
          modelSelection,
          runtimePolicy,
        });
        assert.deepEqual(requestedResumeIds, [undefined]);

        // resumeThread fails so ProviderTurnStartService triggers fresh-session handoff recovery.
        const poisonedThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const resumePoisonedExit = yield* session
          .resumeThread({
            providerThread: {
              ...poisonedThread,
              nativeThreadRef: {
                ...poisonedThread.nativeThreadRef!,
                nativeId: poisonedSessionId,
              },
            },
            threadId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(resumePoisonedExit));
        assert.deepEqual(requestedResumeIds, [undefined]);

        // A healthy saved DB still attempts resume normally.
        const healthyExit = yield* adapter
          .openSession({
            threadId: ThreadId.make("thread-antigravity-healthy-resume"),
            providerSessionId: ProviderSessionId.make("provider-session-ag-healthy"),
            initialNativeThreadId: healthySessionId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isSuccess(healthyExit));
        assert.include(requestedResumeIds, healthySessionId);
      }).pipe(Effect.provide(sessionLayer), Effect.scoped),
  );

  it.effect(
    "reports unloaded after interrupt teardown and rejects poisoned DB on resumeThread without spawning a throwaway runtime",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const crypto = yield* Crypto.Crypto;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-ag-interrupt-poison-",
        });
        const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-ws-" });
        let runtimeSpawnCount = 0;
        const instanceId = ProviderInstanceId.make("antigravity-interrupt-poison-test");
        const adapter = makeAntigravityAdapterV2({
          instanceId,
          crypto,
          selfInvocation: yield* resolveSelfInvocation(),
          fileSystem,
          path,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          serverConfig,
          profileDirectory,
          makeRuntime: (input) => {
            runtimeSpawnCount += 1;
            const hangPrompt = runtimeSpawnCount === 1;
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: hangPrompt
                  ? {
                      T3_ACP_ANTIGRAVITY: "1",
                      T3_ACP_HANG_PROMPT_FOREVER: "1",
                      T3_ACP_SESSION_ID: "55332ab2-7fc0-49b6-bc60-3208e9ac278d",
                    }
                  : {
                      T3_ACP_ANTIGRAVITY: "1",
                      T3_ACP_SESSION_ID: "66443bc3-8ad1-40c7-ad71-4319f0bd389e",
                    },
              },
            }).pipe(Effect.provideService(Crypto.Crypto, crypto));
          },
          withProcess: (_stop, task) => task,
          defaultModel: Effect.succeed(undefined),
        });

        const runtimePolicy = ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const threadId = ThreadId.make("thread-antigravity-interrupt-poison");
        const now = yield* DateTime.now;

        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-ag-interrupt-poison"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const nativeSessionId = providerThread.nativeThreadRef?.nativeId;
        if (nativeSessionId === undefined || nativeSessionId === null) {
          assert.fail("expected nativeSessionId");
        }
        assert.equal(runtimeSpawnCount, 1);
        assert.isTrue(yield* session.isThreadLoaded!({ providerThread }));

        // Start a real hanging turn so interruptTurn exercises the live teardown path.
        const startedEventFiber = yield* session.events.pipe(
          Stream.filter((event) => event.type === "provider_turn.updated"),
          Stream.runHead,
          Effect.forkScoped,
        );
        const turnFiber = yield* session
          .startTurn({
            appThread: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: ProjectId.make("project-ag-interrupt-poison"),
              title: "Antigravity interrupt poison",
              providerInstanceId: instanceId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: workspace,
              activeProviderThreadId: providerThread.id,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
            threadId,
            runId: RunId.make("run-ag-interrupt-poison"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-ag-interrupt-poison"),
            rootNodeId: NodeId.make("node-ag-interrupt-poison"),
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-ag-interrupt-poison"),
              text: "hang",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        const startedEvent = yield* Fiber.join(startedEventFiber);
        if (Option.isNone(startedEvent) || startedEvent.value.type !== "provider_turn.updated") {
          assert.fail("expected provider_turn.updated event before interrupt");
        }

        // Interrupt times out waiting for cancel ack, tears down the live ACP process,
        // and marks the runtime for restart (matching the real hung-turn Antigravity failure).
        const interruptFiber = yield* session
          .interruptTurn({
            providerThread,
            providerTurnId: startedEvent.value.providerTurn.id,
            requestRuntimeRestart: true,
          })
          .pipe(Effect.exit, Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("15 seconds");
        const interruptExit = yield* Fiber.join(interruptFiber);
        assert.isTrue(Exit.isFailure(interruptExit));
        yield* Fiber.join(turnFiber).pipe(Effect.exit);
        assert.isFalse(yield* session.isThreadLoaded!({ providerThread }));

        // Poison the conversation DB on disk (simulating an orphaned background command left behind).
        yield* writeConversationDb(profileDirectory, nativeSessionId, [
          { idx: 195, stepType: 21, status: 2, taskDetails: new Uint8Array([1, 2, 3]) },
        ]);

        // resumeThread rejects the poisoned DB before respawning a throwaway ACP runtime.
        const resumeExit = yield* session
          .resumeThread({
            providerThread,
            threadId,
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(resumeExit));
        assert.equal(runtimeSpawnCount, 1);

        // Fresh-session fallback via ensureThread spawns one replacement runtime and succeeds.
        const recoveredThread = yield* session.ensureThread({
          threadId,
          existingProviderThread: { ...providerThread, nativeThreadRef: null },
          modelSelection,
          runtimePolicy,
        });
        assert.notEqual(recoveredThread.nativeThreadRef?.nativeId, nativeSessionId);
        assert.equal(runtimeSpawnCount, 2);
        assert.isTrue(yield* session.isThreadLoaded!({ providerThread: recoveredThread }));
      }).pipe(Effect.provide(sessionLayer), Effect.scoped),
  );
});

describe("Antigravity shell and file-write guardrails", () => {
  const worktreeCwd = "/home/developer/github/workbench--worktrees/feat-guardrails";
  const mainCheckout = "/home/developer/github/workbench";

  const makeFlavor = (shellGuardConfig?: ShellGuardConfig) =>
    makeAntigravityAcpAdapterFlavor({
      instanceId: ProviderInstanceId.make("antigravity-guard-test"),
      crypto: undefined as never,
      fileSystem: undefined as never,
      path: undefined as never,
      idAllocator: undefined as never,
      serverConfig: undefined as never,
      selfInvocation: undefined as never,
      makeRuntime: () => Effect.never,
      withProcess: (_stop, effect) => effect,
      defaultModel: Effect.succeed(undefined),
      ...(shellGuardConfig === undefined ? {} : { shellGuardConfig }),
    });

  const makeCommandPermissionRequest = (
    command: string,
    cwd: string = worktreeCwd,
  ): EffectAcpSchema.RequestPermissionRequest => ({
    sessionId: "session-guard",
    toolCall: {
      toolCallId: "cmd-guard-1",
      kind: "execute",
      title: "Run command",
      rawInput: { CommandLine: command, Cwd: cwd },
    },
    options: [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
    ],
  });

  const makeEditPermissionRequest = (
    targetPath: string,
  ): EffectAcpSchema.RequestPermissionRequest => ({
    sessionId: "session-guard",
    toolCall: {
      toolCallId: "edit-guard-1",
      kind: "edit",
      title: "Edit file",
      locations: [{ path: targetPath }],
      rawInput: { TargetFile: targetPath },
    },
    options: [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
    ],
  });

  it("auto-allows safe shell commands and in-worktree edits in full-access while denying guarded violations", () => {
    const flavor = makeFlavor({ homeDir: "/home/developer", env: {} });
    const policy = ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: worktreeCwd,
    });

    // Safe command and in-worktree edit remain frictionless in full-access.
    assert.equal(
      flavor.permissionDisposition?.(policy, makeCommandPermissionRequest("git status")),
      "allow",
    );
    assert.equal(
      flavor.permissionDisposition?.(
        policy,
        makeEditPermissionRequest(`${worktreeCwd}/apps/server/src/index.ts`),
      ),
      "allow",
    );

    // Guarded shell violations are denied with structured rule & reason.
    const rmDecision = flavor.permissionDisposition?.(
      policy,
      makeCommandPermissionRequest("rm -rf dist"),
    );
    assert.isObject(rmDecision);
    if (typeof rmDecision === "object" && rmDecision !== null) {
      assert.equal(rmDecision.disposition, "deny");
      assert.equal(rmDecision.rule, "destructive-shell");
    }

    const vercelDecision = flavor.permissionDisposition?.(
      policy,
      makeCommandPermissionRequest("vercel deploy --prod"),
    );
    assert.isObject(vercelDecision);
    if (typeof vercelDecision === "object" && vercelDecision !== null) {
      assert.equal(vercelDecision.disposition, "deny");
      assert.equal(vercelDecision.rule, "prod-deploy");
    }

    const secretDecision = flavor.permissionDisposition?.(
      policy,
      makeCommandPermissionRequest(`git commit -m "leak AKIAIOSFODNN7EXAMPLE"`),
    );
    assert.isObject(secretDecision);
    if (typeof secretDecision === "object" && secretDecision !== null) {
      assert.equal(secretDecision.disposition, "deny");
      assert.equal(secretDecision.rule, "secret-in-command");
      assert.notInclude(secretDecision.reason ?? "", "AKIAIOSFODNN7EXAMPLE");
    }

    // Guarded file-write violations targeting protected paths or main checkout are denied.
    const mainCheckoutEdit = flavor.permissionDisposition?.(
      policy,
      makeEditPermissionRequest(`${mainCheckout}/CLAUDE.md`),
    );
    assert.isObject(mainCheckoutEdit);
    if (typeof mainCheckoutEdit === "object" && mainCheckoutEdit !== null) {
      assert.equal(mainCheckoutEdit.disposition, "deny");
      assert.equal(mainCheckoutEdit.rule, "worktree-bounds");
    }

    const stateDbEdit = flavor.permissionDisposition?.(
      policy,
      makeEditPermissionRequest("/home/developer/.codewrench/userdata/statev2.sqlite"),
    );
    assert.isObject(stateDbEdit);
    if (typeof stateDbEdit === "object" && stateDbEdit !== null) {
      assert.equal(stateDbEdit.disposition, "deny");
      assert.equal(stateDbEdit.rule, "protected-path");
    }

    const releaseDirEdit = flavor.permissionDisposition?.(
      policy,
      makeEditPermissionRequest("/home/developer/worktrees/cw-release-20261101/package.json"),
    );
    assert.isObject(releaseDirEdit);
    if (typeof releaseDirEdit === "object" && releaseDirEdit !== null) {
      assert.equal(releaseDirEdit.disposition, "deny");
      assert.equal(releaseDirEdit.rule, "protected-path");
    }
  });

  it.effect(
    "enforces ShellGuardService end-to-end on ACP permission requests and client file writes",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const crypto = yield* Crypto.Crypto;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const tempRoot = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-guard-",
        });
        const fakeMainCheckout = path.join(tempRoot, "workbench");
        const fakeWorktree = path.join(tempRoot, "workbench--worktrees", "feat-guard");
        yield* fileSystem.makeDirectory(fakeMainCheckout, { recursive: true });
        yield* fileSystem.makeDirectory(fakeWorktree, { recursive: true });

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let handlePermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
        let handleWriteTextFile: Parameters<RuntimeService["handleWriteTextFile"]>[0] | undefined;
        const promptStarted = yield* Deferred.make<void>();
        const releasePrompt = yield* Deferred.make<void>();

        const instanceId = ProviderInstanceId.make("antigravity-guard-e2e");
        const adapter = makeAntigravityAdapterV2({
          instanceId,
          crypto,
          selfInvocation: yield* resolveSelfInvocation(),
          fileSystem,
          path,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          serverConfig,
          withProcess: (_stop, effect) => effect,
          defaultModel: Effect.succeed(undefined),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(Crypto.Crypto, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleRequestPermission: (handler) =>
                  Effect.sync(() => {
                    handlePermission = handler;
                  }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
                handleWriteTextFile: (handler) =>
                  Effect.sync(() => {
                    handleWriteTextFile = handler;
                  }).pipe(Effect.andThen(runtime.handleWriteTextFile(handler))),
                prompt: () =>
                  Deferred.succeed(promptStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releasePrompt)),
                    Effect.as({ stopReason: "end_turn" as const }),
                  ),
              })),
            ),
        });

        const threadId = ThreadId.make("thread-antigravity-guard-e2e");
        const runtimePolicy = ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: fakeWorktree,
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-guard-e2e"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });

        if (handlePermission === undefined || handleWriteTextFile === undefined) {
          return yield* Effect.die("Expected Antigravity runtime permission and write handlers");
        }

        // Blocked write to main checkout outside assigned worktree fails cleanly.
        const mainCheckoutWriteExit = yield* handleWriteTextFile(
          {
            sessionId: "mock-session-1",
            path: path.join(fakeMainCheckout, "README.md"),
            content: "blocked",
          },
          { requestId: "write-main", method: "fs/write_text_file" },
        ).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(mainCheckoutWriteExit));
        assert.isFalse(yield* fileSystem.exists(path.join(fakeMainCheckout, "README.md")));

        // Allowed write inside the assigned worktree succeeds.
        const insideFile = path.join(fakeWorktree, "allowed.txt");
        yield* handleWriteTextFile(
          {
            sessionId: "mock-session-1",
            path: insideFile,
            content: "ok",
          },
          { requestId: "write-worktree", method: "fs/write_text_file" },
        );
        assert.equal(yield* fileSystem.readFileString(insideFile), "ok");

        // Start an active turn so session/request_permission runs with an active turn context.
        const now = yield* DateTime.now;
        const turnFiber = yield* session
          .startTurn({
            appThread: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: ProjectId.make("project-ag-guard-e2e"),
              title: "Antigravity guardrails e2e",
              providerInstanceId: instanceId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: fakeWorktree,
              activeProviderThreadId: providerThread.id,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
            threadId,
            runId: RunId.make("run-ag-guard-e2e"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-ag-guard-e2e"),
            rootNodeId: NodeId.make("node-ag-guard-e2e"),
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-ag-guard-e2e"),
              text: "verify guardrails",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(promptStarted);

        // Safe shell permission request in full-access is auto-approved.
        const safeResponse = yield* handlePermission(
          makeCommandPermissionRequest("git status", fakeWorktree),
          { requestId: "perm-safe", method: "session/request_permission" },
        );
        assert.deepStrictEqual(safeResponse, {
          outcome: { outcome: "selected", optionId: "allow-once" },
        });

        // Guarded destructive shell request returns reject_once with structured _meta.reason.
        const deniedResponse = yield* handlePermission(
          makeCommandPermissionRequest("git push --force origin main", fakeWorktree),
          { requestId: "perm-deny", method: "session/request_permission" },
        );
        assert.deepStrictEqual(deniedResponse.outcome, {
          outcome: "selected",
          optionId: "reject-once",
        });
        assert.equal(deniedResponse._meta?.rule, "destructive-shell");
        assert.isString(deniedResponse._meta?.reason);

        yield* Deferred.succeed(releasePrompt, undefined);
        yield* Fiber.join(turnFiber);
      }).pipe(Effect.provide(sessionLayer), Effect.scoped),
  );
});
