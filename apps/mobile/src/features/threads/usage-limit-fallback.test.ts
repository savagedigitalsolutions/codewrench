import { ProviderInstanceId, RunId, ThreadId, type ModelSelection } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { CONTINUE_MESSAGE } from "./threadContinue";
import { buildUsageLimitFallbackContinueInput } from "./usage-limit-fallback";

describe("buildUsageLimitFallbackContinueInput", () => {
  const selection: ModelSelection = {
    instanceId: ProviderInstanceId.make("codex-personal"),
    model: "gpt-5.4",
  };

  it("builds a manual continuation payload on the switched fallback account", () => {
    const input = buildUsageLimitFallbackContinueInput({
      threadId: ThreadId.make("thread-1"),
      runId: RunId.make("run-failed"),
      selection,
      runtimeMode: "full-access",
      interactionMode: "plan",
      providers: [
        {
          instanceId: ProviderInstanceId.make("codex-personal"),
          showInteractionModeToggle: false,
        },
      ],
      modelPinned: true,
      metadata: {
        commandId: "cmd-1",
        messageId: "msg-1",
      },
    });

    expect(input).toMatchObject({
      commandId: "cmd-1",
      creationSource: "mobile",
      threadId: "thread-1",
      manualContinuationOfRunId: "run-failed",
      modelSelection: selection,
      modelPinned: true,
      runtimeMode: "full-access",
      interactionMode: "default",
      dispatchMode: "start",
      message: {
        messageId: "msg-1",
        role: "user",
        text: CONTINUE_MESSAGE,
        attachments: [],
      },
    });
  });

  it("passes modelPinned: false when switching to Auto", () => {
    const input = buildUsageLimitFallbackContinueInput({
      threadId: ThreadId.make("thread-1"),
      runId: RunId.make("run-failed"),
      selection,
      runtimeMode: "approval-required",
      interactionMode: "plan",
      providers: [
        {
          instanceId: ProviderInstanceId.make("codex-personal"),
          showInteractionModeToggle: true,
        },
      ],
      modelPinned: false,
      metadata: {
        commandId: "cmd-2",
        messageId: "msg-2",
      },
    });

    expect(input.modelPinned).toBe(false);
    expect(input.interactionMode).toBe("plan");
  });
});
