import { ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { limitMoveCommands } from "./UsageLimitRecoveryWorker.ts";

it("moves a thread with a switch and one carry-on message, both keyed to the failed run", () => {
  const thread = { id: ThreadId.make("thread-1"), latestRunId: RunId.make("run-7") };
  const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-big" };
  const [switchCommand, carryOn] = limitMoveCommands(thread, selection);
  expect(switchCommand).toMatchObject({
    type: "provider.switch",
    commandId: "limit-move-switch:thread-1:run-7",
    modelSelection: selection,
  });
  expect(carryOn).toMatchObject({
    type: "message.dispatch",
    commandId: "limit-move:thread-1:run-7",
    messageId: "limit-move:thread-1:run-7",
    text: "Continue where you left off.",
    creationSource: "server",
    usageLimitMoveOfRunId: "run-7",
  });
  expect(limitMoveCommands(thread, selection)).toEqual([switchCommand, carryOn]);
});
