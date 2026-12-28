import { describe, expect, it } from "vite-plus/test";
import { resolveSessionStatus } from "@t3tools/client-runtime/state/session-status";
import { headerStatusLabel, resolveRenameCommit } from "./ChatHeader";

describe("headerStatusLabel", () => {
  const start = "2026-11-05T08:00:00Z";
  const at = (minutes: number) =>
    resolveSessionStatus({
      connectionConfirmed: true,
      runtime: { status: "running", updatedAt: start },
      nowMs: Date.parse(start) + minutes * 60_000,
    });

  it("leaves the quiet time to the timeline", () => {
    expect(headerStatusLabel(at(48))).toBe("No recent activity");
  });

  it("keeps the working label while the run is active", () => {
    expect(headerStatusLabel(at(1))).toBe("Working");
  });
});

describe("resolveRenameCommit", () => {
  it("commits a trimmed changed title", () => {
    expect(resolveRenameCommit({ title: "  New title ", originalTitle: "Old" })).toEqual({
      action: "commit",
      title: "New title",
    });
  });

  it("rejects empty and whitespace-only titles", () => {
    expect(resolveRenameCommit({ title: "   ", originalTitle: "Old" })).toEqual({
      action: "reject-empty",
    });
  });

  it("no-ops when the trimmed title is unchanged", () => {
    expect(resolveRenameCommit({ title: " Old ", originalTitle: "Old" })).toEqual({
      action: "noop",
    });
  });
});
