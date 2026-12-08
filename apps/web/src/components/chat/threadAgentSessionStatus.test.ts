import { expect, it } from "vite-plus/test";
import { threadAgentSessionStatus } from "./threadAgentSessionStatus";

it("uses the resumed child rather than its completed delegation edge", () => {
  expect(
    threadAgentSessionStatus(
      { latestRun: { status: "running" }, runtime: { status: "running" } },
      true,
    ),
  ).toEqual({ status: "running", label: "Working" });
  expect(
    threadAgentSessionStatus(
      {
        latestRun: { status: "completed" },
        runtime: { status: "idle" },
        pendingBackgroundTasks: [{ taskId: "nested", kind: "subagent" }],
      },
      true,
    ),
  ).toEqual({ status: "running", label: "1 agent working" });
});
it("reports unknown and reconnecting without treating cached work as current", () => {
  expect(threadAgentSessionStatus(undefined, true).status).toBe("unknown");
  expect(threadAgentSessionStatus({ runtime: { status: "running" } }, false).status).toBe(
    "reconnecting",
  );
  expect(
    threadAgentSessionStatus(
      { latestRun: { status: "completed" }, runtime: { status: "idle" } },
      true,
    ).label,
  ).toBe("Idle");
});
it("offers Stop for a helper with a question only while something under it runs", () => {
  const question = {
    latestRun: { status: "completed" },
    runtime: { status: "idle" },
    hasPendingUserInput: true,
  };
  // "needs-input" is not an active status, so the Agents panel shows no Stop for it.
  expect(threadAgentSessionStatus(question, true)).toEqual({
    status: "needs-input",
    label: "Needs your input",
  });
  expect(
    threadAgentSessionStatus(
      { ...question, pendingBackgroundTasks: [{ taskId: "nested", kind: "subagent" }] },
      true,
    ).status,
  ).toBe("running");
});
