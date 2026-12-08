import { expect, it } from "vite-plus/test";
import { classificationContext, classificationKey } from "./classificationContext.ts";

it("keeps request boundaries and bounded supporting metadata", () => {
  const text = classificationContext("BEGIN" + "x".repeat(5_000) + "FINAL CONSTRAINT", {
    latestTaskSummary: "Previous task " + "s".repeat(8_000),
    projectContext: "Project " + "p".repeat(8_000),
    delegationObjective: "Objective " + "d".repeat(8_000),
    attachmentMetadata: [{ name: "diagram.png", mediaType: "image/png", sizeBytes: 500 }],
  });
  expect(text.length).toBeLessThanOrEqual(8_000);
  for (const part of [
    "BEGIN",
    "FINAL CONSTRAINT",
    "Previous task",
    "Project",
    "Objective",
    "diagram.png",
  ])
    expect(text).toContain(part);
});

it("keys full input even when differences are omitted from the excerpt", () => {
  const first = "a".repeat(9_000) + "first" + "z".repeat(9_000);
  const second = "a".repeat(9_000) + "other" + "z".repeat(9_000);
  expect(classificationContext(first, {})).toBe(classificationContext(second, {}));
  expect(classificationKey(first)).not.toBe(classificationKey(second));
});

it("preserves the entire request before spending spare space on context", () => {
  const request = "a".repeat(7_900);
  expect(classificationContext(request, { latestTaskSummary: "summary" })).toContain(request);
  const oversized = "BEGIN" + "x".repeat(10_000) + "END";
  const result = classificationContext(oversized, { latestTaskSummary: "summary" });
  expect(result).toHaveLength(8_000);
  expect(result.startsWith("BEGIN")).toBe(true);
  expect(result.endsWith("END")).toBe(true);
});
