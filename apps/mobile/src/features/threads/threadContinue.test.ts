import type { OrchestrationV2Run, OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { continueRunTarget as target } from "./threadContinue";

const run = (ordinal: number, status: string) =>
  ({
    id: `run-${ordinal}`,
    ordinal,
    status,
    startedAt: "2026-11-10T10:00:00.000Z",
  }) as never as OrchestrationV2Run;

const thread = (overrides: Record<string, unknown> = {}) =>
  ({
    archivedAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    runtime: { status: "interrupted", lastError: null, lastErrorClass: null },
    source: {},
    ...overrides,
  }) as never;

const continueRunTarget = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  of: never,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem> = [],
) => target(runs, of, turnItems);

describe("continueRunTarget", () => {
  it("offers the latest stopped or failed run, and says why", () => {
    expect(continueRunTarget([run(1, "completed"), run(2, "interrupted")], thread())).toMatchObject(
      { run: { id: "run-2" }, reason: "Stopped" },
    );
    expect(
      continueRunTarget([run(2, "interrupted")], thread({ source: { stoppedByRestart: true } }))
        ?.reason,
    ).toBe("Stopped by a restart");
    expect(continueRunTarget([run(3, "failed")], thread())?.run?.id).toBe("run-3");
  });

  it("offers nothing when the latest run finished, or something else comes first", () => {
    expect(continueRunTarget([run(2, "interrupted"), run(3, "completed")], thread())).toBeNull();
    expect(continueRunTarget([run(2, "failed")], thread({ archivedAt: "2026-11-10" }))).toBeNull();
    expect(continueRunTarget([run(2, "failed")], thread({ hasPendingUserInput: true }))).toBeNull();
    expect(
      continueRunTarget(
        [run(2, "failed")],
        thread({
          runtime: { status: "failed", lastError: "limit", lastErrorClass: "usage_limit" },
        }),
      ),
    ).toBeNull();
  });

  it("says why but offers no Continue when the thread's worktree was never created", () => {
    const failed = { ...run(1, "failed"), rootNodeId: "root" } as OrchestrationV2Run;
    const item = {
      type: "error",
      status: "failed",
      runId: "run-1",
      nodeId: "root",
      updatedAt: DateTime.makeUnsafe("2026-12-19T12:00:00.000Z"),
      failure: { class: "validation_error", message: "No.", code: "worktree_not_created" },
    } as never as OrchestrationV2TurnItem;
    expect(continueRunTarget([failed], thread({ worktreePath: null }), [item])).toEqual({
      run: null,
      reason: "The worktree was not created. Start a new thread to try again.",
    });
    expect(continueRunTarget([failed], thread({ worktreePath: "/tmp/w" }), [item])?.run?.id).toBe(
      "run-1",
    );
  });
});
