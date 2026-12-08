import {
  isDirectorPlannerThread,
  isDirectorWorkerThread,
  type OrchestrationV2ThreadOrigin,
} from "@t3tools/contracts";

export interface ThreadOriginInput {
  readonly id: string;
  /** The shell's stored origin; only "scheduled" is ever stored. */
  readonly origin?: string | undefined;
  readonly createdBy?: string | null | undefined;
  readonly creationSource?: string | null | undefined;
  readonly lineage?: { readonly relationshipToParent?: string | null | undefined } | undefined;
}

export interface ThreadProvenanceInput extends ThreadOriginInput {
  readonly lineage?:
    | {
        readonly parentThreadId?: string | null | undefined;
        readonly relationshipToParent?: string | null | undefined;
      }
    | undefined;
  readonly forkedFrom?:
    | {
        readonly threadId?: string | null | undefined;
      }
    | {
        readonly type: string;
      }
    | null
    | undefined;
}

export type ThreadProvenanceKind = "scheduled" | "director" | "subagent" | "agent" | "fork";

export interface ThreadProvenance {
  readonly kind: ThreadProvenanceKind;
  /** Compact label suited for list rows and small pills. */
  readonly badgeLabel: string;
  /** Descriptive label suited for headers, tooltips, and accessibility labels. */
  readonly detailLabel: string;
  /** Parent thread id when this session was spawned or forked from another thread. */
  readonly parentThreadId: string | null;
}

/** Who a thread works for. Threads from before origins were recorded read as the person's. */
export function threadOrigin(thread: ThreadOriginInput): OrchestrationV2ThreadOrigin {
  if (thread.lineage?.relationshipToParent === "subagent") return "helper";
  if (isDirectorWorkerThread(thread.id) || isDirectorPlannerThread(thread.id)) return "director";
  if (thread.origin === "scheduled") return "scheduled";
  if (thread.createdBy === "agent" || thread.creationSource === "mcp") return "agent";
  return "user";
}

/**
 * Scheduled, Director, and top-level agent-spawned threads: work nobody started directly by hand,
 * which lists can tuck away until a thread asks for attention.
 */
export function isAutomationThread(thread: ThreadOriginInput): boolean {
  const origin = threadOrigin(thread);
  return origin === "scheduled" || origin === "director" || origin === "agent";
}

function extractForkedThreadId(forkedFrom: ThreadProvenanceInput["forkedFrom"]): string | null {
  if (!forkedFrom || !("threadId" in forkedFrom)) return null;
  return typeof forkedFrom.threadId === "string" ? forkedFrom.threadId : null;
}

function normalizeParentThreadId(
  threadId: string,
  candidate: string | null | undefined,
): string | null {
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  if (trimmed.length === 0 || trimmed === threadId) return null;
  return trimmed;
}

/**
 * Resolve human-facing provenance metadata for a thread.
 * Plain user-started threads return `null` so normal conversations carry no extra visual noise.
 */
export function resolveThreadProvenance(thread: ThreadProvenanceInput): ThreadProvenance | null {
  const forkedThreadId = extractForkedThreadId(thread.forkedFrom);
  const parentThreadId =
    normalizeParentThreadId(thread.id, thread.lineage?.parentThreadId) ??
    normalizeParentThreadId(thread.id, forkedThreadId);
  const origin = threadOrigin(thread);
  switch (origin) {
    case "scheduled":
      return {
        kind: "scheduled",
        badgeLabel: "Scheduled",
        detailLabel: "Scheduled task",
        parentThreadId,
      };
    case "director":
      return {
        kind: "director",
        badgeLabel: "Director",
        detailLabel: "Director worker",
        parentThreadId,
      };
    case "helper":
      return {
        kind: "subagent",
        badgeLabel: "Subagent",
        detailLabel: "Subagent",
        parentThreadId,
      };
    case "agent":
      return {
        kind: "agent",
        badgeLabel: "Agent",
        detailLabel: "Started by agent",
        parentThreadId,
      };
    case "user":
      if (thread.lineage?.relationshipToParent === "fork" || Boolean(forkedThreadId)) {
        return {
          kind: "fork",
          badgeLabel: "Fork",
          detailLabel: "Forked thread",
          parentThreadId,
        };
      }
      return null;
  }
}
