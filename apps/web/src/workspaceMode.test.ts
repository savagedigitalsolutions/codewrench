import { describe, expect, it } from "vite-plus/test";
import {
  KNOWLEDGE_MODE_STARTER_PROMPTS,
  WORKSPACE_MODE_LABELS,
  resolveWorkspaceChromeVisibility,
} from "./workspaceMode";

describe("workspaceMode", () => {
  it("shows full code chrome by default and in code mode", () => {
    expect(resolveWorkspaceChromeVisibility(undefined)).toEqual({
      mode: "code",
      isKnowledgeMode: false,
      showGitControls: true,
      showDiffPanel: true,
      showEditorPicker: true,
      showBranchToolbar: true,
      showProjectScripts: true,
    });
    expect(resolveWorkspaceChromeVisibility("code").isKnowledgeMode).toBe(false);
  });

  it("hides git, diff, branch, script, and IDE chrome in knowledge mode", () => {
    expect(resolveWorkspaceChromeVisibility("knowledge")).toEqual({
      mode: "knowledge",
      isKnowledgeMode: true,
      showGitControls: false,
      showDiffPanel: false,
      showEditorPicker: false,
      showBranchToolbar: false,
      showProjectScripts: false,
    });
    expect(WORKSPACE_MODE_LABELS.knowledge).toBe("Knowledge Work");
    expect(KNOWLEDGE_MODE_STARTER_PROMPTS.length).toBeGreaterThanOrEqual(3);
  });
});
