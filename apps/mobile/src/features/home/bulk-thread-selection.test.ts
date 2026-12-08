import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";
import { bulkThreadPrecheck, countBulkThreadTargets } from "./bulk-thread-selection";

const NOW = "2026-06-02T00:00:00.000Z";
const ALL = { settlement: true, snooze: true, readTracking: true };

function thread(id: string, overrides: Partial<EnvironmentThreadShell> = {}) {
  return makeThreadShellFixture({
    environmentId: EnvironmentId.make("environment-1"),
    id: ThreadId.make(id),
    title: id,
    ...overrides,
  });
}

const running = (id: string, overrides: Partial<EnvironmentThreadShell> = {}) =>
  thread(id, {
    runtime: {
      status: "running",
      activeRunId: RunId.make(`run-${id}`),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: null,
      updatedAt: NOW,
    },
    ...overrides,
  });

describe("bulkThreadPrecheck", () => {
  it("skips threads already in the action's state", () => {
    expect(
      bulkThreadPrecheck("settle", thread("s", { settledOverride: "settled" }), ALL, NOW),
    ).toBe("skipped");
    expect(bulkThreadPrecheck("read", thread("quiet"), ALL, NOW)).toBe("skipped");
    expect(bulkThreadPrecheck("read", thread("unread", { manualUnreadAt: NOW }), ALL, NOW)).toBe(
      null,
    );
    expect(bulkThreadPrecheck("stop", thread("idle"), ALL, NOW)).toBe("skipped");
    expect(bulkThreadPrecheck("stop", running("busy"), ALL, NOW)).toBe(null);
  });

  it("never settles or snoozes over a question waiting for the user", () => {
    const asking = thread("asking", { hasPendingUserInput: true });
    expect(bulkThreadPrecheck("settle", asking, ALL, NOW)).toEqual({
      error: "The agent is waiting for an answer there.",
    });
    expect(bulkThreadPrecheck("snooze", asking, ALL, NOW)).toEqual({
      error: "The agent is waiting for an answer there.",
    });
  });

  it("refuses to archive a working thread and actions its server cannot take", () => {
    expect(bulkThreadPrecheck("archive", running("busy"), ALL, NOW)).toEqual({
      error: "It is working. Stop it first.",
    });
    expect(
      bulkThreadPrecheck("settle", thread("old-server"), { ...ALL, settlement: false }, NOW),
    ).toEqual({ error: "Its server can't settle threads." });
    expect(bulkThreadPrecheck("archive", thread("done"), ALL, NOW)).toBe(null);
  });

  it("counts how many selected threads each action would change", () => {
    const selected = [
      running("busy"),
      thread("unread", { manualUnreadAt: NOW }),
      thread("settled", { settledOverride: "settled" }),
    ];
    const count = (action: Parameters<typeof countBulkThreadTargets>[0]) =>
      countBulkThreadTargets(action, selected, () => ALL, NOW);
    expect(count("stop")).toBe(1);
    expect(count("read")).toBe(1);
    expect(count("settle")).toBe(2);
    expect(count("archive")).toBe(2);
  });
});
