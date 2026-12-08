import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  CLEAR_HANDOFF_TOKEN_CAP,
  buildClearHandoffContent,
  clearHandoffWorkspace,
  isClearCommand,
  isClearHandoff,
} from "./ClearCommand.ts";
import { historyCost } from "./ContextHandoffBudget.ts";
import { deliverContextHandoffs } from "./ContextHandoffDelivery.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as IdAllocator from "./IdAllocator.ts";

const now = DateTime.makeUnsafe("2026-10-24T12:00:00Z");
const threadId = ThreadId.make("thread:clear");
const noWorkspace = { branch: null, worktreePath: null, pullRequestUrls: [] };

let ordinal = 0;
function item(role: "user" | "assistant", text: string): OrchestrationV2TurnItem {
  ordinal += 1;
  const base = {
    id: TurnItemId.make(`turn-item:clear-${ordinal}`),
    threadId,
    runId: RunId.make(`run:clear-${ordinal}`),
    nodeId: null,
    providerThreadId: ProviderThreadId.make("provider-thread:old"),
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    messageId: MessageId.make(`message:clear-${ordinal}`),
    text,
  };
  return role === "user"
    ? {
        ...base,
        createdBy: "user",
        creationSource: "web",
        type: "user_message",
        inputIntent: "turn_start",
        attachments: [],
      }
    : { ...base, type: "assistant_message", streaming: false };
}

describe("isClearCommand", () => {
  it("matches /clear alone, ignoring case and surrounding space", () => {
    assert.isTrue(isClearCommand({ text: "/clear", attachments: [] }));
    assert.isTrue(isClearCommand({ text: "  /CLEAR \n", attachments: [] }));
  });
  it("treats /clear with attachments or other words as normal text", () => {
    const attachments = [
      { type: "image", id: "a", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
    ] as never;
    assert.isFalse(isClearCommand({ text: "/clear", attachments }));
    assert.isFalse(isClearCommand({ text: "/clear now", attachments: [] }));
    assert.isFalse(isClearCommand({ text: "please /clear", attachments: [] }));
    assert.isFalse(isClearCommand({ text: "/compact", attachments: [] }));
  });
});

describe("buildClearHandoffContent", () => {
  it("keeps the last assistant reply and the newest user messages, newest first", () => {
    const items = [
      item("user", "u1"),
      item("assistant", "a1"),
      item("user", "u2"),
      item("user", "u3"),
      item("user", "u4"),
      item("user", "u5"),
      item("user", "u6"),
      item("user", "u7"),
      item("assistant", "a2 final"),
    ];
    const { messages, coverage } = buildClearHandoffContent({
      threadId,
      items,
      workspace: noWorkspace,
    });
    assert.deepStrictEqual(
      messages.map((message) => `${message.role}:${message.text}`),
      ["assistant:a2 final", "user:u7", "user:u6", "user:u5", "user:u4", "user:u3"],
    );
    assert.include(coverage, "Provider context handoff after /clear.");
    assert.notInclude(coverage, "t3_thread_read");
  });

  it("leaves out /clear, /compact and /logout texts", () => {
    const { messages } = buildClearHandoffContent({
      threadId,
      items: [
        item("user", "real question"),
        item("user", "/compact"),
        item("user", " /Logout "),
        item("user", "/clear"),
      ],
      workspace: noWorkspace,
    });
    assert.deepStrictEqual(
      messages.map((message) => message.text),
      ["real question"],
    );
  });

  it("trims long messages and stays inside the size limit", () => {
    const long = "word ".repeat(10_000);
    const items = [
      ...Array.from({ length: 6 }, () => item("user", long)),
      item("assistant", `start ${long} the very end`),
    ];
    const { messages, coverage } = buildClearHandoffContent({
      threadId,
      items,
      workspace: noWorkspace,
    });
    const assistant = messages[0]!;
    assert.equal(assistant.role, "assistant");
    assert.isTrue(assistant.text.startsWith("[…]"));
    assert.isTrue(assistant.text.endsWith("the very end"));
    for (const message of messages.filter((entry) => entry.role === "user")) {
      assert.isTrue(message.text.endsWith("[…]"));
      assert.isBelow(Buffer.byteLength(message.text), 1_300);
    }
    assert.isAtMost(historyCost(messages, coverage), CLEAR_HANDOFF_TOKEN_CAP * 3 + 2_000);
    assert.isAtMost(messages.length, 6);
  });

  it("names the branch, worktree and linked pull requests, and carries no messages when empty", () => {
    const { messages, coverage } = buildClearHandoffContent({
      threadId,
      items: [],
      workspace: {
        branch: "feat/x",
        worktreePath: "/tmp/work/x",
        pullRequestUrls: ["https://github.com/o/r/pull/1"],
      },
    });
    assert.deepStrictEqual(messages, []);
    assert.include(coverage, "Branch: feat/x");
    assert.include(coverage, "Worktree: /tmp/work/x");
    assert.include(coverage, "https://github.com/o/r/pull/1");
    assert.include(coverage, "No earlier messages are carried over.");
  });
});

describe("clearHandoffWorkspace", () => {
  it("lists linked and branch pull requests once", () => {
    const link = (url: string) => ({ url, number: 1, repository: "o/r" }) as never;
    const workspace = clearHandoffWorkspace({
      branch: "b",
      worktreePath: "/w",
      linkedPullRequest: link("https://github.com/o/r/pull/1"),
      branchPullRequest: link("https://github.com/o/r/pull/1"),
      pullRequests: undefined,
    } as never);
    assert.equal(workspace.branch, "b");
    assert.equal(workspace.worktreePath, "/w");
    assert.deepStrictEqual(workspace.pullRequestUrls, ["https://github.com/o/r/pull/1"]);
  });
});

const TestLayer = ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer));

describe("prepareClearHandoff", () => {
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread:new"),
    driver: ProviderDriverKind.make("claudeAgent"),
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "not_loaded",
    firstRunOrdinal: 3,
    lastRunOrdinal: 3,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };

  it.effect("makes a small ready handoff that is delivered without a thread-read pointer", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareClearHandoff({
        threadId,
        targetRunId: RunId.make("run:next"),
        fromProviderThreadIds: [ProviderThreadId.make("provider-thread:old")],
        toProviderThreadId: providerThread.id,
        providerInstanceId: providerThread.providerInstanceId,
        clearRunOrdinal: 2,
        workspace: { ...noWorkspace, branch: "feat/x" },
        items: [item("user", "Fix the login bug"), item("assistant", "Done, see the patch")],
        createdAt: now,
      });
      assert.equal(handoff.strategy, "manual_context");
      assert.equal(handoff.status, "ready");
      assert.isNull(handoff.transferId);
      assert.deepStrictEqual(handoff.coveredRunOrdinals, { from: 2, to: 2 });
      assert.isTrue(isClearHandoff(handoff));
      assert.include(handoff.summaryText, "Fix the login bug");

      const result = yield* deliverContextHandoffs({
        handoffs: [handoff],
        providerThread,
        budget: 16_000,
        alreadyDeliveredItemIds: new Set(),
        persist: () => Effect.void,
      });
      assert.include(result.context, "Fix the login bug");
      assert.include(result.context, "Done, see the patch");
      assert.include(result.context, "Branch: feat/x");
      assert.notInclude(result.context, "t3_thread_read");
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("is not mistaken for other manual handoffs", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId,
        targetRunId: RunId.make("run:next"),
        toProviderThreadId: providerThread.id,
        toProviderInstanceId: providerThread.providerInstanceId,
        items: [item("user", "hello")],
        createdAt: now,
      });
      assert.isFalse(isClearHandoff(handoff));
    }).pipe(Effect.provide(TestLayer)),
  );
});
