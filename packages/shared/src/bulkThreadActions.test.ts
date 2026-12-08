import { describe, expect, it } from "vite-plus/test";
import { describeBulkThreadOutcome, runBulkThreadAction } from "./bulkThreadActions.ts";

// Owner, 2026-10-27: "select multiplle sessions ... to mark multiple sessions as read/unread, or
// settle multiple sessions at once".
describe("runBulkThreadAction", () => {
  it("runs every thread on its own and keeps going past failures and throws", async () => {
    const seen: string[] = [];
    const summary = await runBulkThreadAction(
      ["env-a:one", "env-b:one", "env-a:two", "env-b:two"],
      async (key) => {
        seen.push(key);
        if (key === "env-b:one") return { error: "Server offline" };
        if (key === "env-a:two") throw new Error("Boom");
        if (key === "env-b:two") return "skipped";
        return "done";
      },
    );
    expect(seen).toHaveLength(4);
    expect(summary.succeeded).toEqual(["env-a:one"]);
    expect(summary.skipped).toEqual(["env-b:two"]);
    expect(summary.failed).toEqual([
      { key: "env-b:one", error: "Server offline" },
      { key: "env-a:two", error: "Boom" },
    ]);
  });
});

describe("describeBulkThreadOutcome", () => {
  it("claims only what changed", () => {
    expect(
      describeBulkThreadOutcome("read", { succeeded: ["a", "b"], skipped: [], failed: [] }),
    ).toEqual({ type: "success", title: "Marked 2 threads read" });
    expect(
      describeBulkThreadOutcome("settle", { succeeded: ["a"], skipped: ["b"], failed: [] }),
    ).toEqual({
      type: "success",
      title: "Settled 1 thread",
      description: "1 thread was already settled.",
    });
    expect(
      describeBulkThreadOutcome("unread", { succeeded: [], skipped: ["a"], failed: [] }).title,
    ).toBe("Nothing to change");
  });
  it("reports a partial failure as an error, with the count that did change", () => {
    expect(
      describeBulkThreadOutcome("settle", {
        succeeded: ["a", "b"],
        skipped: [],
        failed: [{ key: "c", error: "Its server can't settle threads." }],
      }),
    ).toEqual({
      type: "error",
      title: "Settled 2 of 3 threads",
      description: "1 thread failed and stays selected: Its server can't settle threads.",
    });
    expect(
      describeBulkThreadOutcome("unread", {
        succeeded: [],
        skipped: [],
        failed: [
          { key: "a", error: "Offline" },
          { key: "b", error: "Offline" },
        ],
      }),
    ).toEqual({
      type: "error",
      title: "Couldn't mark 2 threads unread",
      description: "2 threads failed and stay selected: Offline",
    });
  });
});
