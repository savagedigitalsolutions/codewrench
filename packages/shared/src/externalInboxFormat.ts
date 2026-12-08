import { titleCaseLabel } from "./calmInbox.ts";

// Lives in calmInbox (which sorts by it) so the two modules do not import each other.
export { externalRepliedSinceAsked } from "./calmInbox.ts";

const ACRONYMS = new Set(["sms", "mms", "sla", "ai", "crm", "pdf", "faq", "raw", "url", "vip"]);

/** Title Case for a slug, keeping known acronyms in capitals ("sms_consent" reads "SMS Consent"). */
function labelFromSlugWords(words: string): string {
  return titleCaseLabel(words)
    .split(" ")
    .map((word) => (ACRONYMS.has(word.toLowerCase()) ? word.toUpperCase() : word))
    .join(" ");
}

/** Short wait age string ("Under 1m", "12m", "2h", "3d"), or null if unavailable. */
export function formatExternalWaitAge(ageMinutes: number | null | undefined): string | null {
  if (typeof ageMinutes !== "number" || !Number.isFinite(ageMinutes) || ageMinutes < 0) {
    return null;
  }
  if (ageMinutes < 1) return "Under 1m";
  if (ageMinutes < 60) return `${Math.floor(ageMinutes)}m`;
  const hours = Math.floor(ageMinutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function formatExternalChannel(channel: string | null | undefined): string | null {
  const trimmed = channel?.trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  if (upper === "SMS") return "SMS";
  if (upper === "EMAIL") return "Email";
  if (upper === "VOICE" || upper === "PHONE" || upper === "CALL") return "Phone";
  if (upper === "SLACK") return "Slack";
  if (upper === "WHATSAPP") return "WhatsApp";
  if (upper === "INSTAGRAM") return "Instagram";
  if (upper === "WEBCHAT") return "Webchat";
  if (upper === "CHAT" || upper === "WEB") return "Chat";
  if (upper === "VOICEMAIL") return "Voicemail";
  if (upper === "ZOLA") return "Zola";
  if (upper === "THE_KNOT" || upper === "THEKNOT") return "The Knot";
  return labelFromSlugWords(trimmed.toLowerCase().replaceAll("_", " "));
}

const KNOWN_REASON_LABELS: Record<string, string> = {
  holding_reply_already_sent: "Holding Reply Sent",
  holding_reply: "Holding Reply Sent",
  answer_right_away: "Immediate Reply Needed",
  client_asked_directly: "Direct Client Question",
  missing_approved_answer: "Needs Approved Answer",
  "consultation: zoom_configuration_unverified": "Zoom Setup Unverified",
  "consultation: configuration_unavailable": "Consultation Setup Unavailable",
  escalation_requested: "Escalation Requested",
  billing: "Billing",
  refund: "Refund",
  pricing: "Pricing",
  contract: "Contract",
  legal: "Legal",
  cancellation: "Cancellation",
  urgent: "Urgent",
  low_confidence: "Low Confidence",
  missing_policy: "Missing Policy",
  needs_owner: "Needs Owner",
  client_asked_for_ryan: "Client Asked for Owner",
};

export function formatEscalationReason(reason: string): string | null {
  const trimmed = reason.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const known = KNOWN_REASON_LABELS[lower];
  if (known) return known;
  if (lower.startsWith("which current approved answer")) return "Needs Approved Answer";
  const cleaned = trimmed
    .replace(/^consultation:\s*/i, "Consultation ")
    .replace(/[_:]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned ? labelFromSlugWords(cleaned) : null;
}

export function formatExternalReasons(
  reasons: ReadonlyArray<string> | null | undefined,
): ReadonlyArray<string> {
  if (!reasons || reasons.length === 0) return [];
  const seen = new Set<string>();
  const formatted: string[] = [];
  for (const reason of reasons) {
    const label = formatEscalationReason(reason);
    if (!label || seen.has(label)) continue;
    seen.add(label);
    formatted.push(label);
  }
  return formatted;
}

/** Turns bare noun-phrase facts or machine reason slugs into a natural English question. */
export function formatExternalQuestionPrompt(
  rawQuestion: string,
  clientName: string | null | undefined,
): string {
  const trimmed = rawQuestion.trim();
  const who = clientName?.trim() || "this client";
  if (!trimmed) return `What should Team Inbox tell ${who}?`;
  if (/^respond to\s+.+:\s*["“”]/i.test(trimmed)) {
    return clientName?.trim()
      ? `How should Team Inbox reply to ${who}'s message below?`
      : "How should Team Inbox reply to this client's message?";
  }
  const lower = trimmed.toLowerCase();
  if (lower === "the answer to their question" || lower === "answer to their question") {
    return `What should Team Inbox tell ${who}?`;
  }
  if (lower === "the date's availability" || lower === "date availability") {
    return `Is ${who}'s requested date available?`;
  }
  if (/^consultation:\s*zoom_configuration_unverified$/i.test(trimmed)) {
    return `Which consultation option should Team Inbox offer ${who} while the Zoom link setup is unverified?`;
  }
  if (/^consultation:\s*configuration_unavailable$/i.test(trimmed)) {
    return `How should Team Inbox schedule ${who}'s consultation while scheduling setup is unavailable?`;
  }
  if (trimmed.includes("Which current approved answer applies to this client?")) {
    if (lower.includes("zoom_configuration_unverified")) {
      return `Which approved consultation answer applies for ${who}? (Zoom consultation setup is not verified yet.)`;
    }
    if (lower.includes("configuration_unavailable")) {
      return `Which approved consultation answer applies for ${who}? (Consultation setup is unavailable.)`;
    }
    return `Which approved answer should Team Inbox use for ${who}?`;
  }
  if (!trimmed.endsWith("?") && /^(?:the|a|an|whether|their)\s+/i.test(trimmed)) {
    return `Can you confirm ${trimmed} for ${who}?`;
  }
  return trimmed;
}

export function messageSpeakerLabel(
  direction: string,
  authorType: string | null | undefined,
  clientName: string | null | undefined,
): string {
  if (direction === "INBOUND") return clientName?.trim() || "Client";
  const author = (authorType ?? "").trim().toUpperCase();
  if (author === "AI" || author === "ASSISTANT" || author === "AGENT") return "Team Inbox";
  if (author === "HUMAN" || author === "ADMIN" || author === "STAFF") return "Team";
  return "Outbound";
}

/**
 * "Already Replied 2h Ago by Team Inbox" for a question someone already answered the client on, or
 * null when nobody has. `nowMs` is the caller's clock so the label stays stable between renders.
 */
export function formatExternalRepliedSince(
  replied: { readonly at: string; readonly by: string } | null | undefined,
  nowMs: number,
): string | null {
  if (!replied) return null;
  const at = Date.parse(replied.at);
  const age = Number.isFinite(at)
    ? formatExternalWaitAge(Math.max(0, (nowMs - at) / 60_000))
    : null;
  const when = age === null ? "" : age === "Under 1m" ? " Just Now" : ` ${age} Ago`;
  const by = replied.by.trim();
  return `Already Replied${when}${by ? ` by ${by}` : ""}`;
}

/** What the scope choice on a Team Inbox answer does, said plainly for the line under it. */
export function externalAnswerScopeHint(thisClientOnly: boolean): string {
  return thisClientOnly
    ? "Team Inbox uses this answer for this client only."
    : "Team Inbox remembers this answer for future clients too.";
}

/**
 * The line a card shows once the owner's answer reached Team Inbox. `sharedAnswerSaved` is the
 * portal's word on whether it kept a shared answer; unknown (an older server or portal) claims
 * nothing about future clients.
 */
export function externalAnswerConfirmation(
  thisClientOnly: boolean,
  sharedAnswerSaved?: boolean | null,
): string {
  if (thisClientOnly) {
    return "Answer sent. Kept for this client only; Team Inbox will redraft her reply from it.";
  }
  return sharedAnswerSaved === true
    ? "Answer sent and saved for future clients. Team Inbox will redraft her reply from it."
    : "Answer sent. Team Inbox will redraft her reply from it.";
}
