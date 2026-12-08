import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  promptTooLongRecoveryMessageId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";

import { hasMissingNativeCompaction } from "./CompactionRecovery.ts";
import { earlierNativeSessionCandidates } from "./NativeSessionRecovery.ts";

const providerThreadId = ProviderThreadId.make("provider-thread");
const providerThread = (nativeId: string) =>
  ({
    id: providerThreadId,
    nativeThreadRef: { nativeId },
  }) as unknown as OrchestrationV2ProviderThread;

type Session = {
  readonly nativeId: string;
  readonly ranModel?: boolean;
  readonly messageId?: string;
};

/** One run per session, oldest first, and the current run after them. */
function projectionOf(sessions: ReadonlyArray<Session>) {
  const runs = sessions.map(
    (session, index) =>
      ({
        id: RunId.make(`run:${index + 1}`),
        ordinal: index + 1,
        userMessageId: MessageId.make(session.messageId ?? `message:${index + 1}`),
        status: "completed",
        activeAttemptId: RunAttemptId.make(`attempt:${index + 1}`),
        providerThreadId,
      }) as OrchestrationV2Run,
  );
  const attempts = sessions.map((session, index) => ({
    id: RunAttemptId.make(`attempt:${index + 1}`),
    runId: RunId.make(`run:${index + 1}`),
    providerThreadId,
    nativeThreadId: session.nativeId,
  }));
  const providerTurns = sessions.flatMap((session, index) =>
    session.ranModel === true
      ? [{ runAttemptId: RunAttemptId.make(`attempt:${index + 1}`), tokenUsage: { usedTokens: 1 } }]
      : [],
  );
  return {
    runs,
    attempts,
    providerTurns,
    contextHandoffs: [],
  } as unknown as Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "attempts" | "providerTurns" | "contextHandoffs"
  >;
}

const candidates = (
  sessions: ReadonlyArray<Session>,
  overrides: Partial<Parameters<typeof earlierNativeSessionCandidates>[0]> = {},
) =>
  earlierNativeSessionCandidates({
    projection: projectionOf(sessions),
    providerThread: providerThread(sessions.at(-1)!.nativeId),
    run: { ordinal: sessions.length + 1 } as OrchestrationV2Run,
    lostNativeIds: new Set(),
    ...overrides,
  }).map((candidate) => candidate.nativeId);

describe("earlier native sessions", () => {
  it("offers the session behind one that never reached the model", () => {
    assert.deepEqual(candidates([{ nativeId: "real", ranModel: true }, { nativeId: "empty" }]), [
      "real",
    ]);
  });

  it("walks back through every empty session, and no further than one that ran", () => {
    assert.deepEqual(
      candidates([
        { nativeId: "old", ranModel: true },
        { nativeId: "real", ranModel: true },
        { nativeId: "empty-1" },
        { nativeId: "empty-2" },
      ]),
      ["empty-1", "real"],
    );
  });

  it("offers nothing when the lost session had real work", () => {
    assert.deepEqual(
      candidates([
        { nativeId: "real", ranModel: true },
        { nativeId: "lost", ranModel: true },
      ]),
      [],
    );
  });

  it("never goes back past a session left because it could not run", () => {
    assert.deepEqual(
      candidates([
        { nativeId: "too-long", ranModel: true },
        { nativeId: "summary", messageId: promptTooLongRecoveryMessageId("fresh", "run:1") },
        { nativeId: "empty" },
      ]),
      ["summary"],
    );
  });

  it("skips what this run already lost, and stops at uncertain history", () => {
    assert.deepEqual(
      candidates([{ nativeId: "real", ranModel: true }, { nativeId: "lost" }, { nativeId: "b" }], {
        lostNativeIds: new Set(["lost"]),
      }),
      ["real"],
    );
    const sessions = [{ nativeId: "real", ranModel: true }, { nativeId: "empty" }];
    assert.deepEqual(
      candidates(sessions, {
        projection: {
          ...projectionOf(sessions),
          contextHandoffs: [
            { delivery: { nativeThreadId: "real", status: "pending" } },
          ] as unknown as OrchestrationV2ThreadProjection["contextHandoffs"],
        },
      }),
      [],
    );
  });
});

describe("compaction on a missing native session", () => {
  const nativeId = "gone";
  const failedRun = {
    id: RunId.make("run:1"),
    ordinal: 1,
    status: "failed",
    providerThreadId,
    activeAttemptId: RunAttemptId.make("attempt:1"),
  } as OrchestrationV2Run;
  const failure = (message: string) =>
    ({
      type: "error",
      runId: failedRun.id,
      failure: { message },
    }) as unknown as OrchestrationV2TurnItem;
  const missing = (turnItems: ReadonlyArray<OrchestrationV2TurnItem>) =>
    hasMissingNativeCompaction({
      projection: {
        runs: [failedRun],
        attempts: [
          { id: failedRun.activeAttemptId, nativeThreadId: nativeId },
        ] as unknown as OrchestrationV2ThreadProjection["attempts"],
        turnItems: [...turnItems],
      },
      providerThread: providerThread(nativeId),
      run: { ordinal: 2 } as OrchestrationV2Run,
    });

  it("applies when an ordinary message found the session gone", () => {
    // Lead Nurture: "is this done yet?" failed, then /compact opened an empty session.
    assert.isTrue(missing([failure(`No conversation found with session ID: ${nativeId}`)]));
  });

  it("never applies to an unrelated failure", () => {
    assert.isFalse(missing([failure("Network error")]));
    assert.isFalse(missing([failure("No conversation found with session ID: other")]));
  });
});
