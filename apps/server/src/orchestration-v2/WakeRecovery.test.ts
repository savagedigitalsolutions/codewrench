import { assert, describe, it } from "@effect/vitest";
import { MessageId, RunId, wakeRetryMessageId } from "@t3tools/contracts";

import {
  WAKE_INTERRUPTED_CODE,
  RUN_PRODUCED_NOTHING_CODE,
  isProviderWake,
  stoppedSinceLatestRequest,
  wakeRetry,
} from "./WakeRecovery.ts";

const run = { id: RunId.make("run:wake"), status: "failed" as const };
const retry = (overrides: Partial<Parameters<typeof wakeRetry>[0]> = {}) =>
  wakeRetry({
    run,
    detail: "SUB_FINAL_REPORT",
    failure: { class: "provider_error", code: RUN_PRODUCED_NOTHING_CODE },
    stoppedByUser: false,
    hasLaterRun: false,
    existingMessageIds: new Set(),
    ...overrides,
  });

describe("wake retry", () => {
  it("retries an empty, interrupted or transport-failed wake once", () => {
    assert.equal(retry()?.messageId, wakeRetryMessageId(run.id));
    assert.include(retry()?.text, "SUB_FINAL_REPORT");
    assert.isNotNull(retry({ run: { ...run, status: "interrupted" }, failure: undefined }));
    assert.isNotNull(retry({ failure: { class: "transport_error", code: WAKE_INTERRUPTED_CODE } }));
  });

  it("leaves everything else alone", () => {
    assert.isNull(retry({ run: { ...run, status: "completed" } }));
    assert.isNull(retry({ failure: { class: "usage_limit", code: "limit" } }));
    assert.isNull(retry({ stoppedByUser: true }));
    assert.isNull(retry({ hasLaterRun: true }));
    assert.isNull(retry({ existingMessageIds: new Set([wakeRetryMessageId(run.id)]) }));
  });
});

describe("Stop before a wake", () => {
  const requestId = MessageId.make("request");
  const wakeId = MessageId.make("wake");
  const runs = [
    { id: RunId.make("run:1"), ordinal: 1, userMessageId: requestId },
    { id: RunId.make("run:2"), ordinal: 2, userMessageId: wakeId },
    { id: RunId.make("run:3"), ordinal: 3, userMessageId: MessageId.make("later") },
  ];
  const messages = [
    { id: requestId, createdBy: "user" as const, creationSource: "web" as const },
    { id: wakeId, createdBy: "agent" as const, creationSource: "provider" as const },
  ];
  const stopped = (stopItems: ReadonlyArray<{ readonly runId: string | null }>, ordinal: number) =>
    stoppedSinceLatestRequest({ runs, messages, stopItems, beforeOrdinal: ordinal });

  it("counts a Stop on the request or on a wake after it", () => {
    assert.isTrue(stopped([{ runId: "run:1" }], 3));
    assert.isTrue(stopped([{ runId: "run:2" }], 3));
  });

  it("ignores a Stop from before the request, and no Stop at all", () => {
    assert.isFalse(stopped([{ runId: "run:1" }], 4));
    assert.isFalse(stopped([], 3));
  });

  it("tells a wake from a person", () => {
    assert.isTrue(isProviderWake(messages[1]!));
    assert.isFalse(isProviderWake(messages[0]!));
    assert.isFalse(isProviderWake({ createdBy: "agent", creationSource: "server" }));
  });
});
