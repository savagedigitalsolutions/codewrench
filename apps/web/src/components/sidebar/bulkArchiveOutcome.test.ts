import { describe, expect, it } from "vite-plus/test";

import { describeBulkArchiveOutcome } from "./bulkArchiveOutcome";

describe("describeBulkArchiveOutcome", () => {
  it("leaves a clean archive to the sidebar's Undo notice and names running threads it skipped", () => {
    expect(
      describeBulkArchiveOutcome({ succeeded: ["a", "b"], skipped: [], failed: [] }),
    ).toBeNull();
    expect(
      describeBulkArchiveOutcome({ succeeded: ["a"], skipped: ["b", "c"], failed: [] }),
    ).toEqual({
      type: "success",
      title: "Archived 1 thread",
      description: "2 threads still running were skipped. Stop them first.",
    });
    expect(describeBulkArchiveOutcome({ succeeded: [], skipped: ["a"], failed: [] })).toEqual({
      type: "success",
      title: "Nothing to change",
      description: "1 thread still running was skipped. Stop it first.",
    });
    expect(
      describeBulkArchiveOutcome({
        succeeded: ["a"],
        skipped: [],
        failed: [{ key: "b", error: "The agent is waiting for an answer there." }],
      }),
    ).toEqual({
      type: "error",
      title: "Archived 1 of 2 threads",
      description: "1 thread failed and stays selected: The agent is waiting for an answer there.",
    });
  });
});
