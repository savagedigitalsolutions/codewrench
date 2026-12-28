import type { OrchestrationV2Run, OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  resumableRun,
  threadFailureReason,
  worktreeWasNotCreated,
  WORKTREE_NOT_CREATED_CODE,
} from "./orchestrationV2ThreadError.ts";

const run = (ordinal: number, status: OrchestrationV2Run["status"]) =>
  ({
    id: `run-${ordinal}`,
    ordinal,
    status,
    startedAt: "started",
  }) as unknown as OrchestrationV2Run;

describe("resumableRun", () => {
  it("offers Continue after any failure or stop, and never past a later run", () => {
    expect(resumableRun([run(1, "failed")])?.id).toBe("run-1");
    expect(resumableRun([run(1, "interrupted")])?.id).toBe("run-1");
    expect(resumableRun([run(1, "failed"), run(2, "completed")])).toBeNull();
    // A queued follow-up has not started, so the failed run is still the one to continue.
    expect(resumableRun([run(1, "failed"), run(2, "queued")])?.id).toBe("run-1");
  });

  it("offers Continue on a run a server restart cut, but not on one someone cancelled", () => {
    const cut = { ...run(1, "cancelled"), stoppedByRestart: true } as OrchestrationV2Run;
    expect(resumableRun([cut])?.id).toBe("run-1");
    expect(resumableRun([run(1, "cancelled")])).toBeNull();
  });
});

describe("worktreeWasNotCreated", () => {
  const error = (runOrdinal: number, code: string | null) =>
    ({
      type: "error",
      status: "failed",
      runId: `run-${runOrdinal}`,
      nodeId: "root",
      updatedAt: DateTime.makeUnsafe("2026-12-19T12:00:00.000Z"),
      failure: { class: "validation_error", message: "No.", code, retryable: false },
    }) as unknown as OrchestrationV2TurnItem;
  const rooted = (ordinal: number, status: OrchestrationV2Run["status"]) =>
    ({ ...run(ordinal, status), rootNodeId: "root" }) as OrchestrationV2Run;
  const failed = {
    thread: { worktreePath: null },
    runs: [rooted(1, "failed"), rooted(2, "queued")],
    turnItems: [error(1, WORKTREE_NOT_CREATED_CODE)],
  };

  it("holds while the thread has no worktree and nothing newer ran", () => {
    expect(worktreeWasNotCreated(failed)).toBe(true);
    expect(worktreeWasNotCreated({ ...failed, thread: { worktreePath: "/tmp/w" } })).toBe(false);
    expect(
      worktreeWasNotCreated({ ...failed, runs: [rooted(1, "failed"), rooted(2, "completed")] }),
    ).toBe(false);
  });

  it("leaves every other failure alone", () => {
    expect(worktreeWasNotCreated({ ...failed, turnItems: [error(1, null)] })).toBe(false);
  });
});

describe("threadFailureReason", () => {
  it("names the cause in plain words", () => {
    expect(threadFailureReason("transport_error", "socket hang up").title).toBe(
      "Could not reach the provider",
    );
    expect(threadFailureReason("usage_limit", "Plan limit reached.").title).toBe(
      "Out of usage on this account",
    );
    expect(threadFailureReason(null, "Something odd").title).toBe("The run stopped with an error");
  });

  it("offers sign-in only when the error says the provider is signed out", () => {
    expect(threadFailureReason("provider_error", "Invalid API key · Please run /login")).toEqual({
      title: "The provider is signed out",
      signIn: true,
    });
    expect(threadFailureReason("unknown", "Error 401 Unauthorized").signIn).toBe(true);
    expect(threadFailureReason("provider_error", "Overloaded").signIn).toBe(false);
  });
});
