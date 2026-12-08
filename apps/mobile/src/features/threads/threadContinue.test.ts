import type { OrchestrationV2Run } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { continueRunTarget } from "./threadContinue";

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

describe("continueRunTarget", () => {
  it("offers the latest stopped or failed run, and says why", () => {
    expect(continueRunTarget([run(1, "completed"), run(2, "interrupted")], thread())).toMatchObject(
      { run: { id: "run-2" }, reason: "Stopped" },
    );
    expect(
      continueRunTarget([run(2, "interrupted")], thread({ source: { stoppedByRestart: true } }))
        ?.reason,
    ).toBe("Stopped by a restart");
    expect(continueRunTarget([run(3, "failed")], thread())?.run.id).toBe("run-3");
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
});
