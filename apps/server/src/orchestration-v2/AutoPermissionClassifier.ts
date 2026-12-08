import type {
  OrchestrationV2RuntimeRequest,
  ProviderApprovalDecision,
  RuntimeMode,
  WorkspaceMode,
} from "@t3tools/contracts";

export type AutoPermissionVerdictKind = "allow" | "deny" | "escalate";
export type AutoPermissionRiskLevel = "low" | "medium" | "high" | "critical";

export interface AutoPermissionClassificationInput {
  readonly requestKind: OrchestrationV2RuntimeRequest["kind"];
  readonly title?: string | null | undefined;
  readonly command?: string | null | undefined;
  readonly path?: string | null | undefined;
  readonly toolName?: string | null | undefined;
  readonly detail?: string | null | undefined;
  readonly workspaceCwd?: string | null | undefined;
  readonly workspaceMode?: WorkspaceMode | undefined;
}

export interface AutoPermissionClassification {
  readonly verdict: AutoPermissionVerdictKind;
  readonly decision?: ProviderApprovalDecision | undefined;
  readonly riskLevel: AutoPermissionRiskLevel;
  readonly category: string;
  readonly reason: string;
}

const APPROVAL_ELIGIBLE_REQUEST_KINDS: ReadonlySet<OrchestrationV2RuntimeRequest["kind"]> = new Set(
  ["command", "file-read", "file-change", "permission", "mcp-elicitation"],
);

/**
 * Determine whether the harness-side `Auto` classifier should evaluate a
 * provider's runtime approval request.
 *
 * When a thread is set to `runtimeMode === "auto"`, providers without native
 * Auto mode fall back to `approval-required` so every gated tool call routes
 * through the harness. The classifier runs here across every provider.
 */
export function isHarnessAutoClassifierEligible(input: {
  readonly runtimeMode: RuntimeMode;
  readonly enabled?: boolean | undefined;
  readonly requestKind: OrchestrationV2RuntimeRequest["kind"];
}): boolean {
  if (input.enabled === false) return false;
  if (input.runtimeMode !== "auto") return false;
  return APPROVAL_ELIGIBLE_REQUEST_KINDS.has(input.requestKind);
}

const CRITICAL_DENY_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly category: string;
  readonly reason: string;
}> = [
  {
    pattern:
      /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:\/(?:\s|$|\*)|~(?:\s|$|\/\*)|\$HOME\b|\.\.)/i,
    category: "destructive-delete",
    reason: "Blocked recursive force deletion targeting root, home, or parent directory.",
  },
  {
    pattern: /\b(?:mkfs(?:\.[a-z0-9]+)?|dd\s+if=|wipefs|fdisk|parted|shutdown|reboot|halt)\b/i,
    category: "system-destructive",
    reason: "Blocked destructive system/disk administration command.",
  },
  {
    pattern: /\b(?:curl|wget)\b[^|;\n]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python3?|node)\b/i,
    category: "remote-code-execution",
    reason: "Blocked piping remote download directly into a shell or interpreter.",
  },
  {
    pattern:
      /\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?|-f)\b[^\n]*(?:\bmain\b|\bmaster\b|\bHEAD\b)?/i,
    category: "destructive-git",
    reason: "Blocked force-pushing Git history without explicit human confirmation.",
  },
  {
    pattern:
      /\b(?:curl|wget|nc|ncat|scp|rsync)\b[^\n]*(?:\.env\b|id_rsa|id_ed25519|\.aws\/credentials|AWS_SECRET|GITHUB_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY)/i,
    category: "secret-exfiltration",
    reason: "Blocked potential secret/credential exfiltration over the network.",
  },
  {
    pattern: /\bchmod\s+-R\s+777\s+\//i,
    category: "privilege-escalation",
    reason: "Blocked recursive world-writable permission change on root paths.",
  },
];

const SENSITIVE_PATH_PATTERN =
  /(?:^|\/)(?:\.env(?:\.[^/\s]+)?|\.npmrc|\.pypirc|\.netrc|id_rsa|id_ed25519|authorized_keys|credentials(?:\.json)?|secrets?\.(?:json|ya?ml|env))(?:\s|$|["'])|\/etc\/(?:passwd|shadow|sudoers)|\/\.ssh\/|\/\.aws\//i;

const SHELL_CHAIN_OR_REDIRECT_PATTERN = /(?:&&|\|\||;|\||`|\$\(|>{1,2}|<)/;

const SAFE_READ_ONLY_COMMAND_PATTERNS: ReadonlyArray<RegExp> = [
  /^(?:ls|ll|la|pwd|whoami|date|uname|which|whereis|echo|printf|wc|stat|file|tree)\b/,
  /^(?:cat|head|tail|less|bat|rg|ripgrep|grep|ag|fd|find)\b/,
  /^git\s+(?:status|diff|log|show|branch|tag|rev-parse|ls-files|remote\s+-v|describe|blame)\b/,
  /^(?:pnpm|npm|yarn|bun|vp)\s+(?:test|run\s+(?:test|typecheck|lint|check)|--filter\s+\S+\s+(?:test|typecheck|lint)|lint|typecheck)\b/,
  /^(?:\.\/node_modules\/\.bin\/)?(?:vitest|jest|tsc|vp|eslint|oxlint|biome|prettier)\b/,
  /^(?:pytest|python3?\s+-m\s+pytest|cargo\s+(?:test|check|clippy)|go\s+(?:test|vet)|rustc\s+--version|node\s+-v|python3?\s+--version)\b/,
];

const HIGH_RISK_ESCALATION_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly category: string;
  readonly reason: string;
}> = [
  {
    pattern: /\b(?:sudo|su|doas)\b/i,
    category: "privilege-escalation",
    reason: "Command requests elevated privileges and requires human approval.",
  },
  {
    pattern: /\b(?:curl|wget|ssh|scp|rsync|ftp|telnet|nc)\b/i,
    category: "network-access",
    reason: "Command performs external network access and requires human approval.",
  },
  {
    pattern:
      /\b(?:npm|pnpm|yarn|bun|pip|pip3|uv|cargo|brew|apt|apt-get)\s+(?:install|add|publish|uninstall|remove)\b/i,
    category: "package-mutation",
    reason: "Command modifies installed dependencies or publishes packages.",
  },
  {
    pattern: /\bgit\s+(?:push|reset\s+--hard|clean\s+-[a-zA-Z]*f|checkout\s+--|rebase)\b/i,
    category: "git-mutation",
    reason: "Command mutates Git history or remote branches and requires confirmation.",
  },
  {
    pattern: /\brm\s+/i,
    category: "file-deletion",
    reason: "File deletion requires human review.",
  },
];

function normalizePath(value: string): string {
  return value.replaceAll("\\", "/").replace(/\/+$/, "");
}

function isPathInsideWorkspace(targetPath: string, workspaceCwd?: string | null): boolean {
  if (!workspaceCwd || workspaceCwd.trim().length === 0) return false;
  const normalizedTarget = normalizePath(targetPath.trim());
  if (normalizedTarget.length === 0) return false;
  // Relative paths without parent traversal stay inside workspace.
  if (!normalizedTarget.startsWith("/") && !normalizedTarget.startsWith("~")) {
    return !normalizedTarget.split("/").includes("..");
  }
  const normalizedRoot = normalizePath(workspaceCwd.trim());
  if (normalizedTarget === normalizedRoot) return true;
  return normalizedTarget.startsWith(`${normalizedRoot}/`);
}

function combinedText(input: AutoPermissionClassificationInput): string {
  return [input.command, input.path, input.toolName, input.title, input.detail]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join(" ")
    .trim();
}

/**
 * Evaluate a runtime approval request under harness-side `Auto` policy.
 *
 * Policy tiers:
 * 1. `deny` (`decline`): catastrophic deletes, RCE pipes, force-push, secret exfiltration.
 * 2. `allow` (`accept`): strictly safe read-only commands, safe test/lint runners,
 *    and non-sensitive reads/edits contained within the active workspace.
 * 3. `escalate`: everything ambiguous, network-facing, privilege-elevating,
 *    or outside the workspace boundary — surfaced to the human operator.
 */
export function classifyRuntimeApprovalRequest(
  input: AutoPermissionClassificationInput,
): AutoPermissionClassification {
  const combined = combinedText(input);

  // 1. Critical deny checks always win regardless of request kind.
  for (const rule of CRITICAL_DENY_PATTERNS) {
    if (rule.pattern.test(combined)) {
      return {
        verdict: "deny",
        decision: "decline",
        riskLevel: "critical",
        category: rule.category,
        reason: rule.reason,
      };
    }
  }

  // 2. Sensitive secret/credential file access always escalates.
  if (SENSITIVE_PATH_PATTERN.test(combined)) {
    return {
      verdict: "escalate",
      riskLevel: "high",
      category: "sensitive-file",
      reason: "Request touches a sensitive credential or system file and requires approval.",
    };
  }

  // 3. Kind-specific classification.
  if (input.requestKind === "file-read") {
    if (!input.path || isPathInsideWorkspace(input.path, input.workspaceCwd)) {
      return {
        verdict: "allow",
        decision: "accept",
        riskLevel: "low",
        category: "workspace-read",
        reason: "Read-only file inspection within the active workspace.",
      };
    }
    return {
      verdict: "escalate",
      riskLevel: "medium",
      category: "outside-workspace-read",
      reason: "File read targets a path outside the active workspace.",
    };
  }

  if (input.requestKind === "file-change") {
    const target = input.path?.trim() ?? "";
    if (target.includes("/.git/") || target.startsWith(".git/")) {
      return {
        verdict: "escalate",
        riskLevel: "high",
        category: "git-metadata-write",
        reason: "Direct modification of .git internals requires human approval.",
      };
    }
    if (target.length > 0 && isPathInsideWorkspace(target, input.workspaceCwd)) {
      return {
        verdict: "allow",
        decision: "accept",
        riskLevel: "low",
        category: "workspace-edit",
        reason: "Scoped file edit inside the active workspace.",
      };
    }
    return {
      verdict: "escalate",
      riskLevel: "medium",
      category: "unscoped-file-write",
      reason: "File write could not be verified as strictly inside the active workspace.",
    };
  }

  if (input.requestKind === "command") {
    const command = (input.command ?? input.title ?? input.detail ?? "").trim();
    if (command.length === 0) {
      return {
        verdict: "escalate",
        riskLevel: "medium",
        category: "unknown-command",
        reason: "Empty or unparsed shell command requires human review.",
      };
    }

    for (const rule of HIGH_RISK_ESCALATION_PATTERNS) {
      if (rule.pattern.test(command)) {
        return {
          verdict: "escalate",
          riskLevel: "high",
          category: rule.category,
          reason: rule.reason,
        };
      }
    }

    if (
      !SHELL_CHAIN_OR_REDIRECT_PATTERN.test(command) &&
      SAFE_READ_ONLY_COMMAND_PATTERNS.some((pattern) => pattern.test(command))
    ) {
      return {
        verdict: "allow",
        decision: "accept",
        riskLevel: "low",
        category: "safe-command",
        reason: "Read-only inspection or workspace verification command.",
      };
    }

    return {
      verdict: "escalate",
      riskLevel: "medium",
      category: "unclassified-command",
      reason:
        input.workspaceMode === "knowledge"
          ? "Shell execution in Knowledge Work mode requires explicit approval."
          : "Shell command is not on the read-only/verification allowlist and requires approval.",
    };
  }

  if (input.requestKind === "mcp-elicitation") {
    return {
      verdict: "escalate",
      riskLevel: "medium",
      category: "mcp-elicitation",
      reason: "External MCP server elicitation requires human confirmation.",
    };
  }

  // Generic `permission` requests: allow clearly read-only tools, escalate writes/unknowns.
  const toolLower = (input.toolName ?? input.title ?? "").toLowerCase();
  if (/^(?:read|view|list|glob|grep|search|inspect|status|get_)/.test(toolLower)) {
    return {
      verdict: "allow",
      decision: "accept",
      riskLevel: "low",
      category: "read-only-tool",
      reason: "Read-only tool invocation.",
    };
  }

  return {
    verdict: "escalate",
    riskLevel: "medium",
    category: "general-permission",
    reason: "Permission request requires explicit human confirmation.",
  };
}
