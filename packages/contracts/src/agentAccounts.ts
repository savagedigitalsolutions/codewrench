import * as Schema from "effect/Schema";

import { AgentSecretKind, AgentSecretName, AgentSecretRequest } from "./agentSecrets.ts";
import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Accounts & keys: who may use each stored secret, whether each use needs the owner's OK, what
 * was used when, and the approval cards for secret use, spending and signing in. Nothing in this
 * file has a field for a secret's value.
 */

/** Owner id prefix for an ordinary conversation's own credential scope ("secret-thread:<threadId>"). */
export const THREAD_SECRET_OWNER_PREFIX = "secret-thread:";
/**
 * The same scope as spelled by the Agents-tab line (desktop 97/98, Windows 0.0.67) before the
 * release lines were unified. Rows saved under it stay readable; nothing is rewritten.
 */
export const LEGACY_THREAD_SECRET_OWNER_PREFIX = "thread-secret:";

/** The conversation whose own credential scope this owner id names, or null for a saved agent. */
export const threadOfSecretOwner = (agentId: string): string | null => {
  for (const prefix of [THREAD_SECRET_OWNER_PREFIX, LEGACY_THREAD_SECRET_OWNER_PREFIX])
    if (agentId.startsWith(prefix)) return agentId.slice(prefix.length);
  return null;
};

const text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const id = text(240).check(Schema.isMinLength(1));

// ---------------------------------------------------------------------------------------------
// Card and ID data: refused everywhere, before anything is stored.
// ---------------------------------------------------------------------------------------------

export type PaymentDataProblem = "card_number" | "cvv" | "government_id";

/** What the owner sees when a value, name or field looks like card or ID data. */
export const paymentDataMessage = (problem: PaymentDataProblem): string =>
  problem === "government_id"
    ? "CodeWrench doesn't store government ID numbers."
    : "CodeWrench doesn't store card numbers.";

const luhnValid = (digits: string): boolean => {
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    let digit = digits.charCodeAt(digits.length - 1 - index) - 48;
    if (index % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
};

/** Visa, Mastercard, American Express, Discover, JCB, Diners, UnionPay and Maestro prefixes. */
const CARD_PREFIX = /^(?:4|5[1-5]|2[2-7]|3[47]|3[05689]|6|50|5[6-9])/;

/** A run of 13 to 19 digits, bare or in the usual groups, not part of a longer word or number. */
const CARD_CANDIDATE =
  /(?<![0-9A-Za-z_])(?:\d{13,19}|\d{4}([ -])\d{4}\1\d{4}\1\d{1,7}|\d{4}([ -])\d{6}\2\d{4,5})(?![0-9A-Za-z_])/g;

/** True when the text holds something that is shaped like a card number and passes the Luhn check. */
export const containsCardNumber = (value: string): boolean => {
  for (const match of value.matchAll(CARD_CANDIDATE)) {
    const digits = match[0].replace(/[ -]/g, "");
    if (digits.length >= 13 && digits.length <= 19 && CARD_PREFIX.test(digits) && luhnValid(digits))
      return true;
  }
  return false;
};

const CARD_NAME_TOKENS = new Set(["CVV", "CVV2", "CVC", "CVC2", "CID", "CSC"]);
const CARD_NAME_PATTERNS = [/CARD_?NUM/, /CREDIT_?CARD/, /DEBIT_?CARD/, /CARD_?PAN\b/];
const ID_NAME_PATTERNS = [
  /(^|_)SSN($|_)/,
  /SOCIAL_?SECURITY/,
  /PASSPORT_?(NO|NUM|NUMBER|ID)($|_)/,
  /DRIVERS?_?LICEN[CS]E/,
  /NATIONAL_?ID/,
  /(^|_)ITIN($|_)/,
];

/** A secret's name that says it holds card or ID data, or that has a card number in it. */
export const secretNameProblem = (name: string): PaymentDataProblem | null => {
  const upper = name.toUpperCase();
  if (upper.split("_").some((token) => CARD_NAME_TOKENS.has(token))) return "cvv";
  if (CARD_NAME_PATTERNS.some((pattern) => pattern.test(upper))) return "card_number";
  if (ID_NAME_PATTERNS.some((pattern) => pattern.test(upper))) return "government_id";
  if (containsCardNumber(upper.replaceAll("_", " "))) return "card_number";
  return null;
};

/**
 * A value that is card or ID data. Only values without letters are read as a card number, so a
 * token that happens to hold a long run of digits is not refused; a bare 3 or 4 digit value reads
 * as a security code.
 */
export const secretValueDataProblem = (value: string): PaymentDataProblem | null => {
  const trimmed = value.trim();
  if (/^\d{3,4}$/.test(trimmed)) return "cvv";
  if (/^\d{3}-\d{2}-\d{4}$/.test(trimmed)) return "government_id";
  if (!/[A-Za-z]/.test(trimmed) && containsCardNumber(trimmed)) return "card_number";
  return null;
};

// ---------------------------------------------------------------------------------------------
// Grants, use policy and the use log
// ---------------------------------------------------------------------------------------------

/** "always": a granted agent uses it without asking (today's behaviour). "ask": every use waits for the owner. */
export const AgentSecretUsePolicy = Schema.Literals(["always", "ask"]);
export type AgentSecretUsePolicy = typeof AgentSecretUsePolicy.Type;

/**
 * Who may use a secret. `owner` is the agent (or session) the secret was saved for, which may use
 * it unless the owner revoked that; `agent` and `project` are grants added on the Accounts page.
 */
export const AgentSecretGranteeKind = Schema.Literals(["owner", "agent", "project"]);
export type AgentSecretGranteeKind = typeof AgentSecretGranteeKind.Type;

export const AgentSecretGrantee = Schema.Struct({
  kind: AgentSecretGranteeKind,
  id,
});
export type AgentSecretGrantee = typeof AgentSecretGrantee.Type;

export const AgentSecretGrant = Schema.Struct({
  kind: AgentSecretGranteeKind,
  id,
  /** The agent's or project's name, or the session's title. */
  label: text(240),
  /** Null for the owner's own access. */
  createdAt: Schema.NullOr(text(80)),
});
export type AgentSecretGrant = typeof AgentSecretGrant.Type;

export const AgentSecretUseOutcome = Schema.Literals([
  /** The value was handed over (a file was written or a page was typed into). */
  "used",
  /** An "ask each time" use is waiting for the owner. */
  "requested",
  "allowed_once",
  "allowed_task",
  "denied",
  "expired",
  /** Refused: the agent holds no grant (never had one, or it was revoked). */
  "blocked",
]);
export type AgentSecretUseOutcome = typeof AgentSecretUseOutcome.Type;

export const AgentSecretUseVia = Schema.Literals(["file", "typing", "request", "owner"]);
export type AgentSecretUseVia = typeof AgentSecretUseVia.Type;

export const AGENT_SECRET_PURPOSE_MAX = 300;

export const AgentSecretUse = Schema.Struct({
  id,
  secretId: id,
  secretName: AgentSecretName,
  /** The agent (or session) that asked. */
  agentId: id,
  agentLabel: text(240),
  threadId: Schema.NullOr(text(240)),
  outcome: AgentSecretUseOutcome,
  via: AgentSecretUseVia,
  /** The agent's own words, cleaned. Untrusted: show it as a quotation. */
  purpose: Schema.NullOr(text(AGENT_SECRET_PURPOSE_MAX)),
  createdAt: text(80),
});
export type AgentSecretUse = typeof AgentSecretUse.Type;

/** One stored secret on the Accounts page: metadata, access and recent use. Never a value. */
export const AgentAccountSecret = Schema.Struct({
  id,
  name: AgentSecretName,
  label: text(240),
  kind: AgentSecretKind,
  ownerAgentId: id,
  ownerLabel: text(240),
  policy: AgentSecretUsePolicy,
  grants: Schema.Array(AgentSecretGrant),
  createdAt: text(80),
  updatedAt: text(80),
  lastUse: Schema.NullOr(AgentSecretUse),
  recentUses: Schema.Array(AgentSecretUse),
});
export type AgentAccountSecret = typeof AgentAccountSecret.Type;

export const AgentAccountsSnapshot = Schema.Struct({
  secrets: Schema.Array(AgentAccountSecret),
  /** What a grant can name: the agents and projects on this environment. */
  agents: Schema.Array(Schema.Struct({ id, label: text(240) })),
  projects: Schema.Array(Schema.Struct({ id, label: text(240) })),
});
export type AgentAccountsSnapshot = typeof AgentAccountsSnapshot.Type;

export const AgentAccountsListInput = Schema.Struct({});
export const AgentAccountsSetPolicyInput = Schema.Struct({
  secretId: id,
  policy: AgentSecretUsePolicy,
});
export type AgentAccountsSetPolicyInput = typeof AgentAccountsSetPolicyInput.Type;
export const AgentAccountsGrantInput = Schema.Struct({
  secretId: id,
  grantee: AgentSecretGrantee,
});
export type AgentAccountsGrantInput = typeof AgentAccountsGrantInput.Type;
export const AgentAccountsRotateInput = Schema.Struct({ secretId: id });
export type AgentAccountsRotateInput = typeof AgentAccountsRotateInput.Type;
/** Rotating opens the ordinary secret prompt: this is the request it answers. */
export const AgentAccountsRotateResult = AgentSecretRequest;

// ---------------------------------------------------------------------------------------------
// Approval cards: secret use, spending, signing in
// ---------------------------------------------------------------------------------------------

/** A pending "ask each time" use waits this long for the owner. */
export const AGENT_SECRET_USE_REQUEST_TTL_MS = 60 * 60 * 1_000;
/** "Allow once" must be used within this long. */
export const AGENT_SECRET_ALLOW_ONCE_TTL_MS = 60 * 60 * 1_000;
/** "Allow for this task" covers the asking conversation for this long. */
export const AGENT_SECRET_ALLOW_TASK_TTL_MS = 12 * 60 * 60 * 1_000;
/** After a denial the same conversation is refused this long before it may ask again. */
export const AGENT_SECRET_USE_DENY_COOLDOWN_MS = 10 * 60 * 1_000;
/** A file written for an "ask each time" secret is removed after this long. */
export const AGENT_SECRET_ASK_FILE_TTL_MS = 10 * 60 * 1_000;
export const AGENT_APPROVALS_MAX_PENDING_PER_AGENT = 5;

export const SPEND_EXPIRY_DEFAULT_MINUTES = 60;
const SPEND_EXPIRY_MAX_MINUTES = 24 * 60;
export const SPEND_NOTE_MAX = 500;
export const SPEND_TEXT_MAX = 300;
export const SIGN_IN_URL_MAX = 2_000;

export const AgentSecretUseDecision = Schema.Literals(["allow_once", "allow_task", "deny"]);
export type AgentSecretUseDecision = typeof AgentSecretUseDecision.Type;

export const AgentSecretUseApproval = Schema.TaggedStruct("secret_use", {
  id,
  agentId: id,
  agentLabel: text(240),
  threadId: ThreadId,
  /** Human-readable title of the asking thread, when available. */
  threadTitle: Schema.optional(Schema.NullOr(text(240))),
  /** Short plain-text excerpt of the latest assistant message in the thread, when available. */
  latestAssistantPreview: Schema.optional(Schema.NullOr(text(240))),
  secretId: id,
  secretName: AgentSecretName,
  purpose: Schema.NullOr(text(AGENT_SECRET_PURPOSE_MAX)),
  createdAt: text(80),
  expiresAt: text(80),
});
export type AgentSecretUseApproval = typeof AgentSecretUseApproval.Type;

export const SpendApproval = Schema.TaggedStruct("spend", {
  id,
  agentId: id,
  agentLabel: text(240),
  threadId: ThreadId,
  /** Human-readable title of the asking thread, when available. */
  threadTitle: Schema.optional(Schema.NullOr(text(240))),
  /** Short plain-text excerpt of the latest assistant message in the thread, when available. */
  latestAssistantPreview: Schema.optional(Schema.NullOr(text(240))),
  /** A decimal string with up to two places, for example "640.00". */
  amount: text(20),
  currency: text(3),
  payee: text(SPEND_TEXT_MAX),
  purpose: text(SPEND_TEXT_MAX),
  link: Schema.NullOr(text(SIGN_IN_URL_MAX)),
  createdAt: text(80),
  expiresAt: text(80),
});
export type SpendApproval = typeof SpendApproval.Type;

export const SignInApproval = Schema.TaggedStruct("sign_in", {
  id,
  agentId: id,
  agentLabel: text(240),
  threadId: ThreadId,
  /** Human-readable title of the asking thread, when available. */
  threadTitle: Schema.optional(Schema.NullOr(text(240))),
  /** Short plain-text excerpt of the latest assistant message in the thread, when available. */
  latestAssistantPreview: Schema.optional(Schema.NullOr(text(240))),
  url: text(SIGN_IN_URL_MAX),
  host: text(255),
  /** The agent's preview tab, when it named one. */
  tabId: Schema.NullOr(text(240)),
  /** The agent whose own computer shows the page; the card opens its live view. */
  computerAgentId: Schema.optional(Schema.NullOr(id)),
  wall: Schema.Literals(["login", "two_factor", "captcha", "other"]),
  createdAt: text(80),
  /**
   * Other conversations waiting on the same site. They share this one card: answering it
   * answers all of them.
   */
  alsoThreadIds: Schema.optional(Schema.Array(ThreadId)),
});
export type SignInApproval = typeof SignInApproval.Type;

export const AgentApproval = Schema.Union([AgentSecretUseApproval, SpendApproval, SignInApproval]);
export type AgentApproval = typeof AgentApproval.Type;

export const AgentApprovalList = Schema.Struct({ approvals: Schema.Array(AgentApproval) });
export type AgentApprovalList = typeof AgentApprovalList.Type;

export const AgentApprovalAnswerInput = Schema.Union([
  Schema.TaggedStruct("secret_use", { id, decision: AgentSecretUseDecision }),
  Schema.TaggedStruct("spend", {
    id,
    decision: Schema.Literals(["approve", "deny"]),
    /** The owner's own words, if any. Recorded with the answer. */
    note: Schema.optional(text(SPEND_NOTE_MAX)),
  }),
  Schema.TaggedStruct("sign_in", { id, decision: Schema.Literals(["done", "dismiss"]) }),
]);
export type AgentApprovalAnswerInput = typeof AgentApprovalAnswerInput.Type;

export const AgentApprovalAnswerResult = Schema.Struct({
  kind: Schema.Literals(["secret_use", "spend", "sign_in"]),
  id,
  status: text(40),
});
export type AgentApprovalAnswerResult = typeof AgentApprovalAnswerResult.Type;

export class AgentApprovalError extends Schema.TaggedError<AgentApprovalError>()(
  "AgentApprovalError",
  {
    reason: Schema.Literals([
      "not_found",
      "resolved",
      "expired",
      "invalid_amount",
      "invalid_currency",
      "invalid_url",
      "card_data",
      "limit",
      "not_an_agent_thread",
      "storage",
    ]),
  },
) {
  override get message() {
    return this.reason === "card_data"
      ? paymentDataMessage("card_number")
      : `Agent approvals: ${this.reason.replaceAll("_", " ")}.`;
  }
}

// ---------------------------------------------------------------------------------------------
// MCP tools: spend_request, spend_status, sign_in_needed
// ---------------------------------------------------------------------------------------------

export const SpendRequestMcpInput = Schema.Struct({
  amount: TrimmedNonEmptyString.check(Schema.isMaxLength(20)).annotate({
    description: 'The amount as a decimal string with up to two places, for example "640.00".',
  }),
  currency: TrimmedNonEmptyString.check(Schema.isMaxLength(3)).annotate({
    description: "The three-letter currency code, for example USD.",
  }),
  payee: TrimmedNonEmptyString.check(Schema.isMaxLength(SPEND_TEXT_MAX)).annotate({
    description: "Who would be paid, for example 'County health department'.",
  }),
  purpose: TrimmedNonEmptyString.check(Schema.isMaxLength(SPEND_TEXT_MAX)).annotate({
    description: "What the money is for, in a sentence. The owner reads this before answering.",
  }),
  link: Schema.optional(
    text(SIGN_IN_URL_MAX).annotate({
      description: "An https link to the item, invoice or checkout page, if there is one.",
    }),
  ),
  expiresInMinutes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: SPEND_EXPIRY_MAX_MINUTES })).annotate({
      description: `How long the owner has to answer, in minutes. Defaults to ${SPEND_EXPIRY_DEFAULT_MINUTES}.`,
    }),
  ),
});
export type SpendRequestMcpInput = typeof SpendRequestMcpInput.Type;

export const SpendStatus = Schema.Literals(["pending", "approved", "denied", "expired"]);
export type SpendStatus = typeof SpendStatus.Type;

export const SpendRequestMcpResult = Schema.Struct({
  requestId: id,
  status: SpendStatus,
  expiresAt: text(80),
  decidedAt: Schema.optional(text(80)),
  /** The owner's own words, when the owner typed any. */
  ownerNote: Schema.optional(text(SPEND_NOTE_MAX)),
});
export type SpendRequestMcpResult = typeof SpendRequestMcpResult.Type;

export const SpendStatusMcpInput = Schema.Struct({ requestId: id });
export type SpendStatusMcpInput = typeof SpendStatusMcpInput.Type;

export const SignInNeededMcpInput = Schema.Struct({
  url: TrimmedNonEmptyString.check(Schema.isMaxLength(SIGN_IN_URL_MAX)).annotate({
    description: "The page that asks for the sign-in, 2FA code or CAPTCHA.",
  }),
  tabId: Schema.optional(
    text(240).annotate({ description: "Your preview tab that shows the page, from preview_open." }),
  ),
  computer: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "true when the page is on your computer (the computer tool, or your browser tools if they run there) rather than a preview tab in the owner's app. The owner then signs in through that computer's live view, and the sign-in stays saved there. While the shared browser is on, the card opens the shared browser instead and the sign-in is saved there, not on your computer. Your computer actions wait until the owner presses Done.",
    }),
  ),
  wall: Schema.optional(
    Schema.Literals(["login", "two_factor", "captcha", "other"]).annotate({
      description: "What stopped you. Defaults to login.",
    }),
  ),
});
export type SignInNeededMcpInput = typeof SignInNeededMcpInput.Type;

export const SignInNeededMcpResult = Schema.Struct({
  requestId: id,
  status: Schema.Literal("waiting"),
  host: text(255),
  /** Where the owner finds the card, so the agent can say so instead of guessing. */
  ownerSees: text(800),
});
export type SignInNeededMcpResult = typeof SignInNeededMcpResult.Type;

/** What the agent is told after the owner answers; the same words everywhere. */
export const agentSecretUseAnsweredMessage = (
  name: string,
  decision: AgentSecretUseDecision,
): string =>
  decision === "deny"
    ? `The owner denied using the secret ${name}. Do not use it; carry on without it or tell the owner what you need.`
    : `The owner allowed you to use the secret ${name} ${decision === "allow_once" ? "once" : "for this task"}. Call secret_file (or preview_type with secretName) again now. Do not print its value.`;
export const spendAnsweredMessage = (
  requestId: string,
  status: "approved" | "denied",
  note: string | null,
): string =>
  status === "approved"
    ? `The owner approved spend request ${requestId}.${note ? ` The owner wrote: "${note}"` : ""} Approval records the owner's yes; it does not pay. Make the purchase yourself only through a payment route the owner already set up, never by asking for a card number.`
    : `The owner did not approve spend request ${requestId}.${note ? ` The owner wrote: "${note}"` : ""} Do not buy it.`;
/** Where a sign-in has to happen, which is the browser the agent's tools will use afterwards. */
export type SignInBrowser = "shared" | "computer" | "tab";
const SIGN_IN_BROWSER_NAMES: Readonly<Record<SignInBrowser, string>> = {
  shared: "the shared browser",
  computer: "your computer's browser",
  tab: "your preview tab",
};
/**
 * Which tools see each browser. The shared browser and a conversation's own computer keep
 * separate sign-ins, and an agent that looked at the wrong one reported a working sign-in as
 * failed (2026-11-11).
 */
const SIGN_IN_CHECK_WITH: Readonly<Record<SignInBrowser, string>> = {
  shared:
    "Look with the preview_* tools (preview_snapshot on your tab, or preview_open with the address): the computer tool and vault_fill drive your own computer, a separate browser that does not have this sign-in.",
  computer:
    "Look on your own computer (the computer tool, or preview_snapshot on the tab you were on): the shared browser is a separate browser.",
  tab: "Look with the preview_* tools on that tab.",
};
export const signInDoneMessage = (host: string, browser: SignInBrowser): string =>
  `The owner pressed Done on the sign-in card for ${host}. That does not show the sign-in worked, so check the page ${SIGN_IN_BROWSER_NAMES[browser]} is on before you rely on it. ${SIGN_IN_CHECK_WITH[browser]} If it still shows a sign-in page, call sign_in_needed again. Otherwise carry on from where you stopped. Never ask for, read out or type the password.`;
/**
 * The card closed by itself: the browser it points at showed a sign-in page and now shows none.
 * The page decides, not the owner, so the agent still looks before relying on it.
 */
export const signInSeenMessage = (host: string, browser: SignInBrowser): string =>
  `The sign-in card for ${host} closed by itself: ${SIGN_IN_BROWSER_NAMES[browser]} is past the sign-in page now. Check the page before you rely on it (reload it if it still shows a sign-in page from before). ${SIGN_IN_CHECK_WITH[browser]} If it asks to sign in again, call sign_in_needed again. Otherwise carry on from where you stopped. Never ask for, read out or type the password.`;
/** The agent's answer to `sign_in_needed`: the owner reads the card in this conversation. */
export const signInCardPlace = (browser: SignInBrowser): string =>
  `The owner sees a sign-in card above the message box in this conversation, and in Tasks > Needs you. Its ${
    browser === "tab"
      ? "Open browser tab button opens your tab"
      : `Open live view button shows ${SIGN_IN_BROWSER_NAMES[browser]} in the side panel, which has its own Done button`
  }. When you tell them, name that browser: a sign-in anywhere else, such as the browser on their own device, does not reach you. Afterwards: ${SIGN_IN_CHECK_WITH[browser]}`;
