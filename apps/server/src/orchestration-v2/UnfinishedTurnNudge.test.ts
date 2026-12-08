import { assert, describe, it } from "@effect/vitest";
import { unfinishedTurnMessageId, type OrchestrationV2Run } from "@t3tools/contracts";

import {
  claimsUnfinishedWork,
  followedUpSinceLatestRequest,
  unfinishedTurnFollowup,
} from "./UnfinishedTurnNudge.ts";

type RunInput = Pick<OrchestrationV2Run, "id" | "status" | "userMessageId">;
const run = (status: OrchestrationV2Run["status"], userMessageId = "message:1"): RunInput =>
  ({ id: "run:2", status, userMessageId }) as RunInput;
const decide = (input: Partial<Parameters<typeof unfinishedTurnFollowup>[0]>) =>
  unfinishedTurnFollowup({
    run: run("completed"),
    finalReply: "Underway: the invoice evidence refresh and final review are running.",
    hasPendingContinuation: false,
    alreadyFollowedUp: false,
    existingMessageIds: new Set(),
    ...input,
  });

describe("claimsUnfinishedWork", () => {
  it("reads replies that end with work still going on", () => {
    for (const reply of [
      "Underway: the invoice evidence refresh and final bank-matching review are running.",
      "Both PRs are open. I'll send the explicit slot handoff to thread `70673086`.",
      "I’ve also started resolving the classification and coverage requirements.",
      "Server type repairs and CI are still running; nothing has been deployed or restarted.",
      "I'm now checking that the release keeps the newer server changes.",
      "Invoice-attribution work also continues.",
      "CI is still running at https://github.com/o/r/actions?query=branch%3Afix.",
    ]) {
      assert.isTrue(claimsUnfinishedWork(reply), reply);
    }
  });

  it("leaves finished replies, questions and requests to the person alone", () => {
    for (const reply of [
      "Merged #12. All 48 tests pass.",
      "Review is complete; 35 tests passed. No further work underway.",
      "Nothing is running and nothing was deployed.",
      "Done. The dev server is running on port 3000.",
      "The docs are current. I'll update the changelog too if you want.",
      "Which thread do you mean, and is a sidebar filter selected?",
      "Store the keys in the secret store, then tell me where they're stored. I'll retrieve the voice lists.",
      "",
    ]) {
      assert.isFalse(claimsUnfinishedWork(reply), reply);
    }
  });

  it("only reads the closing lines", () => {
    const early = `I'll check the logs first. ${"The logs show a clean run. ".repeat(30)}Done.`;
    assert.isFalse(claimsUnfinishedWork(early));
  });
});

describe("unfinishedTurnFollowup", () => {
  it("follows up once on a completed run whose reply says work is under way", () => {
    assert.deepStrictEqual(decide({}), {
      messageId: unfinishedTurnMessageId("run:2"),
      text: decide({})!.text,
    });
  });

  it("does nothing when something else will continue the thread", () => {
    assert.isNull(decide({ hasPendingContinuation: true }));
  });

  it("follows up once per request, however many delegated wakes follow it", () => {
    assert.isNull(decide({ alreadyFollowedUp: true }));
    const request = { id: "message:1", createdAt: 1, isWake: false };
    const followup = { id: unfinishedTurnMessageId("run:1"), createdAt: 2, isWake: true };
    const wake = { id: "message:delegated", createdAt: 3, isWake: true };
    assert.isFalse(followedUpSinceLatestRequest([request]));
    assert.isTrue(followedUpSinceLatestRequest([request, followup, wake]));
    // A new request, from a person or a schedule, earns its own follow-up.
    const next = { id: "message:2", createdAt: 4, isWake: false };
    assert.isFalse(followedUpSinceLatestRequest([request, followup, wake, next]));
  });

  it("never follows up a follow-up, or twice for the same run", () => {
    assert.isNull(decide({ run: run("completed", unfinishedTurnMessageId("run:1")) }));
    assert.isNull(decide({ existingMessageIds: new Set([unfinishedTurnMessageId("run:2")]) }));
  });

  it("leaves runs that did not complete, and replies that are finished", () => {
    for (const status of ["failed", "interrupted", "cancelled", "waiting"] as const) {
      assert.isNull(decide({ run: run(status) }));
    }
    assert.isNull(decide({ finalReply: null }));
    assert.isNull(decide({ finalReply: "Done; all checks pass." }));
  });
});
