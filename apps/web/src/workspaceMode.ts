import type { WorkspaceMode } from "@t3tools/contracts";

export interface WorkspaceChromeVisibility {
  readonly mode: WorkspaceMode;
  readonly isKnowledgeMode: boolean;
  readonly showGitControls: boolean;
  readonly showDiffPanel: boolean;
  readonly showEditorPicker: boolean;
  readonly showBranchToolbar: boolean;
  readonly showProjectScripts: boolean;
}

export const WORKSPACE_MODE_LABELS: Readonly<Record<WorkspaceMode, string>> = {
  code: "Code Workspace",
  knowledge: "Knowledge Work",
};

export const WORKSPACE_MODE_DESCRIPTIONS: Readonly<Record<WorkspaceMode, string>> = {
  code: "Full software engineering chrome including Git, Diff, branches, worktrees, and editor handoff.",
  knowledge:
    "Focused non-code workspace for research, writing, docs, and analysis. Hides Git, Diff, branch, and IDE controls.",
};

export const KNOWLEDGE_MODE_STARTER_PROMPTS: ReadonlyArray<{
  readonly label: string;
  readonly prompt: string;
}> = [
  {
    label: "Synthesize research notes",
    prompt:
      "Review the documents in this workspace and synthesize the key findings into an executive brief.",
  },
  {
    label: "Draft & refine document",
    prompt: "Help me structure, draft, and polish a clear document with an outline before writing.",
  },
  {
    label: "Compare sources & cite claims",
    prompt:
      "Cross-check the files in this folder, flag any contradictions, and build a cited summary table.",
  },
];

/**
 * Derive which code-centric UI controls should be shown for the active workspace mode.
 */
export function resolveWorkspaceChromeVisibility(
  mode: WorkspaceMode | null | undefined,
): WorkspaceChromeVisibility {
  const resolved: WorkspaceMode = mode === "knowledge" ? "knowledge" : "code";
  const isKnowledgeMode = resolved === "knowledge";
  return {
    mode: resolved,
    isKnowledgeMode,
    showGitControls: !isKnowledgeMode,
    showDiffPanel: !isKnowledgeMode,
    showEditorPicker: !isKnowledgeMode,
    showBranchToolbar: !isKnowledgeMode,
    showProjectScripts: !isKnowledgeMode,
  };
}
