/**
 * Which of the Director's questions reach the owner's phone at once, and which wait for the daily
 * digest. Urgent means something only Owner can unblock and that costs if it waits: a client
 * waiting on his decision, money, an outage, or a model provider signed out. Every other kind,
 * and any kind not listed here, waits for the digest.
 */
import type { DirectorItem } from "@t3tools/contracts";

/** The Director charter holds new routine filings independently of dispatch limits. */
export const INTAKE_QUESTION_LIMIT = 10;

/**
 * The board-wide ceiling: more open questions than this and no new non-urgent work starts in
 * any department. Stop-check asks and repeats of a question already asked do not count.
 */
export const QUESTION_HOLD_THRESHOLD = 25;
/**
 * A department with more of its own open questions than this starts only urgent work until
 * Owner answers some (2026-12-02: one busy department no longer freezes the others).
 */
export const LANE_QUESTION_HOLD_THRESHOLD = 3;

export type EscalationKind =
  /** A lead's reply, or work that would message a client: the client is waiting on Owner. */
  | "client_waiting"
  /** A purchase, pricing or billing hard stop, an item that spent its budget, a payment. */
  | "money"
  /** A health probe (a site not answering) or many conversations failing the same way. */
  | "outage"
  /** A model provider signed out or failing, or a question about signing in again. */
  | "sign_in"
  /** A hard stop on a secret, deleting data or approved wording. */
  | "hard_stop_other"
  /** The run failed on every attempt. */
  | "failed_repeatedly"
  /** Work it depends on did not finish. */
  | "dependency_failed"
  /** A worker asked a question of its own. */
  | "worker_question"
  /** Evidence only a person can judge (an approval, a screenshot). */
  | "confirm_done"
  /** Verification did not settle in time. */
  | "verify_timeout"
  /** A pull request closed without merging or its checks failed. */
  | "pr_blocked"
  | "unknown";

const URGENT_KINDS: ReadonlySet<EscalationKind> = new Set([
  "client_waiting",
  "money",
  "outage",
  "sign_in",
]);

export type UrgencyView = Pick<
  DirectorItem,
  "question" | "questionKind" | "lastError" | "priority"
> & {
  /** The scout's key for the problem behind the item, when the scout made it. */
  readonly sourceKey?: string | null;
};

/** The kind a scout source makes urgent, whatever the question says. */
const sourceKind = (sourceKey: string | null | undefined): EscalationKind | null => {
  if (!sourceKey) return null;
  if (sourceKey.startsWith("lead:")) return "client_waiting";
  if (sourceKey.startsWith("provider:")) return "sign_in";
  if (sourceKey.startsWith("probe:") || sourceKey.startsWith("health:failure-spike:"))
    return "outage";
  return null;
};

const SIGN_IN =
  /\b(sign(?:ed)?[ -]?(?:in|out)|log(?:ged)?[ -]?(?:in|out)|re-?authenticate|expired (?:sign-in|login|token|session|credentials?))\b/i;
const MONEY = /\b(payments?|refunds?|invoices?|purchases?|billing)\b/i;

export const escalationKind = (item: UrgencyView): EscalationKind => {
  const fromSource = sourceKind(item.sourceKey);
  if (fromSource !== null) return fromSource;
  const error = item.lastError ?? "";
  const question = item.question ?? "";
  if (error.startsWith("Hard stop: ")) {
    if (error === "Hard stop: client message.") return "client_waiting";
    if (error === "Hard stop: purchase." || error === "Hard stop: pricing billing.") return "money";
    return "hard_stop_other";
  }
  if (error === "Item budget reached.") return "money";
  if (SIGN_IN.test(question)) return "sign_in";
  if (MONEY.test(question)) return "money";
  if (error === "Verification timed out.") return "verify_timeout";
  if (item.questionKind === "confirm_done") return "confirm_done";
  if (error.startsWith("Dependency ")) return "dependency_failed";
  if (question.includes(" is stuck: ")) return "pr_blocked";
  if (/ failed \d+ times?\. Run it again/.test(question)) return "failed_repeatedly";
  if (item.questionKind === "run_again" && item.lastError === null) return "worker_question";
  return "unknown";
};

export const isUrgentQuestion = (item: UrgencyView) => URGENT_KINDS.has(escalationKind(item));

/** Work that still starts while open questions hold the board. */
export const isUrgentWork = (item: Pick<UrgencyView, "priority" | "sourceKey">) =>
  item.priority === "urgent" || sourceKind(item.sourceKey) !== null;
