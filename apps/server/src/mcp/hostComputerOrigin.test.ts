import { describe, expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  ThreadManagementService,
  type ThreadManagementServiceShape,
} from "../orchestration-v2/ThreadManagementService.ts";
import { keepTogetherMessageId } from "../orchestration-v2/ThreadSplit.ts";
import { readRunOrigin, runStartedBy } from "./hostComputerOrigin.ts";
import { type OriginRecords, wantsFreshToken } from "./hostComputerRuns.ts";

const RUN = RunId.make("run-1");
const ATTEMPT = RunAttemptId.make("attempt-1");
const FIRST = MessageId.make("message-1");

const run = (overrides: Partial<OrchestrationV2Run> = {}) =>
  ({
    id: RUN,
    ordinal: 1,
    userMessageId: FIRST,
    activeAttemptId: ATTEMPT,
    status: "running",
    startedAt: DateTime.makeUnsafe("2026-12-21T15:00:00.000Z"),
    completedAt: null,
    ...overrides,
  }) as OrchestrationV2Run;

const message = (overrides: Partial<OrchestrationV2ConversationMessage> = {}) =>
  ({
    id: FIRST,
    runId: RUN,
    role: "user",
    text: "Tidy my downloads",
    createdBy: "user",
    creationSource: "web",
    ownerWroteAt: DateTime.makeUnsafe("2026-12-21T15:00:00.000Z"),
    ...overrides,
  }) as OrchestrationV2ConversationMessage;

const attempt = (overrides: Partial<OrchestrationV2RunAttempt> = {}) =>
  ({
    id: ATTEMPT,
    runId: RUN,
    reason: "initial",
    status: "running",
    ...overrides,
  }) as OrchestrationV2RunAttempt;

const origin = (input: {
  readonly runs?: ReadonlyArray<OrchestrationV2Run>;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly attempts?: ReadonlyArray<OrchestrationV2RunAttempt>;
}) =>
  runStartedBy(
    {
      runs: input.runs ?? [run()],
      messages: input.messages ?? [message()],
      attempts: input.attempts ?? [attempt()],
    },
    0,
  );

const LATER = MessageId.make("message-2");
const PARENT = {
  parentRunId: RunId.make("run-parent"),
  taskId: NodeId.make("task-1"),
};
const COHORT = { parentRunId: RUN, generation: 1, taskIds: [NodeId.make("task-1")] };
const NOTIFICATION: NonNullable<OrchestrationV2ConversationMessage["notification"]> = {
  source: { kind: "background_task" },
  outcome: "updated",
  summary: "Background activity updated",
};

/** Every way a message can reach a thread without the owner having written it there. */
const RELAYED: ReadonlyArray<readonly [string, Partial<OrchestrationV2ConversationMessage>]> = [
  ["a scheduled task made in the web app", { scheduledTaskId: ScheduledTaskId.make("task") }],
  [
    "a delegated child's task",
    { createdBy: "agent", creationSource: "mcp", senderThreadId: ThreadId.make("parent") },
  ],
  ["another agent's message", { createdBy: "agent", creationSource: "mcp" }],
  ["a message naming a sending thread", { senderThreadId: ThreadId.make("other") }],
  [
    "a monitor or task notification",
    { createdBy: "agent", creationSource: "provider", notification: NOTIFICATION },
  ],
  ["a notification with the owner's provenance", { notification: NOTIFICATION }],
  ["a delegated task's follow-up", { delegatedFollowup: PARENT }],
  ["a delegated task's completion", { delegatedCompletion: COHORT }],
  ["a server job writing as the user", { creationSource: "server" }],
  ["a provider's echo", { creationSource: "provider" }],
  ["the voice Director relaying a request", { createdBy: "agent", creationSource: "mobile" }],
  ["the system", { createdBy: "system", creationSource: "server" }],
  ["an owner's queued message an agent rewrote", { editedByAgent: true }],
  ["a paired guest's message, typed in the web app", { ownerWroteAt: undefined }],
  [
    "a paired guest's message, typed on a phone",
    { creationSource: "mobile", ownerWroteAt: undefined },
  ],
];

describe("runStartedBy", () => {
  it.each(["web", "mobile"] as const)("is owner for the owner's own %s message", (source) => {
    expect(origin({ messages: [message({ creationSource: source })] })).toBe("owner");
  });

  it("stays owner when the owner adds to their own run", () => {
    expect(
      origin({
        messages: [message(), message({ id: LATER })],
        attempts: [attempt({ reason: "steering_restart" })],
      }),
    ).toBe("owner");
  });

  it.each(RELAYED)("is automation for %s", (_name, overrides) => {
    expect(origin({ messages: [message(overrides)] })).toBe("automation");
  });

  it.each(RELAYED)("becomes automation once the owner's run receives %s", (_name, overrides) => {
    expect(origin({ messages: [message(), message({ ...overrides, id: LATER })] })).toBe(
      "automation",
    );
  });

  it("stays automation when the owner adds to a run something else started", () => {
    expect(
      origin({
        messages: [
          message({ scheduledTaskId: ScheduledTaskId.make("task") }),
          message({ id: LATER }),
        ],
      }),
    ).toBe("automation");
  });

  it("is automation for the copy that Keep Together sends", () => {
    const id = keepTogetherMessageId("message-0");
    expect(origin({ runs: [run({ userMessageId: id })], messages: [message({ id })] })).toBe(
      "automation",
    );
  });

  it.each([
    ["resumed after a restart", { restartContinuationOfRunId: RunId.make("run-0") }],
    ["continued after a limit or recovery", { continuationOfRunId: RunId.make("run-0") }],
  ] as const)("is automation for a run %s", (_name, overrides) => {
    expect(origin({ runs: [run(overrides)] })).toBe("automation");
  });

  it("stays the owner's after the run hands tasks to other agents", () => {
    const delegatedCompletion: NonNullable<OrchestrationV2Run["delegatedCompletion"]> = {
      disposition: "open",
      nextGeneration: 2,
      delivery: null,
    };
    expect(origin({ runs: [run({ delegatedCompletion })] })).toBe("owner");
  });

  it.each(["provider_recovery", "retry"] as const)("is automation after a %s", (reason) => {
    expect(origin({ attempts: [attempt({ reason })] })).toBe("automation");
  });

  it("judges the run making the call, not the owner's earlier runs", () => {
    const earlier = run({ id: RunId.make("run-0"), status: "completed", userMessageId: LATER });
    expect(
      origin({
        runs: [earlier, run({ ordinal: 2 })],
        messages: [
          message({ id: LATER, runId: earlier.id }),
          message({ createdBy: "agent", creationSource: "server" }),
        ],
      }),
    ).toBe("automation");
  });

  it("ignores the owner's messages still waiting in the queue", () => {
    const queued = run({
      id: RunId.make("run-2"),
      ordinal: 2,
      status: "queued",
      startedAt: null,
    });
    expect(
      origin({
        runs: [run(), { ...queued, userMessageId: LATER }],
        messages: [
          message({ createdBy: "agent", creationSource: "mcp" }),
          message({ id: LATER, runId: queued.id }),
        ],
      }),
    ).toBe("automation");
  });

  it("is automation when it cannot tell", () => {
    expect(origin({ runs: [] })).toBe("automation");
    expect(origin({ runs: [run({ status: "completed" })] })).toBe("automation");
    expect(origin({ runs: [run(), run({ id: RunId.make("run-2"), ordinal: 2 })] })).toBe(
      "automation",
    );
    expect(origin({ messages: [] })).toBe("automation");
    expect(origin({ attempts: [] })).toBe("automation");
  });
});

describe("an earlier run on the same token", () => {
  const TOKEN_ISSUED = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-21T14:00:00.000Z"));
  const EARLIER = RunId.make("run-0");
  const EARLIER_MESSAGE = MessageId.make("message-0");
  const at = (time: string) => DateTime.makeUnsafe(`2026-12-21T${time}:00.000Z`);
  const SCHEDULED = { scheduledTaskId: ScheduledTaskId.make("task") };

  /** The owner writes at 3 PM in a thread where an earlier run started at 1 PM. */
  const thread = (
    earlier: Partial<OrchestrationV2Run>,
    from: Partial<OrchestrationV2ConversationMessage> = SCHEDULED,
  ): OriginRecords => ({
    runs: [
      run({
        id: EARLIER,
        ordinal: 0,
        userMessageId: EARLIER_MESSAGE,
        status: "completed",
        startedAt: at("13:00"),
        completedAt: at("14:30"),
        ...earlier,
      }),
      run(),
    ],
    messages: [message({ id: EARLIER_MESSAGE, runId: EARLIER, ...from }), message()],
    attempts: [attempt({ id: RunAttemptId.make("attempt-0"), runId: EARLIER }), attempt()],
  });
  const after = (
    earlier: Partial<OrchestrationV2Run>,
    from?: Partial<OrchestrationV2ConversationMessage>,
    tokenIssuedAt = TOKEN_ISSUED,
  ) => runStartedBy(thread(earlier, from), tokenIssuedAt);

  it("asks the owner after a scheduled run ended, since a process it left may still hold the token", () => {
    // Nothing the server can see is running: a detached process leaves no record.
    expect(after({})).toBe("automation");
    expect(after({ status: "failed" })).toBe("automation");
    expect(after({ completedAt: at("14:00") })).toBe("automation");
  });

  it("asks while automation's run has no recorded end", () => {
    expect(after({ completedAt: null })).toBe("automation");
  });

  it.each(RELAYED)("asks after a run started by %s", (_name, from) => {
    expect(after({}, from)).toBe("automation");
  });

  it("asks after the owner's own run was continued without them", () => {
    expect(after({ continuationOfRunId: RunId.make("run-before") }, {})).toBe("automation");
  });

  it("is the owner's again once a new provider session has a new token", () => {
    expect(after({}, SCHEDULED, DateTime.toEpochMillis(at("14:45")))).toBe("owner");
    expect(after({ completedAt: at("13:30") })).toBe("owner");
  });

  it("stays the owner's after their own earlier runs", () => {
    expect(after({}, {})).toBe("owner");
    expect(after({ completedAt: null }, {})).toBe("owner");
  });

  it("ignores automation's run that was cancelled before it started", () => {
    expect(after({ status: "cancelled", startedAt: null })).toBe("owner");
  });

  describe("a new token before the owner's run starts", () => {
    const wants = (records: OriginRecords, tokenIssuedAt = TOKEN_ISSUED) =>
      wantsFreshToken(records, RUN, tokenIssuedAt);

    it.each(RELAYED)("is wanted after a run started by %s", (_name, from) => {
      expect(wants(thread({}, from))).toBe(true);
    });

    it("is not wanted when the token is already the owner's", () => {
      expect(wants(thread({}, {}))).toBe(false);
      expect(wants(thread({}), DateTime.toEpochMillis(at("14:45")))).toBe(false);
    });

    it("is not wanted while automation's run is still open, since it would not help", () => {
      expect(wants(thread({ completedAt: null }))).toBe(false);
    });

    it("is not wanted for a run that is not the owner's, whatever they added to it", () => {
      const woken = thread({});
      const steered = message({ id: MessageId.make("message-2") });
      expect(
        wants({
          ...woken,
          messages: [woken.messages[0]!, message(SCHEDULED), steered],
        }),
      ).toBe(false);
      expect(wants({ ...woken, runs: [] })).toBe(false);
    });

    it("is not wanted for the owner's run once it is under way", () => {
      const restarting = thread({});
      expect(
        wants({
          ...restarting,
          attempts: [
            ...restarting.attempts,
            attempt({ id: RunAttemptId.make("attempt-2"), reason: "steering_restart" }),
          ],
        }),
      ).toBe(false);
    });
  });
});

describe("readRunOrigin", () => {
  const read = (getThreadRecords: unknown) =>
    readRunOrigin({ threadId: ThreadId.make("thread-1"), issuedAt: 0 }).pipe(
      Effect.provide(
        Layer.mock(ThreadManagementService)({
          getThreadRecords: getThreadRecords as ThreadManagementServiceShape["getThreadRecords"],
        }),
      ),
    );

  it.effect("reads the calling thread", () =>
    Effect.gen(function* () {
      const asked: Array<unknown> = [];
      const result = yield* read((threadId: string, fields: unknown) => {
        asked.push([threadId, fields]);
        return Effect.succeed({
          runs: [run()],
          messages: [
            // Promoted from the queue at 3:07 PM; the owner wrote it at 3:05 PM.
            message({
              id: LATER,
              createdAt: DateTime.makeUnsafe("2026-12-21T15:07:00.000Z"),
              ownerWroteAt: DateTime.makeUnsafe("2026-12-21T15:05:00.000Z"),
            }),
            message(),
            message({
              id: MessageId.make("message-queued"),
              runId: RunId.make("run-queued"),
              ownerWroteAt: DateTime.makeUnsafe("2026-12-21T15:09:00.000Z"),
            }),
          ],
          attempts: [attempt()],
        });
      });
      // The newest message in this run, not one still waiting for the next.
      expect(result).toEqual({ startedBy: "owner", ownerMessageAt: "2026-12-21T15:05:00.000Z" });
      expect(asked).toEqual([["thread-1", ["runs", "messages", "attempts"]]]);
    }),
  );

  it.effect("counts a failed read as automation", () =>
    Effect.gen(function* () {
      expect(yield* read(() => Effect.fail("offline"))).toEqual({
        startedBy: "automation",
      });
    }),
  );
});
