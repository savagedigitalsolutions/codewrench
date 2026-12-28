import { assert, describe, expect, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "./IdAllocator.ts";
import {
  DEFAULT_LOCAL_TOOL_REPEAT_LIMIT,
  LocalToolRepeatBreaker,
} from "./LocalToolRepeatBreaker.ts";
import type {
  ProviderAdapterV2Event,
  ProviderAdapterV2InterruptInput,
  ProviderAdapterV2SessionRuntime,
} from "./ProviderAdapter.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as RunExecutionService from "./RunExecutionService.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const now = DateTime.makeUnsafe("2026-12-21T12:00:00.000Z");

const baseIds = {
  threadId: ThreadId.make("thread:breaker-unit"),
  runId: RunId.make("run:breaker-unit"),
  nodeId: NodeId.make("node:breaker-unit"),
  providerThreadId: ProviderThreadId.make("provider-thread:breaker-unit"),
  providerTurnId: ProviderTurnId.make("provider-turn:breaker-unit"),
};

function commandItem(input: {
  readonly id: string;
  readonly ordinal: number;
  readonly command: string;
  readonly output?: string;
  readonly exitCode?: number | null;
  readonly status?: "running" | "completed" | "failed";
}): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(input.id),
    threadId: baseIds.threadId,
    runId: baseIds.runId,
    nodeId: baseIds.nodeId,
    providerThreadId: baseIds.providerThreadId,
    providerTurnId: baseIds.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: input.status ?? "completed",
    title: null,
    startedAt: now,
    completedAt: input.status === "running" ? null : now,
    updatedAt: now,
    type: "command_execution",
    input: input.command,
    output: input.output ?? "exit=1",
    exitCode: input.exitCode ?? 1,
    outputIndicatesFailure: (input.exitCode ?? 1) !== 0,
  };
}

function dynamicToolItem(input: {
  readonly id: string;
  readonly ordinal: number;
  readonly toolName: string;
  readonly args: unknown;
  readonly output: unknown;
  readonly status?: "running" | "completed" | "failed";
}): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(input.id),
    threadId: baseIds.threadId,
    runId: baseIds.runId,
    nodeId: baseIds.nodeId,
    providerThreadId: baseIds.providerThreadId,
    providerTurnId: baseIds.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: input.status ?? "completed",
    title: input.toolName,
    startedAt: now,
    completedAt: input.status === "running" ? null : now,
    updatedAt: now,
    type: "dynamic_tool",
    toolName: input.toolName,
    input: input.args,
    output: input.output,
  };
}

function reasoningItem(id: string, ordinal: number, text: string): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(id),
    threadId: baseIds.threadId,
    runId: baseIds.runId,
    nodeId: baseIds.nodeId,
    providerThreadId: baseIds.providerThreadId,
    providerTurnId: baseIds.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "reasoning",
    text,
    streaming: false,
  };
}

describe("LocalToolRepeatBreaker", () => {
  it("trips on the 5th consecutive identical tool call with identical result", () => {
    const breaker = new LocalToolRepeatBreaker();
    expect(DEFAULT_LOCAL_TOOL_REPEAT_LIMIT).toBe(5);

    for (let i = 1; i <= 4; i++) {
      const result = breaker.record(
        commandItem({
          id: `item:cmd:${i}`,
          ordinal: i,
          command: 'grep -n "season" ~/knowledge-base/file.md',
          output: "exit=1",
          exitCode: 1,
        }),
      );
      expect(result).toBeNull();
    }

    const tripped = breaker.record(
      commandItem({
        id: "item:cmd:5",
        ordinal: 5,
        command: 'grep -n "season" ~/knowledge-base/file.md',
        output: "exit=1",
        exitCode: 1,
      }),
    );
    expect(tripped).not.toBeNull();
    expect(tripped?.count).toBe(5);
    expect(tripped?.command).toBe('command "grep"');
    expect(tripped?.reason).toBe(
      'Stopped after 5 identical calls to command "grep" with the same result.',
    );
  });

  it("does not trip when repeated tool calls produce changing results (including polling tools)", () => {
    const breaker = new LocalToolRepeatBreaker();

    for (let i = 1; i <= 8; i++) {
      expect(
        breaker.record(
          dynamicToolItem({
            id: `item:poll:${i}`,
            ordinal: i,
            toolName: "mcp__t3-code__task_status",
            args: { taskId: "task-123" },
            output: { status: "running", step: i },
          }),
        ),
      ).toBeNull();
    }

    for (let i = 1; i <= 8; i++) {
      expect(
        breaker.record(
          dynamicToolItem({
            id: `item:wait:${i}`,
            ordinal: 10 + i,
            toolName: "mcp__t3-code__t3_thread_wait",
            args: { threadId: "thread:child" },
            output: { settled: false, elapsedMs: i * 1000 },
          }),
        ),
      ).toBeNull();
    }
  });

  it("never stops a parent blocked on a long child, but stops instant repeated waits", () => {
    const trippedAt = (args: unknown, output: unknown): number | null => {
      const breaker = new LocalToolRepeatBreaker();
      for (let round = 1; round <= 60; round++) {
        const res = breaker.record(
          dynamicToolItem({
            id: `item:blocked:${round}`,
            ordinal: round,
            toolName: "mcp__t3-code__t3_thread_wait",
            args,
            output,
          }),
        );
        if (res !== null) return round;
      }
      return null;
    };
    const running = { threadId: "thread:child", status: "running", timedOut: true };
    const asText = [{ type: "text", text: JSON.stringify(running) }];

    expect(trippedAt({ threadId: "thread:child" }, running)).toBeNull();
    expect(trippedAt({ threadId: "thread:child", timeoutMs: 120_000 }, asText)).toBeNull();
    expect(trippedAt({ threadId: "thread:child", timeoutMs: 1 }, running)).toBe(30);
    expect(
      trippedAt({ threadId: "thread:child" }, { ...running, status: "completed", timedOut: false }),
    ).toBe(30);
  });

  it("uses the 30-round waiting limit for sleep commands, gh reads, wait/status tools, and alternating wait+check loops, while stopping all by 31", () => {
    const waitingCommands = [
      "sleep 60",
      "sleep 60 && gh pr checks 623",
      "sleep 30; tail x",
      "timeout 60 sleep 60",
      "gh pr checks 623",
      "cd /repo && gh pr checks 623",
      "cd /repo && gh -R savagedigitalsolutions/codewrench pr checks 623 2>&1",
      "cd /repo && gh pr view 623 --repo savagedigitalsolutions/codewrench > /tmp/out",
      "gh run view 12345 --json status",
      "gh run list --branch main",
      "gh api repos/savagedigitalsolutions/codewrench/commits/abc/check-runs",
      "gh pr checks 623 || true",
      "gh pr checks 623; echo $?",
      "cd /repo && git fetch -q && gh pr checks 623",
      "(gh pr checks 623)",
      "for i in 1 2; do gh pr checks 623; done",
    ];

    for (const cmd of waitingCommands) {
      const breaker = new LocalToolRepeatBreaker();
      let trippedAt: number | null = null;
      for (let round = 1; round <= 31; round++) {
        const res = breaker.record(
          commandItem({
            id: `item:waitcmd:${cmd}:${round}`,
            ordinal: round,
            command: cmd,
            output: "pending",
            exitCode: 0,
          }),
        );
        if (round <= 10) {
          expect(res, `${cmd} should not trip at round ${round}`).toBeNull();
        }
        if (res !== null && trippedAt === null) {
          trippedAt = round;
        }
      }
      expect(trippedAt, `${cmd} should trip by round 31`).not.toBeNull();
      expect(trippedAt!).toBeLessThanOrEqual(31);
    }

    const waitTools = [
      "t3_thread_wait",
      "mcp__t3-code__t3_thread_wait",
      "t3-code__t3_thread_wait",
      "t3-code.t3_thread_wait",
      "task_status",
      "mcp__t3-code__task_status",
      "preview_wait_for",
      "preview_status",
      "t3_thread_read",
      "t3_thread_list",
      "executor_status",
      "board_status",
      "t3_pending_request_list",
      "TaskOutput",
      "BashOutput",
    ];

    for (const toolName of waitTools) {
      const breaker = new LocalToolRepeatBreaker();
      let trippedAt: number | null = null;
      for (let round = 1; round <= 31; round++) {
        const res = breaker.record(
          dynamicToolItem({
            id: `item:waittool:${toolName}:${round}`,
            ordinal: round,
            toolName,
            args: { id: "same" },
            output: { status: "running", timedOut: false },
          }),
        );
        if (round <= 10) {
          expect(res, `${toolName} should not trip at round ${round}`).toBeNull();
        }
        if (res !== null && trippedAt === null) {
          trippedAt = round;
        }
      }
      expect(trippedAt, `${toolName} should trip by round 31`).not.toBeNull();
      expect(trippedAt!).toBeLessThanOrEqual(31);
    }

    // Alternating sleep 60 / tail -n 5 log: survives 10 unchanged rounds, stops by 31.
    {
      const breaker = new LocalToolRepeatBreaker();
      let trippedAt: number | null = null;
      for (let round = 1; round <= 31; round++) {
        const r1 = breaker.record(
          commandItem({
            id: `item:alt-sleep:${round}`,
            ordinal: round * 2 - 1,
            command: "sleep 60",
            output: "",
            exitCode: 0,
          }),
        );
        const r2 = breaker.record(
          commandItem({
            id: `item:alt-tail:${round}`,
            ordinal: round * 2,
            command: "tail -n 5 log",
            output: "still running",
            exitCode: 0,
          }),
        );
        const res = r1 ?? r2;
        if (round <= 10) {
          expect(res, `sleep/tail should not trip at round ${round}`).toBeNull();
        }
        if (res !== null && trippedAt === null) {
          trippedAt = round;
        }
      }
      expect(trippedAt).not.toBeNull();
      expect(trippedAt!).toBeLessThanOrEqual(31);
    }

    // Alternating t3_thread_wait / git status --short: survives 10 unchanged rounds, stops by 31.
    {
      const breaker = new LocalToolRepeatBreaker();
      let trippedAt: number | null = null;
      for (let round = 1; round <= 31; round++) {
        const r1 = breaker.record(
          dynamicToolItem({
            id: `item:alt-wait:${round}`,
            ordinal: round * 2 - 1,
            toolName: "mcp__t3-code__t3_thread_wait",
            args: { threadId: "thread:child" },
            output: { settled: false },
          }),
        );
        const r2 = breaker.record(
          commandItem({
            id: `item:alt-git:${round}`,
            ordinal: round * 2,
            command: "git status --short",
            output: "",
            exitCode: 0,
          }),
        );
        const res = r1 ?? r2;
        if (round <= 10) {
          expect(res, `wait/git status should not trip at round ${round}`).toBeNull();
        }
        if (res !== null && trippedAt === null) {
          trippedAt = round;
        }
      }
      expect(trippedAt).not.toBeNull();
      expect(trippedAt!).toBeLessThanOrEqual(31);
    }

    // Non-waiting read repeated 5 times unchanged still stops at 5.
    {
      const breaker = new LocalToolRepeatBreaker();
      for (let round = 1; round <= 5; round++) {
        const res = breaker.record(
          commandItem({
            id: `item:git-loop:${round}`,
            ordinal: round,
            command: "git status",
            output: "clean",
            exitCode: 0,
          }),
        );
        if (round < 5) {
          expect(res).toBeNull();
        } else {
          expect(res).not.toBeNull();
        }
      }
    }

    // delegate_task stays a normal call and still stops at 5.
    {
      const breaker = new LocalToolRepeatBreaker();
      for (let round = 1; round <= 5; round++) {
        const res = breaker.record(
          dynamicToolItem({
            id: `item:delegate-loop:${round}`,
            ordinal: round,
            toolName: "mcp__t3-code__delegate_task",
            args: { title: "same" },
            output: { error: "busy" },
          }),
        );
        if (round < 5) {
          expect(res).toBeNull();
        } else {
          expect(res).not.toBeNull();
        }
      }
    }

    // Mutating gh api calls still trip at the default limit (5).
    {
      const breaker = new LocalToolRepeatBreaker();
      for (let round = 1; round <= 5; round++) {
        const res = breaker.record(
          commandItem({
            id: `item:ghwrite:${round}`,
            ordinal: round,
            command: "gh api -X POST repos/savagedigitalsolutions/codewrench/issues -f title=hi",
            output: "422",
            exitCode: 1,
          }),
        );
        if (round < 5) {
          expect(res).toBeNull();
        } else {
          expect(res).not.toBeNull();
        }
      }
    }
  });

  it("reports only tool type and first word without leaking headers, flags, client names, or heredocs", () => {
    const leakyCommands = [
      'curl -H "x-agent-read-key: secret-header-123" https://portal.internal/api',
      "cli --api-key whsec_live_secret_999 --password=hunter2",
      "mysql -pSuperSecretDbPass -e 'SELECT balance FROM accounts'",
      'API_KEY=sk-secret-123 grep -n "Acme Client Name" /home/developer/clients/acme.md',
      "cat <<EOF\nClient: Jane Doe\nBalance: $142,850.00\nEOF",
    ];
    const expectedWords = ["curl", "cli", "mysql", "grep", "cat"];

    for (let idx = 0; idx < leakyCommands.length; idx++) {
      const breaker = new LocalToolRepeatBreaker();
      const cmd = leakyCommands[idx]!;
      let tripped = null;
      for (let i = 1; i <= 5; i++) {
        tripped = breaker.record(
          commandItem({
            id: `item:leak:${idx}:${i}`,
            ordinal: i,
            command: cmd,
            output: "err",
            exitCode: 1,
          }),
        );
      }
      expect(tripped).not.toBeNull();
      expect(tripped?.command).toBe(`command "${expectedWords[idx]}"`);
      expect(tripped?.reason).toBe(
        `Stopped after 5 identical calls to command "${expectedWords[idx]}" with the same result.`,
      );
      for (const forbidden of [
        "x-agent-read-key",
        "secret-header-123",
        "whsec_live_secret_999",
        "hunter2",
        "SuperSecretDbPass",
        "sk-secret-123",
        "Acme Client Name",
        "Jane Doe",
        "$142,850.00",
        "--api-key",
        "--password",
      ]) {
        expect(tripped?.reason).not.toContain(forbidden);
        expect(tripped?.command).not.toContain(forbidden);
      }
    }
  });

  it("does not double-count running updates or duplicate completions for the same item id", () => {
    const breaker = new LocalToolRepeatBreaker();
    for (let i = 1; i <= 6; i++) {
      expect(
        breaker.record(
          commandItem({
            id: "item:same",
            ordinal: 1,
            command: "ls -la",
            output: "ok",
            exitCode: 0,
            status: i < 5 ? "running" : "completed",
          }),
        ),
      ).toBeNull();
    }
  });

  it("ignores interleaved reasoning items and compares dynamic tool JSON regardless of key order", () => {
    const breaker = new LocalToolRepeatBreaker();
    for (let i = 1; i <= 5; i++) {
      expect(breaker.record(reasoningItem(`item:think:${i}`, i * 2 - 1, `try ${i}`))).toBeNull();
      const args = i % 2 === 0 ? { b: 2, a: 1 } : { a: 1, b: 2 };
      const output = i % 2 === 0 ? { y: "same", x: true } : { x: true, y: "same" };
      const result = breaker.record(
        dynamicToolItem({
          id: `item:dyn:${i}`,
          ordinal: i * 2,
          toolName: "Read",
          args,
          output,
        }),
      );
      if (i < 5) {
        expect(result).toBeNull();
      } else {
        expect(result).not.toBeNull();
        expect(result?.command).toContain("Read");
      }
    }
  });
});

class TestInterruptError extends Data.TaggedError("TestInterruptError")<{
  readonly message: string;
}> {}

function runBreakerScenario(options: {
  readonly key: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerInstances: Record<string, unknown>;
  readonly nullProviderTurnId?: boolean;
  readonly failInterrupt?: boolean;
  readonly events: (ids: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly rootNodeId: NodeId;
    readonly providerThreadId: ProviderThreadId;
    readonly rootProviderTurnId: ProviderTurnId;
  }) => ReadonlyArray<ProviderAdapterV2Event>;
}) {
  return Effect.gen(function* () {
    const threadId = ThreadId.make(`thread:${options.key}`);
    const runId = RunId.make(`run:${options.key}`);
    const rootNodeId = NodeId.make(`node:${options.key}`);
    const attemptId = RunAttemptId.make(`attempt:${options.key}`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${options.key}`);
    const rootProviderTurnId = ProviderTurnId.make(`provider-turn:${options.key}`);
    const providerSessionId = ProviderSessionId.make(`session:${options.key}`);

    const writtenEvents = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
    const interrupts = yield* Ref.make<ReadonlyArray<ProviderAdapterV2InterruptInput>>([]);
    const stoppedSessions = yield* Ref.make<ReadonlyArray<string>>([]);
    const ingestionDone = yield* Deferred.make<void>();
    const queue = yield* Queue.unbounded<ProviderAdapterV2Event, Cause.Done>();

    const testLayer = RunExecutionService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(CheckpointService.CheckpointServiceV2)({
            captureBaseline: () => Effect.void,
          }),
          Layer.mock(EventSink.EventSinkV2)({
            write: (input) =>
              Ref.update(writtenEvents, (current) => [...current, ...input.events]).pipe(
                Effect.as([]),
              ),
            writeWithEffects: (input) =>
              Ref.update(writtenEvents, (current) => [...current, ...input.events]).pipe(
                Effect.as([]),
              ),
            writeIfRunCurrent: () => Effect.succeed({ committed: true, storedEvents: [] }),
            writeIfProviderThreadOwner: () => Effect.succeed({ committed: true, storedEvents: [] }),
          }),
          IdAllocator.layer,
          Layer.mock(ProviderEventIngestor.ProviderEventIngestorV2)({
            ingestNormalized: () => Effect.succeed([]),
          }),
          ServerSettings.layerTest({
            providerInstances: options.providerInstances as never,
          }),
        ),
      ),
    );

    const providerThread: OrchestrationV2ProviderThread = {
      id: providerThreadId,
      driver,
      providerInstanceId: options.providerInstanceId,
      providerSessionId,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    };

    const scenarioEvents = options.events({
      threadId,
      runId,
      rootNodeId,
      providerThreadId,
      rootProviderTurnId,
    });

    yield* Effect.gen(function* () {
      const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
      yield* runExecution.startRootRun({
        commandId: CommandId.make(`command:${options.key}`),
        appThread: { id: threadId } as OrchestrationV2AppThread,
        providerSessionId,
        session: {
          events: Stream.empty,
          subscribeEvents: Effect.succeed({
            events: Stream.fromQueue(queue),
            close: Deferred.succeed(ingestionDone, undefined),
          }),
          startTurn: () =>
            Effect.forEach(scenarioEvents, (event) => Queue.offer(queue, event), {
              discard: true,
            }).pipe(Effect.andThen(Queue.end(queue))),
          interruptTurn: (interruptInput: ProviderAdapterV2InterruptInput) =>
            Ref.update(interrupts, (current) => [...current, interruptInput]).pipe(
              Effect.andThen(
                options.failInterrupt === true
                  ? Effect.fail(new TestInterruptError({ message: "interrupt rejected" }))
                  : Effect.void,
              ),
            ),
        } as unknown as ProviderAdapterV2SessionRuntime,
        stopSession: (detail: string) =>
          Ref.update(stoppedSessions, (current) => [...current, detail]),
        run: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: options.providerInstanceId,
        } as OrchestrationV2Run,
        rootNode: { id: rootNodeId } as OrchestrationV2ExecutionNode,
        checkpointScope: {
          id: CheckpointScopeId.make(`checkpoint-scope:${options.key}`),
        } as OrchestrationV2CheckpointScope,
        providerThread,
        attempt: {
          id: attemptId,
          providerTurnId: options.nullProviderTurnId === true ? null : rootProviderTurnId,
        } as OrchestrationV2RunAttempt,
        attemptId,
        providerTurnOrdinal: 1,
        message: {
          messageId: MessageId.make(`message:${options.key}:user`),
          text: "Run tool test.",
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
        },
        modelSelection: { instanceId: options.providerInstanceId, model: "qwen4-35b-a3b" },
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
          approvalPolicy: "never",
          sandboxPolicy: {
            type: "readOnly",
            access: { type: "fullAccess" },
            networkAccess: false,
          },
        },
      });
    }).pipe(Effect.provide(testLayer));

    const closed = yield* Deferred.await(ingestionDone).pipe(Effect.timeoutOption("2 seconds"));
    assert.isTrue(Option.isSome(closed), "event ingestion fiber did not finish");

    const events = yield* Ref.get(writtenEvents);
    const runUpdated = events.findLast(
      (event): event is Extract<OrchestrationV2DomainEvent, { readonly type: "run.updated" }> =>
        event.type === "run.updated" && event.runId === runId,
    );
    const attemptUpdated = events.findLast(
      (
        event,
      ): event is Extract<OrchestrationV2DomainEvent, { readonly type: "run-attempt.updated" }> =>
        event.type === "run-attempt.updated" && event.runId === runId,
    );
    const errorItem = events.findLast(
      (
        event,
      ): event is Extract<OrchestrationV2DomainEvent, { readonly type: "turn-item.updated" }> =>
        event.type === "turn-item.updated" && event.payload.type === "error",
    );
    return {
      runUpdated,
      attemptUpdated,
      errorItem,
      interrupts: yield* Ref.get(interrupts),
      stoppedSessions: yield* Ref.get(stoppedSessions),
    };
  });
}

const localInstances = {
  local: {
    driver: "claudeAgent",
    displayName: "Local (Qwen4)",
    environment: [{ name: "ANTHROPIC_BASE_URL", value: "http://127.0.0.1:4017", sensitive: false }],
  },
  "claude-2": {
    driver: "claudeAgent",
    displayName: "Claude 2",
  },
};

it.effect(
  "interrupts a local turn and fails the run with only the tool type and first word after 5 identical calls",
  () =>
    Effect.gen(function* () {
      const secretCmd =
        "API_KEY=sk-secret-1234567890abcdef123456 grep -n 'needle' /home/developer/knowledge-base/some/very/long/path/that/exceeds/one/hundred/twenty/chars/file.md";
      const result = yield* runBreakerScenario({
        key: "local-breaker-trips",
        providerInstanceId: ProviderInstanceId.make("local"),
        providerInstances: localInstances,
        events: (ids) =>
          Array.from({ length: 5 }, (_, idx): ProviderAdapterV2Event => ({
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...commandItem({
                id: `item:local-loop:${idx + 1}`,
                ordinal: idx + 1,
                command: secretCmd,
                output: "exit=1",
                exitCode: 1,
              }),
              threadId: ids.threadId,
              runId: ids.runId,
              nodeId: ids.rootNodeId,
              providerThreadId: ids.providerThreadId,
              providerTurnId: ids.rootProviderTurnId,
            },
          })),
      });

      assert.equal(result.interrupts.length, 1);
      assert.equal(result.stoppedSessions.length, 0);
      assert.equal(result.runUpdated?.payload.status, "failed");
      assert.equal(result.attemptUpdated?.payload.status, "failed");
      assert.isDefined(result.errorItem);
      const errorPayload =
        result.errorItem?.payload.type === "error" ? result.errorItem.payload : undefined;
      assert.equal(errorPayload?.failure?.code, "repeated_tool_call");
      assert.equal(errorPayload?.failure?.retryable, false);
      const reason = errorPayload?.failure?.message ?? "";
      assert.equal(
        reason,
        'Stopped after 5 identical calls to command "grep" with the same result.',
      );
      assert.isFalse(reason.includes("sk-secret-1234567890abcdef123456"));
      assert.isFalse(reason.includes("needle"));
      assert.isFalse(reason.includes("knowledge-base"));
    }),
);

it.effect(
  "stops the session when the repeat breaker trips and interruptTurn fails or providerTurnId is null",
  () =>
    Effect.gen(function* () {
      const failedInterrupt = yield* runBreakerScenario({
        key: "local-breaker-interrupt-fails",
        providerInstanceId: ProviderInstanceId.make("local"),
        providerInstances: localInstances,
        failInterrupt: true,
        events: (ids) =>
          Array.from({ length: 5 }, (_, idx): ProviderAdapterV2Event => ({
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...commandItem({
                id: `item:int-fail:${idx + 1}`,
                ordinal: idx + 1,
                command: "grep -n 'same' file.md",
                output: "exit=1",
                exitCode: 1,
              }),
              threadId: ids.threadId,
              runId: ids.runId,
              nodeId: ids.rootNodeId,
              providerThreadId: ids.providerThreadId,
              providerTurnId: ids.rootProviderTurnId,
            },
          })),
      });

      assert.equal(failedInterrupt.interrupts.length, 1);
      assert.equal(failedInterrupt.stoppedSessions.length, 1);
      assert.equal(failedInterrupt.runUpdated?.payload.status, "failed");

      const nullTurnId = yield* runBreakerScenario({
        key: "local-breaker-null-turn-id",
        providerInstanceId: ProviderInstanceId.make("local"),
        providerInstances: localInstances,
        nullProviderTurnId: true,
        events: (ids) =>
          Array.from({ length: 5 }, (_, idx): ProviderAdapterV2Event => ({
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...commandItem({
                id: `item:null-turn:${idx + 1}`,
                ordinal: idx + 1,
                command: "grep -n 'same' file.md",
                output: "exit=1",
                exitCode: 1,
              }),
              threadId: ids.threadId,
              runId: ids.runId,
              nodeId: ids.rootNodeId,
              providerThreadId: ids.providerThreadId,
              providerTurnId: null,
            },
          })),
      });

      assert.equal(nullTurnId.interrupts.length, 0);
      assert.equal(nullTurnId.stoppedSessions.length, 1);
      assert.equal(nullTurnId.runUpdated?.payload.status, "failed");
    }),
);

it.effect("does not trip on a local run when repeated polling tool results change", () =>
  Effect.gen(function* () {
    const result = yield* runBreakerScenario({
      key: "local-polling-changes",
      providerInstanceId: ProviderInstanceId.make("local"),
      providerInstances: localInstances,
      events: (ids) => [
        ...Array.from({ length: 6 }, (_, idx): ProviderAdapterV2Event => ({
          type: "turn_item.updated",
          driver,
          turnItem: {
            ...dynamicToolItem({
              id: `item:poll:${idx + 1}`,
              ordinal: idx + 1,
              toolName: "mcp__t3-code__task_status",
              args: { taskId: "task-1" },
              output: { status: "running", progress: idx + 1 },
            }),
            threadId: ids.threadId,
            runId: ids.runId,
            nodeId: ids.rootNodeId,
            providerThreadId: ids.providerThreadId,
            providerTurnId: ids.rootProviderTurnId,
          },
        })),
        {
          type: "turn.terminal",
          driver,
          providerThreadId: ids.providerThreadId,
          providerTurnId: ids.rootProviderTurnId,
          runOrdinal: 1,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        },
      ],
    });

    assert.equal(result.interrupts.length, 0);
    assert.equal(result.attemptUpdated?.payload.status, "completed");
    assert.equal(result.runUpdated?.payload.status, "waiting");
    assert.isUndefined(result.errorItem);
  }),
);

it.effect("never trips on a cloud run even after 5+ identical tool calls", () =>
  Effect.gen(function* () {
    const result = yield* runBreakerScenario({
      key: "cloud-untouched",
      providerInstanceId: ProviderInstanceId.make("claude-2"),
      providerInstances: localInstances,
      events: (ids) => [
        ...Array.from({ length: 6 }, (_, idx): ProviderAdapterV2Event => ({
          type: "turn_item.updated",
          driver,
          turnItem: {
            ...commandItem({
              id: `item:cloud-loop:${idx + 1}`,
              ordinal: idx + 1,
              command: "grep -n 'same' file.md",
              output: "exit=1",
              exitCode: 1,
            }),
            threadId: ids.threadId,
            runId: ids.runId,
            nodeId: ids.rootNodeId,
            providerThreadId: ids.providerThreadId,
            providerTurnId: ids.rootProviderTurnId,
          },
        })),
        {
          type: "turn.terminal",
          driver,
          providerThreadId: ids.providerThreadId,
          providerTurnId: ids.rootProviderTurnId,
          runOrdinal: 1,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        },
      ],
    });

    assert.equal(result.interrupts.length, 0);
    assert.equal(result.attemptUpdated?.payload.status, "completed");
    assert.equal(result.runUpdated?.payload.status, "waiting");
    assert.isUndefined(result.errorItem);
  }),
);
