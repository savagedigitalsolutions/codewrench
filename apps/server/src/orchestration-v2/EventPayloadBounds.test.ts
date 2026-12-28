import {
  ContextHandoffId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { assert, describe, it } from "@effect/vitest";

import {
  MAX_COMMAND_EXECUTION_OUTPUT_BYTES,
  MAX_CONTEXT_HANDOFF_HISTORY_COVERAGE_BYTES,
  MAX_CONTEXT_HANDOFF_OMITTED_ITEM_IDS,
  MAX_CONTEXT_HANDOFF_SUMMARY_BYTES,
  MAX_DYNAMIC_TOOL_OUTPUT_BYTES,
  boundCommandExecutionOutput,
  boundContextHandoffPayload,
  boundDynamicToolOutput,
  boundOmittedItemIds,
  boundTurnItemPayload,
  deduplicateContextHandoffAgainstPrior,
  hydrateContextHandoffFromPrior,
} from "./EventPayloadBounds.ts";
import { projectTurnItemForWire } from "./WireProjection.ts";

const NOW = DateTime.makeUnsafe("2026-12-13T00:00:00.000Z");

function makeCommandExecutionItem(
  overrides: Partial<Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>> = {},
): Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }> {
  return {
    id: TurnItemId.make("cmd:1"),
    type: "command_execution",
    threadId: ThreadId.make("thread:test"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "completed",
    title: "Command",
    input: "echo ok",
    output: "ok",
    exitCode: 0,
    startedAt: NOW,
    completedAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeHandoff(
  overrides: Partial<OrchestrationV2ContextHandoff> = {},
): OrchestrationV2ContextHandoff {
  return {
    id: ContextHandoffId.make("handoff:test"),
    transferId: null,
    threadId: ThreadId.make("thread:test"),
    targetRunId: RunId.make("run:2"),
    fromProviderThreadIds: [ProviderThreadId.make("provider-thread:1")],
    toProviderThreadId: ProviderThreadId.make("provider-thread:2"),
    coveredRunOrdinals: { from: 1, to: 1 },
    strategy: "delta_since_target_last_seen",
    status: "ready",
    summaryMessageId: null,
    summaryText: "Summary of earlier work.",
    history: {
      messages: [
        {
          threadId: ThreadId.make("thread:test"),
          providerThreadId: ProviderThreadId.make("provider-thread:1"),
          itemId: TurnItemId.make("item:msg-1"),
          runId: RunId.make("run:1"),
          status: "completed",
          kind: "user_message",
          role: "user",
          text: "Keep the migration lightweight.",
        },
      ],
      coverage: "Provider context handoff. Covered app runs: 1-1.",
      omittedItems: 0,
      omittedItemIds: [],
    },
    createdByProviderInstanceId: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe("EventPayloadBounds — dynamic_tool output", () => {
  it("returns primitives and within-cap outputs unchanged by reference", () => {
    assert.isUndefined(boundDynamicToolOutput(undefined));
    assert.isNull(boundDynamicToolOutput(null));
    assert.equal(boundDynamicToolOutput(42), 42);
    assert.equal(boundDynamicToolOutput(true), true);

    const smallStr = "ok: short output";
    assert.strictEqual(boundDynamicToolOutput(smallStr), smallStr);

    const smallObj = { ok: true, items: [1, 2, 3] };
    assert.strictEqual(boundDynamicToolOutput(smallObj), smallObj);
  });

  it("bounds oversized string output to <= MAX_DYNAMIC_TOOL_OUTPUT_BYTES with explicit marker and no split surrogates", () => {
    const raw = `header\n${"🧪".repeat(25_000)}tail`;
    const bounded = boundDynamicToolOutput(raw);
    assert.isString(bounded);
    const boundedStr = bounded as string;
    assert.isAtMost(
      Buffer.byteLength(JSON.stringify(boundedStr), "utf8"),
      MAX_DYNAMIC_TOOL_OUTPUT_BYTES,
    );
    assert.include(boundedStr, "header\n");
    assert.include(boundedStr, "output truncated:");
    assert.notInclude(boundedStr, "\uFFFD");
    // Idempotent on second pass.
    assert.strictEqual(boundDynamicToolOutput(boundedStr), boundedStr);
  });

  it("bounds strings with heavy JSON escaping within the JSON byte cap", () => {
    const raw = '"\\\n\u0000'.repeat(15_000);
    const bounded = boundDynamicToolOutput(raw);
    assert.isString(bounded);
    assert.isAtMost(
      Buffer.byteLength(JSON.stringify(bounded), "utf8"),
      MAX_DYNAMIC_TOOL_OUTPUT_BYTES,
    );
    assert.strictEqual(boundDynamicToolOutput(bounded), bounded);
  });

  it("bounds oversized object/array outputs with truncation metadata and preserves compact metadata", () => {
    const rawStructured = {
      isError: true,
      threadId: "thread:child-1",
      taskId: "task:42",
      body: `first line\n${"x".repeat(400_000)}`,
    };
    const bounded = boundDynamicToolOutput(rawStructured) as Record<string, unknown>;
    assert.isObject(bounded);
    assert.isAtMost(
      Buffer.byteLength(JSON.stringify(bounded), "utf8"),
      MAX_DYNAMIC_TOOL_OUTPUT_BYTES,
    );
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.maxBytes, MAX_DYNAMIC_TOOL_OUTPUT_BYTES);
    assert.isAbove(bounded.originalBytes as number, 400_000);
    assert.isString(bounded.preview);
    assert.include(bounded.preview as string, "first line");
    // Compact metadata (failure + orchestration IDs) survives truncation.
    const compact = compactDynamicToolOutput(bounded);
    assert.equal(compact?.isError, true);
    assert.equal(compact?.threadId, "thread:child-1");
    assert.equal(compact?.taskId, "task:42");
    // Idempotent on second pass.
    assert.strictEqual(boundDynamicToolOutput(bounded), bounded);

    // MCP content-block error envelope preserves isError even when content exceeds parse budget.
    const rawMcpError = {
      isError: true,
      content: [{ type: "text", text: `mcp failure\n${"y".repeat(400_000)}` }],
    };
    const boundedMcp = boundDynamicToolOutput(rawMcpError) as Record<string, unknown>;
    assert.isAtMost(
      Buffer.byteLength(JSON.stringify(boundedMcp), "utf8"),
      MAX_DYNAMIC_TOOL_OUTPUT_BYTES,
    );
    assert.equal(boundedMcp.truncated, true);
    assert.equal(compactDynamicToolOutput(boundedMcp)?.isError, true);
    assert.include(boundedMcp.preview as string, "mcp failure");
  });

  it("bounds dynamic_tool turn items while leaving short command_execution and other items untouched", () => {
    const oversizedItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make("tool:1"),
      type: "dynamic_tool",
      threadId: ThreadId.make("thread:test"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: "Read",
      toolName: "Read",
      input: { path: "big.txt" },
      output: [{ type: "text", text: "a".repeat(200_000) }],
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
    };
    const bounded = boundTurnItemPayload(oversizedItem);
    assert.equal(bounded.type, "dynamic_tool");
    if (bounded.type === "dynamic_tool") {
      assert.isAtMost(
        Buffer.byteLength(JSON.stringify(bounded.output), "utf8"),
        MAX_DYNAMIC_TOOL_OUTPUT_BYTES,
      );
      assert.equal((bounded.output as Record<string, unknown>).truncated, true);
    }

    const commandItem = makeCommandExecutionItem();
    assert.strictEqual(boundTurnItemPayload(commandItem), commandItem);

    const reasoningItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make("reason:1"),
      type: "reasoning",
      threadId: ThreadId.make("thread:test"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 3,
      status: "completed",
      title: "Thinking",
      text: "r".repeat(60_000),
      streaming: false,
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
    };
    assert.strictEqual(boundTurnItemPayload(reasoningItem), reasoningItem);
  });
});

describe("EventPayloadBounds — command_execution output", () => {
  it("returns within-cap outputs and undefined-output items unchanged by reference", () => {
    const exactFit = "a".repeat(MAX_COMMAND_EXECUTION_OUTPUT_BYTES - 2);
    assert.equal(
      Buffer.byteLength(JSON.stringify(exactFit), "utf8"),
      MAX_COMMAND_EXECUTION_OUTPUT_BYTES,
    );
    assert.strictEqual(boundCommandExecutionOutput(exactFit), exactFit);

    const shortItem = makeCommandExecutionItem({ output: exactFit });
    assert.strictEqual(boundTurnItemPayload(shortItem), shortItem);

    const { output: _omitOutput, ...noOutputItem } = makeCommandExecutionItem();
    assert.strictEqual(boundTurnItemPayload(noOutputItem), noOutputItem);
  });

  it("bounds oversized ASCII command_execution output with explicit byte-count marker and is idempotent", () => {
    const raw = `stdout line 1\n${"x".repeat(543_291)}`;
    const originalBytes = Buffer.byteLength(raw, "utf8");
    const item = makeCommandExecutionItem({ output: raw });

    const bounded = boundTurnItemPayload(item);
    assert.equal(bounded.type, "command_execution");
    if (bounded.type !== "command_execution") return;
    assert.isString(bounded.output);
    const boundedOutput = bounded.output!;
    assert.isAtMost(
      Buffer.byteLength(JSON.stringify(boundedOutput), "utf8"),
      MAX_COMMAND_EXECUTION_OUTPUT_BYTES,
    );
    assert.include(boundedOutput, "stdout line 1\n");
    assert.include(
      boundedOutput,
      `[output truncated: ${originalBytes} bytes total; persisted max ${MAX_COMMAND_EXECUTION_OUTPUT_BYTES} bytes]`,
    );
    assert.isUndefined(bounded.outputIndicatesFailure);
    // Strictly idempotent on second pass.
    assert.strictEqual(boundCommandExecutionOutput(boundedOutput), boundedOutput);
    assert.strictEqual(boundTurnItemPayload(bounded), bounded);
  });

  it("bounds oversized multibyte UTF-8 and surrogate-pair command_execution output without split surrogates", () => {
    const raw = `build log\n${"🧪".repeat(25_000)}tail`;
    const item = makeCommandExecutionItem({ output: raw });

    const bounded = boundTurnItemPayload(item);
    assert.equal(bounded.type, "command_execution");
    if (bounded.type !== "command_execution") return;
    const boundedOutput = bounded.output!;
    assert.isAtMost(
      Buffer.byteLength(JSON.stringify(boundedOutput), "utf8"),
      MAX_COMMAND_EXECUTION_OUTPUT_BYTES,
    );
    assert.include(boundedOutput, "build log\n");
    assert.include(boundedOutput, "output truncated:");
    assert.notInclude(boundedOutput, "\uFFFD");
    // Verify no dangling UTF-16 high/low surrogate at any boundary.
    assert.equal(Buffer.from(boundedOutput, "utf8").toString("utf8"), boundedOutput);
    assert.strictEqual(boundTurnItemPayload(bounded), bounded);
  });

  it("bounds command_execution output with heavy JSON escaping within the UTF-8 JSON byte cap", () => {
    const raw = '"\\\n\u0000'.repeat(15_000);
    const bounded = boundCommandExecutionOutput(raw);
    assert.isAtMost(
      Buffer.byteLength(JSON.stringify(bounded), "utf8"),
      MAX_COMMAND_EXECUTION_OUTPUT_BYTES,
    );
    assert.include(bounded, "output truncated:");
    assert.strictEqual(boundCommandExecutionOutput(bounded), bounded);
  });

  it("preserves outputIndicatesFailure when a failure signal appears in the first 32 KiB chars before truncation", () => {
    // Heavy JSON escaping cuts the persisted prefix well below 32,768 UTF-16 chars,
    // so the failure message at offset ~20,000 would be truncated away unless detected first.
    const prefix = '"\\'.repeat(10_000); // 20,000 UTF-16 chars -> 40,000 JSON bytes
    const raw = `${prefix}\ncat: missing-file: No such file or directory\n${"z".repeat(100_000)}`;
    const item = makeCommandExecutionItem({
      input: "cat missing-file",
      output: raw,
      exitCode: 0,
    });

    const bounded = boundTurnItemPayload(item);
    assert.equal(bounded.type, "command_execution");
    if (bounded.type !== "command_execution") return;
    assert.isAtMost(
      Buffer.byteLength(JSON.stringify(bounded.output), "utf8"),
      MAX_COMMAND_EXECUTION_OUTPUT_BYTES,
    );
    assert.notInclude(bounded.output!, "No such file or directory");
    assert.equal(bounded.outputIndicatesFailure, true);
    // Wire projection continues to report the failure signal without the raw output.
    const wire = projectTurnItemForWire(bounded);
    assert.equal(wire.type, "command_execution");
    if (wire.type === "command_execution") {
      assert.isUndefined(wire.output);
      assert.equal(wire.outputIndicatesFailure, true);
    }
    // Second pass preserves reference equality and outputIndicatesFailure.
    assert.strictEqual(boundTurnItemPayload(bounded), bounded);
  });

  it("preserves pre-existing outputIndicatesFailure: true when truncating command_execution output", () => {
    const item = makeCommandExecutionItem({
      output: "ok ".repeat(30_000),
      outputIndicatesFailure: true,
    });
    const bounded = boundTurnItemPayload(item);
    assert.equal(bounded.type, "command_execution");
    if (bounded.type !== "command_execution") return;
    assert.isAtMost(
      Buffer.byteLength(JSON.stringify(bounded.output), "utf8"),
      MAX_COMMAND_EXECUTION_OUTPUT_BYTES,
    );
    assert.equal(bounded.outputIndicatesFailure, true);
    assert.strictEqual(boundTurnItemPayload(bounded), bounded);
  });
});

describe("EventPayloadBounds — context-handoff.updated bounds & dedup", () => {
  it("caps omittedItemIds to the most recent MAX_CONTEXT_HANDOFF_OMITTED_ITEM_IDS unique entries", () => {
    const ids = Array.from({ length: 2_500 }, (_, i) => TurnItemId.make(`item:${i}`));
    // Add a duplicate near the end to verify dedup keeps the latest position.
    ids.push(TurnItemId.make("item:10"));
    const bounded = boundOmittedItemIds(ids)!;
    assert.lengthOf(bounded, MAX_CONTEXT_HANDOFF_OMITTED_ITEM_IDS);
    assert.equal(bounded.at(-1), TurnItemId.make("item:10"));
    assert.equal(bounded.at(-2), TurnItemId.make("item:2499"));
    assert.equal(new Set(bounded).size, bounded.length);
  });

  it("bounds oversized summaryText, history.coverage, and omittedItemIds while keeping exact omittedItems count", () => {
    const manyIds = Array.from({ length: 2_498 }, (_, i) =>
      TurnItemId.make(`turn-item:${"x".repeat(160)}:${i}`),
    );
    const handoff = makeHandoff({
      summaryText: "S".repeat(100_000),
      history: {
        messages: [],
        coverage: "C".repeat(20_000),
        omittedItems: 2_498,
        omittedItemIds: manyIds,
      },
      delivery: {
        nativeThreadId: "native-1",
        status: "pending",
        itemIds: [],
        omittedItemIds: manyIds,
      },
    });
    const bounded = boundContextHandoffPayload(handoff);
    assert.isAtMost(
      Buffer.byteLength(bounded.summaryText, "utf8"),
      MAX_CONTEXT_HANDOFF_SUMMARY_BYTES,
    );
    assert.isAtMost(
      Buffer.byteLength(bounded.history!.coverage, "utf8"),
      MAX_CONTEXT_HANDOFF_HISTORY_COVERAGE_BYTES,
    );
    assert.equal(bounded.history!.omittedItems, 2_498);
    assert.lengthOf(bounded.history!.omittedItemIds!, MAX_CONTEXT_HANDOFF_OMITTED_ITEM_IDS);
    assert.lengthOf(bounded.delivery!.omittedItemIds!, MAX_CONTEXT_HANDOFF_OMITTED_ITEM_IDS);
    assert.equal(bounded.history!.omittedItemIds!.at(-1), manyIds.at(-1));
  });

  it("deduplicates unchanged summaryText, history, and delivery.omittedItemIds across status transitions and hydrates losslessly", () => {
    const manyIds = Array.from({ length: 500 }, (_, i) => TurnItemId.make(`item:${i}`));
    const initial = makeHandoff({
      summaryText: "Full handoff summary ".repeat(400),
      history: {
        messages: [
          {
            threadId: ThreadId.make("thread:test"),
            providerThreadId: ProviderThreadId.make("provider-thread:1"),
            itemId: TurnItemId.make("item:kept-1"),
            runId: RunId.make("run:1"),
            status: "completed",
            kind: "user_message",
            role: "user",
            text: "Important constraint ".repeat(300),
          },
        ],
        coverage: "Provider context handoff. Runs 1-1.",
        omittedItems: 500,
        omittedItemIds: manyIds,
      },
    });

    // Event 1: initial creation (no prior).
    const step1 = deduplicateContextHandoffAgainstPrior(initial, undefined);
    assert.isUndefined(step1.persisted.preservedFromPrior);
    assert.lengthOf(step1.persisted.history!.omittedItemIds!, MAX_CONTEXT_HANDOFF_OMITTED_ITEM_IDS);

    // Event 2: delivery transitions to pending (summaryText + history unchanged).
    const pendingInput: OrchestrationV2ContextHandoff = {
      ...step1.hydrated,
      delivery: {
        nativeThreadId: "native-1",
        status: "pending",
        itemIds: [TurnItemId.make("item:kept-1")],
        omittedItemIds: manyIds,
      },
      updatedAt: DateTime.makeUnsafe("2026-12-13T00:00:01.000Z"),
    };
    const step2 = deduplicateContextHandoffAgainstPrior(pendingInput, step1.hydrated);
    assert.deepEqual(step2.persisted.preservedFromPrior, ["summaryText", "history"]);
    assert.equal(step2.persisted.summaryText, "");
    assert.isUndefined(step2.persisted.history);
    assert.lengthOf(
      step2.persisted.delivery!.omittedItemIds!,
      MAX_CONTEXT_HANDOFF_OMITTED_ITEM_IDS,
    );
    // Hydrated matches full record.
    assert.deepEqual(
      hydrateContextHandoffFromPrior(step2.persisted, step1.hydrated),
      step2.hydrated,
    );

    // Event 3: delivery transitions from pending -> inline (summaryText, history, AND delivery.omittedItemIds unchanged).
    const inlineInput: OrchestrationV2ContextHandoff = {
      ...step2.hydrated,
      delivery: {
        ...step2.hydrated.delivery!,
        status: "inline",
      },
      updatedAt: DateTime.makeUnsafe("2026-12-13T00:00:01.108Z"),
    };
    const step3 = deduplicateContextHandoffAgainstPrior(inlineInput, step2.hydrated);
    assert.deepEqual(step3.persisted.preservedFromPrior, [
      "summaryText",
      "history",
      "deliveryOmittedItemIds",
    ]);
    assert.equal(step3.persisted.summaryText, "");
    assert.isUndefined(step3.persisted.history);
    assert.isUndefined(step3.persisted.delivery?.omittedItemIds);
    assert.equal(step3.persisted.delivery?.status, "inline");
    assert.isBelow(Buffer.byteLength(JSON.stringify(step3.persisted), "utf8"), 1_000);
    // Hydrated restores all preserved fields cleanly and strips preservedFromPrior.
    const rehydrated3 = hydrateContextHandoffFromPrior(step3.persisted, step2.hydrated);
    assert.isUndefined(rehydrated3.preservedFromPrior);
    assert.equal(rehydrated3.summaryText, step1.hydrated.summaryText);
    assert.deepEqual(rehydrated3.history, step1.hydrated.history);
    assert.deepEqual(rehydrated3.delivery?.omittedItemIds, step2.hydrated.delivery?.omittedItemIds);
    assert.equal(rehydrated3.delivery?.status, "inline");
  });

  it("does not preserve history or delivery when an update intentionally removes them", () => {
    const initial = makeHandoff({
      delivery: {
        nativeThreadId: "native-1",
        status: "pending",
        itemIds: [],
        omittedItemIds: [TurnItemId.make("item:1")],
      },
    });
    const { history: _dropHistory, delivery: _dropDelivery, ...stripped } = initial;
    const result = deduplicateContextHandoffAgainstPrior(stripped, initial);
    assert.deepEqual(result.persisted.preservedFromPrior, ["summaryText"]);
    const hydrated = hydrateContextHandoffFromPrior(result.persisted, initial);
    assert.isUndefined(hydrated.history);
    assert.isUndefined(hydrated.delivery);
    assert.equal(hydrated.summaryText, initial.summaryText);
  });
});
