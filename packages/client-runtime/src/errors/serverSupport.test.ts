import { describe, expect, it } from "vite-plus/test";

import { isUnknownRequestError } from "./serverSupport.ts";

describe("isUnknownRequestError", () => {
  it("recognizes an older server's unknown-request defect as a string or an error", () => {
    expect(isUnknownRequestError("Unknown request tag: agentTasks.live")).toBe(true);
    expect(isUnknownRequestError(new Error("Unknown request tag: agentAccounts.list"))).toBe(true);
    expect(
      isUnknownRequestError({ message: "Unknown request tag: agentApprovals.subscribe" }),
    ).toBe(true);
  });

  it("leaves every other failure alone", () => {
    expect(isUnknownRequestError("Socket is not connected")).toBe(false);
    expect(isUnknownRequestError(new Error("Could not read tasks"))).toBe(false);
    expect(isUnknownRequestError(null)).toBe(false);
    expect(isUnknownRequestError(42)).toBe(false);
  });
});
