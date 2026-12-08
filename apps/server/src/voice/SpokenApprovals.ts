import type { ProviderApprovalDecision, ProviderRequestKind, ThreadId } from "@t3tools/contracts";

export type SpokenApprovalSource = "board_item" | "secret_use" | "spend" | "sign_in";

export interface SpokenApprovalRequestSummary {
  readonly requestId: string;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly requestKind: ProviderRequestKind;
  readonly prompt: string;
  readonly source?: SpokenApprovalSource;
  readonly agentName?: string | null;
}

export type SpokenApprovalIntent =
  | { readonly action: "list" }
  | { readonly action: "approve"; readonly query: string | null }
  | { readonly action: "decline"; readonly query: string | null };

export interface SpokenApprovalSafetyCheck {
  readonly allowedByVoice: boolean;
  readonly reason: string | null;
}

const VOICE_APPROVAL_HARD_STOP_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly reason: string;
}> = [
  {
    pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f|\bmkfs\b|\bdd\s+if=|\bshutdown\b|\breboot\b/i,
    reason: "Destructive deletion or system commands cannot be approved by voice.",
  },
  {
    pattern: /\b(?:sudo|su\s+-|doas)\b/i,
    reason: "Elevated privilege commands must be reviewed on screen.",
  },
  {
    pattern: /\bgit\s+push\b[^\n]*(?:--force|-f)\b/i,
    reason: "Force-pushing Git history must be confirmed on screen.",
  },
  {
    pattern: /\b(?:curl|wget)\b[^|;\n]*\|\s*(?:sh|bash|zsh|python|node)\b/i,
    reason: "Piping remote scripts into a shell cannot be approved by voice.",
  },
  {
    pattern:
      /(?:^|\/)(?:\.env(?:\.[^/\s]+)?|id_rsa|id_ed25519|credentials(?:\.json)?|secrets?\.)|AWS_SECRET|GITHUB_TOKEN|API_KEY|payment|billing|charge|invoice|transfer\s+funds/i,
    reason: "Secrets, credentials, and financial actions must be handled on screen.",
  },
];

const GENERIC_APPROVAL_QUERY =
  /^(?:it|that|this|the request|the permission|the command|the approval|the latest|the pending one|that one|this one)$/;

const MATCH_STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "of",
  "for",
  "to",
  "and",
  "on",
  "in",
  "with",
  "item",
  "approval",
  "request",
]);

function normalizeUtterance(utterance: string): string {
  return utterance
    .trim()
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/[?!.,]+$/g, "")
    .replace(/\s+/g, " ");
}

function significantWords(text: string): ReadonlyArray<string> {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 0 && !MATCH_STOP_WORDS.has(word));
}

/**
 * Parse natural spoken utterances related to pending tool/permission approvals.
 */
export function parseSpokenApprovalIntent(utterance: string): SpokenApprovalIntent | null {
  const text = normalizeUtterance(utterance);
  if (!text) return null;

  if (
    /\b(?:any|what|which|list|read|show|check)\b[^\n]*\b(?:pending\s+)?approvals?\b/.test(text) ||
    /\bwhat(?:'s| is) waiting for (?:my )?approval\b/.test(text) ||
    /\bany permission requests?\b/.test(text)
  ) {
    return { action: "list" };
  }

  const approveMatch =
    /^(?:please\s+)?(?:yes\s+)?(?:go\s+ahead\s+(?:and\s+)?(?:approve|allow|accept|grant)|approve|allow|accept|grant)(?:\s+(?:the\s+)?(?:pending\s+)?(?:approval\s+(?:for\s+)?)?(.+))?$/.exec(
      text,
    ) ?? /^(?:please\s+)?go\s+ahead(?:\s+with\s+(?:the\s+)?(.+))?$/.exec(text);
  if (approveMatch) {
    const rawQuery = approveMatch[1]?.trim() ?? "";
    return {
      action: "approve",
      query: rawQuery.length === 0 || GENERIC_APPROVAL_QUERY.test(rawQuery) ? null : rawQuery,
    };
  }

  const declineMatch =
    /^(?:please\s+)?(?:no\s+)?(?:deny|decline|reject|block|refuse)(?:\s+(?:the\s+)?(?:pending\s+)?(?:approval\s+(?:for\s+)?)?(.+))?$/.exec(
      text,
    );
  if (declineMatch) {
    const rawQuery = declineMatch[1]?.trim() ?? "";
    return {
      action: "decline",
      query: rawQuery.length === 0 || GENERIC_APPROVAL_QUERY.test(rawQuery) ? null : rawQuery,
    };
  }

  return null;
}

/**
 * Enforce CodeWrench's voice safety boundary: destructive commands, elevated
 * privileges, secrets, sign-ins, and spending can never be approved by voice alone.
 */
export function checkSpokenApprovalSafety(
  request: Pick<SpokenApprovalRequestSummary, "requestKind" | "prompt" | "source">,
): SpokenApprovalSafetyCheck {
  if (request.source === "secret_use") {
    return {
      allowedByVoice: false,
      reason: "Secret access approvals must be reviewed on screen.",
    };
  }
  if (request.source === "spend") {
    return {
      allowedByVoice: false,
      reason: "Spending approvals must be confirmed on screen.",
    };
  }
  if (request.source === "sign_in") {
    return {
      allowedByVoice: false,
      reason: "Sign-in approvals must be completed on screen.",
    };
  }
  if (request.requestKind === "mcp-elicitation") {
    return {
      allowedByVoice: false,
      reason: "External MCP server elicitations must be reviewed on screen.",
    };
  }
  for (const rule of VOICE_APPROVAL_HARD_STOP_PATTERNS) {
    if (rule.pattern.test(request.prompt)) {
      return { allowedByVoice: false, reason: rule.reason };
    }
  }
  return { allowedByVoice: true, reason: null };
}

/**
 * Match a spoken query against currently pending approval requests.
 * When the query is null (e.g. "approve it"), resolves against the last
 * referenced request id if still pending, or the sole pending request.
 */
export function matchPendingApproval(
  requests: ReadonlyArray<SpokenApprovalRequestSummary>,
  query: string | null,
  lastReferencedId: string | null = null,
): SpokenApprovalRequestSummary | null {
  if (requests.length === 0) return null;
  if (query === null) {
    if (lastReferencedId !== null) {
      const referenced = requests.find((req) => req.requestId === lastReferencedId);
      if (referenced) return referenced;
    }
    return requests.length === 1 ? (requests[0] ?? null) : null;
  }
  const needle = query.toLowerCase();
  const matched = requests.filter(
    (req) =>
      req.threadTitle.toLowerCase().includes(needle) ||
      req.prompt.toLowerCase().includes(needle) ||
      req.requestKind.toLowerCase().includes(needle) ||
      (req.agentName?.toLowerCase().includes(needle) ?? false),
  );
  if (matched.length === 1) return matched[0] ?? null;
  if (matched.length > 1) return null;

  const queryWords = significantWords(query);
  if (queryWords.length === 0) return null;
  const scored = requests
    .map((req) => {
      const haystackWords = significantWords(
        `${req.threadTitle} ${req.prompt} ${req.agentName ?? ""}`,
      );
      const hits = queryWords.filter((word) =>
        haystackWords.some((candidate) => candidate === word || candidate.startsWith(word)),
      ).length;
      return { req, score: hits / queryWords.length };
    })
    .filter((entry) => entry.score >= 0.5);
  if (scored.length === 0) return null;
  const best = Math.max(...scored.map((entry) => entry.score));
  const winners = scored.filter((entry) => entry.score === best);
  return winners.length === 1 ? (winners[0]?.req ?? null) : null;
}

/**
 * Format a concise spoken list of pending approvals for live voice playback.
 */
export function describePendingApprovals(
  requests: ReadonlyArray<SpokenApprovalRequestSummary>,
): string {
  if (requests.length === 0) {
    return "There are no pending approvals right now.";
  }
  const top = requests.slice(0, 3).map((req) => {
    const shortPrompt = req.prompt.length > 80 ? `${req.prompt.slice(0, 77)}...` : req.prompt;
    const label =
      req.source === "secret_use"
        ? "secret approval"
        : req.source === "spend"
          ? "spend approval"
          : req.source === "sign_in"
            ? "sign-in approval"
            : req.requestKind;
    return `${label} in ${req.threadTitle}: ${shortPrompt}`;
  });
  const countText =
    requests.length === 1 ? "1 approval is waiting" : `${requests.length} approvals are waiting`;
  const more = requests.length > 3 ? ` Plus ${requests.length - 3} more on screen.` : "";
  return `${countText}. ${top.join(". ")}.${more}`;
}

/**
 * Format the two-step spoken read-back before resolving an approval request.
 */
export function formatSpokenApprovalReadBack(
  request: SpokenApprovalRequestSummary,
  decision: Extract<ProviderApprovalDecision, "accept" | "decline">,
): string {
  const verb = decision === "accept" ? "Approve" : "Decline";
  const shortPrompt =
    request.prompt.length > 90 ? `${request.prompt.slice(0, 87)}...` : request.prompt;
  return `${verb} ${request.requestKind} in ${request.threadTitle} (${shortPrompt})? Say yes to confirm.`;
}
