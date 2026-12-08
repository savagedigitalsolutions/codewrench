import type { AgentApproval, AgentSecretUse, SignInApproval } from "@t3tools/contracts";

/** What Watch opens: the agent's browser tab, its terminal, or its conversation. */
export type AgentView =
  | { readonly kind: "preview"; readonly tabId: string | null }
  | { readonly kind: "terminal"; readonly terminalId: string }
  | { readonly kind: "thread" };

/** The best thing to watch: a live browser tab first, then a running terminal. Null when neither. */
export function watchTarget(
  previewTabIds: ReadonlyArray<string>,
  runningTerminalIds: ReadonlyArray<string>,
): AgentView | null {
  const tabId = previewTabIds.at(-1);
  if (tabId !== undefined) return { kind: "preview", tabId };
  const terminalId = runningTerminalIds.at(-1);
  if (terminalId !== undefined) return { kind: "terminal", terminalId };
  return null;
}

/** The sign-in cards this thread is waiting on. Another thread's cards never show here. */
export function threadSignInCards(
  approvals: ReadonlyArray<AgentApproval>,
  threadId: string,
): ReadonlyArray<SignInApproval> {
  return approvals.filter(
    (approval): approval is SignInApproval =>
      approval._tag === "sign_in" &&
      (approval.threadId === threadId ||
        (approval.alsoThreadIds ?? []).some((id) => id === threadId)),
  );
}

/** "45s", "3m 20s", "1h 5m". */
export function formatRunDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** "Expires in 8 min", "Expires in 2 h", or "Expires now" once past. */
export function expiresIn(expiresAt: string, nowMs: number): string {
  const minutes = Math.ceil((Date.parse(expiresAt) - nowMs) / 60_000);
  if (!Number.isFinite(minutes) || minutes <= 0) return "Expires now";
  if (minutes < 60) return `Expires in ${minutes} min`;
  return `Expires in ${Math.round(minutes / 60)} h`;
}

/** "$640.00" in the owner's locale; the raw figure when the currency code is unknown. */
export function formatSpendAmount(amount: string, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(Number(amount));
  } catch {
    return `${amount} ${currency}`;
  }
}

const OUTCOME_LABEL: Readonly<Record<AgentSecretUse["outcome"], string>> = {
  used: "Used",
  requested: "Asked to use",
  allowed_once: "You allowed once",
  allowed_task: "You allowed for the task",
  denied: "You denied",
  expired: "Request ran out",
  blocked: "Refused: no access",
};

const VIA_LABEL: Readonly<Record<AgentSecretUse["via"], string>> = {
  file: "as a file",
  typing: "typed into a page",
  request: "",
  owner: "",
};

/** One line of the use log, in words. */
export function describeUse(use: Pick<AgentSecretUse, "outcome" | "via" | "agentLabel">): string {
  const via = VIA_LABEL[use.via];
  return `${OUTCOME_LABEL[use.outcome]}${via ? ` ${via}` : ""} · ${use.agentLabel}`;
}
