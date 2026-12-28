import { publicSiteUrl } from "./editorResearch.ts";

export type OperationRisk = "read_only" | "local_reversible" | "consequential";

export type WorkflowActionKind =
  | "research"
  | "compare"
  | "load"
  | "loadLast"
  | "reveal"
  | "save"
  | "review"
  | "open";

export type BrowserObservationView = "board" | "notes" | "client-research";
export type BrowserObservationResult = "visible" | "missing" | "blocked";

export interface BrowserObservation {
  readonly view: BrowserObservationView;
  readonly result: BrowserObservationResult;
  readonly origin: string;
  readonly trust: "untrusted";
}

export const MAX_BROWSER_OBSERVATIONS = 32;
const MAX_AUDIT_ENTRIES = 64;

const ALLOWED_VIEWS = new Set<string>(["board", "notes", "client-research"]);
const ALLOWED_RESULTS = new Set<string>(["visible", "missing", "blocked"]);
const PINNED_PUBLIC_ORIGINS = new Set<string>([
  new URL(publicSiteUrl("studios")).origin,
  new URL(publicSiteUrl("solutions")).origin,
]);

const CONSEQUENTIAL_SPEECH_PATTERN =
  /\b(?:send|email|mail|message|text|reply|publish|post|tweet|delete|erase|remove|wipe|pay|charge|invoice|transfer|wire|buy|purchase|deploy|push|merge|submit|share|export|upload|grant|revoke|login|sign\s+in|password|secret|token|credential)\b/iu;

/**
 * Classifies desktop workflow actions by consequence tier.
 * Consequential actions always stay behind explicit owner controls.
 */
export function classifyWorkflowRisk(kind: WorkflowActionKind): OperationRisk {
  switch (kind) {
    case "research":
    case "compare":
    case "load":
    case "loadLast":
    case "reveal":
      return "read_only";
    case "save":
    case "review":
      return "local_reversible";
    case "open":
      return "consequential";
  }
}

/**
 * Detects spoken requests that imply external sends, deletions, payments,
 * credential access, or other consequential business operations.
 */
export function isConsequentialSpeech(command: string): boolean {
  return typeof command === "string" && CONSEQUENTIAL_SPEECH_PATTERN.test(command);
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "[::1]";
}

/**
 * Validates and strips a browser observation down to an allowlisted status token.
 * Never fetches URLs and never stores page strings, DOM selectors, query params,
 * credentials, or instructions.
 */
export function parseBrowserObservation(input: unknown): BrowserObservation | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 3 || !keys.every((k) => k === "url" || k === "view" || k === "result")) {
    return null;
  }
  const { url, view, result } = record;
  if (
    typeof url !== "string" ||
    typeof view !== "string" ||
    typeof result !== "string" ||
    !ALLOWED_VIEWS.has(view) ||
    !ALLOWED_RESULTS.has(result)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }
  const loopback = isLoopbackHost(parsed.hostname);
  const pinnedPublic =
    parsed.protocol === "https:" &&
    PINNED_PUBLIC_ORIGINS.has(parsed.origin) &&
    parsed.pathname === "/";
  if (!loopback && !pinnedPublic) return null;
  if (loopback && parsed.pathname !== `/${view}`) return null;

  return Object.freeze({
    view: view as BrowserObservationView,
    result: result as BrowserObservationResult,
    origin: parsed.origin,
    trust: "untrusted",
  });
}

export interface ObservationStore {
  readonly record: (input: unknown) => BrowserObservation | null;
  readonly list: () => readonly BrowserObservation[];
}

export function createObservationStore(): ObservationStore {
  const entries: BrowserObservation[] = [];
  return {
    record(input: unknown) {
      if (entries.length >= MAX_BROWSER_OBSERVATIONS) return null;
      const parsed = parseBrowserObservation(input);
      if (!parsed) return null;
      entries.push(parsed);
      return parsed;
    },
    list() {
      return Object.freeze([...entries]);
    },
  };
}

export type OperationStepOutcome<T> =
  | { readonly status: "ok"; readonly value: T }
  | { readonly status: "pre_write_transient" }
  | { readonly status: "uncertain_write" }
  | { readonly status: "failed" };

export type VerifiedOperationResult<T> =
  | { readonly ok: true; readonly value: T; readonly attempts: number }
  | {
      readonly ok: false;
      readonly reason:
        | "revoked"
        | "approval_required"
        | "stale_target"
        | "uncertain_write"
        | "failed";
      readonly attempts: number;
    };

export interface VerifiedOperationAuditEntry {
  readonly operation: string;
  readonly risk: OperationRisk;
  readonly outcome:
    | "ok"
    | "revoked"
    | "approval_required"
    | "stale_target"
    | "uncertain_write"
    | "failed";
  readonly attempts: number;
}

export interface VerifiedOperationGate {
  readonly isActive: () => boolean;
  readonly revoke: () => void;
  readonly audit: () => readonly VerifiedOperationAuditEntry[];
  readonly run: <T>(proposal: {
    readonly operation: string;
    readonly risk: OperationRisk;
    readonly explicitApproval?: boolean;
    readonly verify: () => Promise<boolean>;
    readonly execute: () => Promise<OperationStepOutcome<T>>;
  }) => Promise<VerifiedOperationResult<T>>;
}

/**
 * Binds verified local workflows to a single revocable owner ticket.
 * - Consequential actions fail closed unless explicitly approved by the local owner.
 * - Pre-write transient failures allow at most one retry after re-verifying target state.
 * - Uncertain writes immediately consume/revoke the ticket with zero automatic retries.
 */
export function createVerifiedOperationGate(options: {
  readonly current: () => boolean;
}): VerifiedOperationGate {
  let revoked = false;
  let running = false;
  const log: VerifiedOperationAuditEntry[] = [];

  const recordAudit = (entry: VerifiedOperationAuditEntry) => {
    if (log.length >= MAX_AUDIT_ENTRIES) log.shift();
    log.push(Object.freeze(entry));
  };

  const isActive = () => !revoked && options.current();

  const revoke = () => {
    revoked = true;
  };

  const run = async <T>(proposal: {
    readonly operation: string;
    readonly risk: OperationRisk;
    readonly explicitApproval?: boolean;
    readonly verify: () => Promise<boolean>;
    readonly execute: () => Promise<OperationStepOutcome<T>>;
  }): Promise<VerifiedOperationResult<T>> => {
    if (!isActive() || running) {
      recordAudit({
        operation: proposal.operation,
        risk: proposal.risk,
        outcome: "revoked",
        attempts: 0,
      });
      return { ok: false, reason: "revoked", attempts: 0 };
    }
    if (proposal.risk === "consequential" && proposal.explicitApproval !== true) {
      recordAudit({
        operation: proposal.operation,
        risk: proposal.risk,
        outcome: "approval_required",
        attempts: 0,
      });
      return { ok: false, reason: "approval_required", attempts: 0 };
    }

    running = true;
    let attempts = 0;
    try {
      for (let attempt = 1; attempt <= 2; attempt++) {
        if (!isActive()) {
          recordAudit({
            operation: proposal.operation,
            risk: proposal.risk,
            outcome: "revoked",
            attempts,
          });
          return { ok: false, reason: "revoked", attempts };
        }
        const validBefore = await proposal.verify().catch(() => false);
        if (!isActive()) {
          recordAudit({
            operation: proposal.operation,
            risk: proposal.risk,
            outcome: "revoked",
            attempts,
          });
          return { ok: false, reason: "revoked", attempts };
        }
        if (!validBefore) {
          revoked = true;
          recordAudit({
            operation: proposal.operation,
            risk: proposal.risk,
            outcome: "stale_target",
            attempts,
          });
          return { ok: false, reason: "stale_target", attempts };
        }

        attempts = attempt;
        const step = await proposal.execute().catch((): OperationStepOutcome<T> => ({
          status: "failed",
        }));

        if (step.status === "pre_write_transient") {
          if (!isActive()) {
            recordAudit({
              operation: proposal.operation,
              risk: proposal.risk,
              outcome: "revoked",
              attempts,
            });
            return { ok: false, reason: "revoked", attempts };
          }
          if (attempt === 1) continue;
          recordAudit({
            operation: proposal.operation,
            risk: proposal.risk,
            outcome: "failed",
            attempts,
          });
          return { ok: false, reason: "failed", attempts };
        }

        if (step.status === "uncertain_write") {
          // Uncertain write consumes the operation grant immediately; never retry blindly.
          revoked = true;
          recordAudit({
            operation: proposal.operation,
            risk: proposal.risk,
            outcome: "uncertain_write",
            attempts,
          });
          return { ok: false, reason: "uncertain_write", attempts };
        }

        if (step.status !== "ok") {
          recordAudit({
            operation: proposal.operation,
            risk: proposal.risk,
            outcome: "failed",
            attempts,
          });
          return { ok: false, reason: "failed", attempts };
        }

        if (!isActive()) {
          recordAudit({
            operation: proposal.operation,
            risk: proposal.risk,
            outcome: "revoked",
            attempts,
          });
          return { ok: false, reason: "revoked", attempts };
        }

        const validAfter = await proposal.verify().catch(() => false);
        if (!isActive()) {
          recordAudit({
            operation: proposal.operation,
            risk: proposal.risk,
            outcome: "revoked",
            attempts,
          });
          return { ok: false, reason: "revoked", attempts };
        }
        if (!validAfter) {
          revoked = true;
          recordAudit({
            operation: proposal.operation,
            risk: proposal.risk,
            outcome: "stale_target",
            attempts,
          });
          return { ok: false, reason: "stale_target", attempts };
        }

        recordAudit({
          operation: proposal.operation,
          risk: proposal.risk,
          outcome: "ok",
          attempts,
        });
        return { ok: true, value: step.value, attempts };
      }

      recordAudit({
        operation: proposal.operation,
        risk: proposal.risk,
        outcome: "failed",
        attempts,
      });
      return { ok: false, reason: "failed", attempts };
    } finally {
      running = false;
    }
  };

  return {
    isActive,
    revoke,
    audit: () => Object.freeze([...log]),
    run,
  };
}
