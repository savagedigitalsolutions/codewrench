import { assert, describe, it } from "@effect/vitest";
import { MessageId, RunId, type OrchestrationV2Run } from "@t3tools/contracts";

import {
  REPLY_FOLD_WINDOW_MS,
  replyLabelChanges,
  resolveReplyLabels,
  type ReplyRun,
} from "./ReplySurfacing.ts";

const MINUTE = 60_000;
const run = (
  name: string,
  status: OrchestrationV2Run["status"],
  isWake: boolean,
  atMinute: number | null,
  text = "The film is ready for your look.",
): ReplyRun => ({
  id: RunId.make(name),
  status,
  isWake,
  reply:
    atMinute === null
      ? null
      : { id: MessageId.make(`${name}:reply`), createdAtMs: atMinute * MINUTE, text },
});
const labels = (runs: ReadonlyArray<ReplyRun>) => Object.fromEntries(resolveReplyLabels(runs));

describe("resolveReplyLabels", () => {
  it("shows the last reply of every kind of ended turn", () => {
    for (const status of ["completed", "waiting", "failed", "interrupted", "cancelled"] as const) {
      assert.deepEqual(labels([run("a", status, true, 0)]), { "a:reply": "conversation" }, status);
    }
  });

  it("leaves a turn that has not ended to its stored label", () => {
    for (const status of ["queued", "preparing", "starting", "running"] as const) {
      assert.deepEqual(labels([run("a", status, true, 0)]), {}, status);
    }
    assert.deepEqual(labels([run("a", "rolled_back", true, 0)]), {});
  });

  it("folds an earlier wake reply into a burst and keeps the newest", () => {
    assert.deepEqual(labels([run("a", "completed", true, 0), run("b", "completed", true, 10)]), {
      "a:reply": "activity",
      "b:reply": "conversation",
    });
  });

  it("keeps wake replies further apart than the window", () => {
    const apart = REPLY_FOLD_WINDOW_MS / MINUTE + 1;
    assert.deepEqual(labels([run("a", "completed", true, 0), run("b", "waiting", true, apart)]), {
      "a:reply": "conversation",
      "b:reply": "conversation",
    });
  });

  it("never folds a reply that asks the owner something", () => {
    const asks = run("a", "completed", true, 0, "Which cut should go out, the first or second?");
    assert.equal(labels([asks, run("b", "completed", true, 1)])["a:reply"], "conversation");
  });

  it("never lets a failed or stopped turn replace a whole reply", () => {
    for (const status of ["failed", "interrupted", "cancelled"] as const) {
      assert.equal(
        labels([run("a", "completed", true, 0), run("b", status, true, 1)])["a:reply"],
        "conversation",
        status,
      );
    }
  });

  it("keeps an owner's message between two wake replies", () => {
    assert.deepEqual(
      labels([
        run("a", "completed", true, 0),
        run("b", "completed", false, 1),
        run("c", "completed", true, 2),
      ]),
      { "a:reply": "conversation", "b:reply": "conversation", "c:reply": "conversation" },
    );
    // The owner's run has not replied yet, and still separates the two.
    assert.equal(
      labels([run("a", "completed", true, 0), run("b", "running", false, null)])["a:reply"],
      "conversation",
    );
  });

  it("looks past wake runs that said nothing", () => {
    assert.equal(
      labels([
        run("a", "completed", true, 0),
        run("b", "completed", true, null),
        run("c", "completed", true, 2),
      ])["a:reply"],
      "activity",
    );
  });

  it("keeps the newest wake reply while the next wake is still running", () => {
    assert.equal(
      labels([run("a", "completed", true, 0), run("b", "running", true, 1)])["a:reply"],
      "conversation",
    );
  });
});

describe("replyLabelChanges", () => {
  const message = (name: string, runId: string, presentation?: "activity" | "conversation") => ({
    id: MessageId.make(name),
    runId: RunId.make(runId),
    presentation,
  });

  it("promotes this run's reply and folds the reply it replaced", () => {
    const changes = replyLabelChanges({
      runId: RunId.make("b"),
      labels: new Map([
        ["a:reply", "activity"],
        ["b:reply", "conversation"],
      ]),
      messages: [message("a:reply", "a", "conversation"), message("b:reply", "b", "activity")],
    });
    assert.deepEqual(Object.fromEntries(changes), {
      "a:reply": "activity",
      "b:reply": "conversation",
    });
  });

  it("does not rewrite old runs, or anything already right", () => {
    const changes = replyLabelChanges({
      runId: RunId.make("b"),
      labels: new Map([
        ["a:reply", "conversation"],
        ["b:reply", "conversation"],
      ]),
      messages: [message("a:reply", "a", "activity"), message("b:reply", "b", "conversation")],
    });
    assert.equal(changes.size, 0);
  });
});
