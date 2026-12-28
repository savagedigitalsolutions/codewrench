import { describe, expect, it, vi } from "vite-plus/test";
import { personalizeOpening } from "@t3tools/client-runtime/voice-conversation/director-talk";
import { openDecision } from "./directorWorkspace";

describe("Director workspace", () => {
  it("only greets the signed-in user's first name, never an email or an instruction", () => {
    const hello = "Hey, Taylor here. How can I help you today?";
    expect(personalizeOpening(hello, "Taylor", "Sam Lee")).toBe(
      "Hey Sam, how can I help you today?",
    );
    expect(personalizeOpening(hello, "Taylor", "sam@example.org")).toBe(hello);
    expect(personalizeOpening("Sign in first.", "Taylor", "Sam")).toBe("Sign in first.");
  });
  it("focuses the requested decision on the call's host and can return to the board", () => {
    const preferences = { selectAgentEnvironment: vi.fn() };
    const workspace = {
      openDirectorDecision: vi.fn(),
      clearFocusedDecision: vi.fn(),
      setMode: vi.fn(),
      setAgentView: vi.fn(),
    };
    openDecision(
      { kind: "open_today", itemId: "externalInbox:12", label: "Review" },
      "env-2",
      preferences,
      workspace,
    );
    expect(preferences.selectAgentEnvironment).toHaveBeenCalledWith("env-2");
    expect(workspace.openDirectorDecision).toHaveBeenCalledWith("externalInbox:12");
    expect(workspace.setAgentView).not.toHaveBeenCalled();
    openDecision({ kind: "open_today", label: "Today" }, "env-2", preferences, workspace);
    expect(workspace.clearFocusedDecision).toHaveBeenCalledOnce();
    expect(workspace.setAgentView).toHaveBeenCalledWith("today");
    expect(workspace.setMode).toHaveBeenCalledWith("agent");
  });
});
