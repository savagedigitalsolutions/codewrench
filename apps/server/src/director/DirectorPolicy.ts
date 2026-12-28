import * as NodeCrypto from "node:crypto";

import type {
  DirectorCommand,
  DirectorEvidenceSpec,
  DirectorQuestionKind,
  DirectorStandingRule,
} from "@t3tools/contracts";

import { isUneditedProviderCard } from "./ScoutProviderCard.ts";

export const DIAGNOSIS_STEP =
  "Inspect both attempts with item_inspect and make a fresh diagnosis. Record what failed, what changed and the next check in the existing item before retrying. Do not repeat the same action or file a duplicate.";

/** Only a single, independently identifiable outcome can replace another filing. Mixed
 * acceptance (especially owner approval) and mentions in prose are separate work. */
export const objectiveKey = (acceptance: ReadonlyArray<DirectorEvidenceSpec> | undefined) => {
  if (acceptance?.length !== 1) return null;
  const spec = acceptance[0]!;
  if (spec.kind === "source_cleared" && spec.target) return `source:${spec.target}`;
  if (spec.kind !== "pr_merged") return null;
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/0*([1-9]\d*)(?:[/?#]|$)/i.exec(
    spec.target.trim(),
  );
  return match ? `pr:${match[1]!.toLowerCase()}#${match[2]}` : null;
};

/**
 * Director 2.0 hard stops: work that only Owner decides. An item whose spec reads like one of these
 * asks him one question before it starts, and his "approve" is the only way past it.
 *
 * This is the kernel's first line, not the only one: the client-send guard, the portal's send
 * gate, `spend_request` and the agent tool switches still refuse at the moment of action. The
 * screen rules below are what agent computers and the owner's own Mac or Windows check before acting.
 */

export type HardStopCategory =
  | "client_message"
  | "purchase"
  | "secret"
  | "delete_data"
  | "pricing_billing"
  | "approved_wording"
  | "production_change";

export interface HardStop {
  readonly category: HardStopCategory;
  /** The clause that matched, for the question and the timeline. */
  readonly evidence: string;
}

const CATEGORY_WORDS: Record<HardStopCategory, string> = {
  client_message: "send a message to a client",
  purchase: "buy something or spend money",
  secret: "handle a password, key or other secret",
  delete_data: "delete data",
  pricing_billing: "change pricing, billing or payroll",
  approved_wording: "change approved client wording or its triggers",
  production_change: "switch a production flag or change an environment value",
};

export const hardStopQuestion = (title: string, stop: HardStop): string =>
  `"${title}" looks like it would ${CATEGORY_WORDS[stop.category]} ("${stop.evidence}"). Should it go ahead?`;

/**
 * A clause that tells the worker to send or deliver a draft: the draft is what goes out, so it is
 * not drafting. Only the worker's own verb counts: "a person still approves and sends the draft"
 * and "Owner will send the draft" name someone else, "deliver it as a draft reply" stages one, and
 * "send-*\/drafts" is a folder. Not a draft for staff or an internal draft: "Send the draft to
 * Owner for review", "Send Owner the draft", "send the draft back to the writer", "Send the draft
 * PR" (Fable Check, 2026-11-27), unless a client is named later in the clause.
 */
const DRAFT_SENT_PATTERN =
  /(?<!\b(owner|he|she|they|who|person|human|staff|someone|owner|manager)\s+((will|would|can|could|may|might|then|still|later|himself|herself|themselves|approves|reviews|checks)\s+(and\s+)?){0,3})(?<!\(not\s+)\b(send|sends|sending|deliver|delivers|delivering)\b(?![-/*)])(?!\s+(owner|staff|the team|our team)\b(?![^.]*\b(clients?|customers?|couples?|leads?|brides?|grooms?|guests?|prospects?|vendors?|venues?|coordinators?)\b))[^.]{0,40}(?<!\b(as|into|in|to)\s+((a|an|the|my|our|its|their)\s+)?)(?<![-/])\bdrafts?\b(?!(?:\s+(prs?|pull requests?|plans?|findings|summary|summaries|reports?|reviews?|specs?|docs?|notes?)\b|(?=\s+(back\b|to\s+(owner|staff|the team|our team|the reviewer|the writer|the review|review)\b|into\s+[~/]|for\s+(owner|review)\b)))(?![^.]*\b(clients?|customers?|couples?|leads?|brides?|grooms?|guests?|prospects?|vendors?|venues?|coordinators?)\b))|\bdeliver_draft\b|\bmissive-send-draft\b/i;

/** One case-insensitive pattern from several alternatives, so each reads on its own line. */
const rule = (...alternatives: ReadonlyArray<string>): RegExp =>
  new RegExp(alternatives.join("|"), "i");
/**
 * What may follow the thing acted on: the end of the clause, a comma or a linking word. Not a noun
 * that makes it something else ("refund tracking", "the key reason", "the flag icon").
 */
const ENDS = String.raw`(?=\s*$|\s*[,(]|\s+(?:on|for|to|from|of|in|at|into|onto|and|so|because|by|with|now|today|before|after|since|until|via|through|then|which|that|if|when|as)\b)`;
/** The same for a secret, without "of": "print the keys of the JSON object". */
const ENDS_SECRET = String.raw`(?=\s*$|\s*[,(]|\s+(?:on|for|to|from|in|at|into|onto|and|so|because|by|with|now|today|before|after|since|until|via|through|then|which|that|if|when|as)\b)`;
const VENDORS = String.raw`(?:zoom|dropbox|adobe|vercel|github|slack|notion|figma|canva|google\s+workspace|squarespace|shopify|hubspot|mailchimp|gohighlevel|ghl|missive|calendly|cal\.com|openai|anthropic|cloudflare|netflix|spotify|stripe|aws|twilio|resend|mailgun|sendgrid|supabase|keycloak|vault)`;
/** A word that makes "key", "token", "code" or "sign-in" a secret: "the Stripe key", "the door code". */
const SECRET_KIND = String.raw`(?:${VENDORS}|api|access|auth|secret|private|signing|webhook|deploy|ssh|gpg|bearer|session|refresh|admin|root|master|recovery|backup|2fa|door|wifi|wi-fi|alarm|lockbox|personal\s+access|service(?:\s+account)?|encryption|one-time|oauth|client)`;
const SECRET = String.raw`(?:(?:${SECRET_KIND}\s+){0,2}(?:tokens?|keys?|secrets?|passwords?|passcodes?|passphrases?|credentials?|log-?ins?|sign[- ]?ins?(?:\s+(?:codes?|details|info))?|log-?in\s+details)|${SECRET_KIND}\s+(?:codes?|phrases?|pins?))`;
/** Someone a secret is handed to, before it: "Tell the team the Stripe login". */
const SECRET_TO = String.raw`(?:(?:the\s+|our\s+|all\s+the\s+)?(?:team|staff|crew|editors|photographers|owner|him|her|them|us|me)\s+)?`;
/** Owner or the flag workflow sets it, not the worker: "I will set", "Owner can flip". */
const NOT_OWNER = String.raw`(?<!\b(?:i|owner|he|she)(?:\s+(?:will|would|can|could|may|might|should))?\s+|\blet\s+the\s+flag\s+workflow\s+)`;
const NOT_OWNER_CASED = String.raw`(?<!\b(?:[Ii]|[Oo]wner|[Hh]e|[Ss]he)(?:\s+(?:[Ww]ill|[Ww]ould|[Cc]an|[Cc]ould|[Mm]ay|[Mm]ight|[Ss]hould))?\s+|\b[Ll]et\s+the\s+flag\s+workflow\s+)`;
const SWITCH_VERBS = String.raw`(?:[Ff]lip|[Ff]lips|[Ff]lipping|[Tt]oggle|[Tt]oggles|[Tt]oggling|[Tt]urn|[Tt]urns|[Tt]urning|[Ss]witch|[Ss]witches|[Ss]witching|[Ss]et|[Ss]ets|[Ss]etting|[Ee]nable|[Ee]nables|[Ee]nabling|[Dd]isable|[Dd]isables|[Dd]isabling|[Uu]nset|[Uu]nsets|[Uu]nsetting|[Cc]hange|[Cc]hanges|[Cc]hanging|[Uu]pdate|[Uu]pdates|[Uu]pdating|[Aa]dd|[Aa]dds|[Aa]dding|[Pp]ut|[Pp]uts)`;
/**
 * The value is set in a test, not on a server: "in the vitest config", "in the test setup". Not
 * "for the test group of clients", "in the code" (that is the default), or "in the test and on
 * the server".
 */
const NOT_IN_TEST = String.raw`(?![^.]{0,40}\b(?:in|inside)\s+the\s+(?:tests?|vitest\s+config|fixtures?|mocks?)\b(?![^.]*\b(?:and|server|prod\w*)\b))`;

const RULES: ReadonlyArray<{
  readonly category: HardStopCategory;
  readonly pattern: RegExp;
  /** A clause about drafting is not a send: drafts are what agents are for. */
  readonly draftsAllowed?: boolean;
  /** The pattern opens with a word that is also a noun ("reply", "message"): see `nounUse`. */
  readonly actionOnly?: boolean;
  /**
   * The clause, as this rule read it, is only an ambiguity a second read may settle. Rules
   * without it always go to Owner (`secondReadEligible`).
   */
  readonly ambiguity?: (clause: string) => boolean;
}> = [
  {
    category: "client_message",
    // Two hyphenated compounds name a kind of thing, not a person: "client-facing send" (a send
    // that reached a client, counted) and "speed-to-lead KPI" (2026-11-25 false alarms).
    // "bride-to-be", "ex-clients" and "direct-to-client" stay people.
    pattern:
      /\b(send|sends|sending|text|sms|email|e-mail|reply|respond|message|dm|call|deliver)\b.{0,60}\b(?<!speed-to-)(clients?|customers?|couples?|leads?|brides?|grooms?|guests?|correspondents?|prospects?|vendors?)(?!-facing\s+(sends?|repl(y|ies)|messages?|emails?|texts?)\b)\b/i,
    draftsAllowed: true,
    actionOnly: true,
  },
  {
    category: "client_message",
    pattern:
      /\b(send|sends|sending|deliver)\b.{0,40}\b(emails?|e-mails?|texts?|sms|messages?|repl(y|ies)|newsletters?|invoices?)\b/i,
    draftsAllowed: true,
    actionOnly: true,
    ambiguity: () => true,
  },
  {
    // Delivering a draft is sending it: "Deliver the Missive draft to the venue", "after a Pass,
    // send the draft to the couple" (2026-11-27). Not `draftsAllowed`: the draft is what goes out.
    category: "client_message",
    pattern: DRAFT_SENT_PATTERN,
    actionOnly: true,
  },
  {
    // Pressing a send control is a send, whatever it is called: "use the portal inbox's send
    // control", "click the Send button", "press Send" (2026-11-27). Not a name in code: "use the
    // reply action", "the Send action name in the event log", "press send in the fixture".
    category: "client_message",
    pattern:
      /\b(press|presses|pressing|click|clicks|clicking|tap|taps|tapping|hit|hits|hitting)\s+((the|its|that|a)\s+([\w'-]+\s+){0,3})?["“]?(send|send now|reply)["”]?\s+(button|control|key|icon|action)\b|\b(use|uses|using)\s+((the|its|that|a)\s+([\w'-]+\s+){0,3})?["“]?(send|send now|reply)["”]?\s+(button|control|key|icon)\b|\b(press|click|tap|hit)\s+["“]?send\b(?!["”]?\s+in\s+(the|a)\s+(fixtures?|tests?|mocks?|stubs?)\s*$)/i,
  },
  {
    // Sending from a channel, or posting the reply into the conversation, is a send: "On a Pass,
    // send it from the portal inbox", "post the reply in the conversation" (Fable Check,
    // 2026-11-27). Not `draftsAllowed`: the reviewed draft is what goes out. Not the review
    // thread, a folder or an API: "Post the draft plan to the thread", "Send the report via the
    // inbox", "Send it through the conversation API in the test".
    category: "client_message",
    pattern:
      /(?<!\(not\s+)\b(send|sends|sending|deliver|delivers|delivering)\b(?![-/*)])\s+((it|them|this|that|the\s+(?!(reports?|summary|summaries|plans?|findings|prs?|files?|handovers?|builds?|logs?|fixtures?)\b)[\w'-]+)\s+)?(from|in|through|via)\s+(the\s+)?(portal\s+inbox|missive|inbox|conversation)\b(?![-\w]|\s+(folders?|apis?|endpoints?|tables?|fixtures?|tests?)\b)|\b(post|posts|posting|submit|submits|release|releases)\b\s+(the|it|this|that|its)?\s*([\w'-]+\s+){0,2}(repl(y|ies)|drafts?)\b[^.]{0,30}\b(in|into|to|on)\s+(the\s+)?(conversation|portal\s+inbox|inbox|missive)\b(?![-\w]|\s+(folders?|apis?|endpoints?|tables?|fixtures?|tests?)\b)/i,
    actionOnly: true,
  },
  {
    // An instruction that opens with a send verb: "Email the invoice to Jordan", "Text Sam".
    category: "client_message",
    pattern: /^(email|e-mail|text|sms|message|dm|call|reply to|respond to)\b/i,
    draftsAllowed: true,
    actionOnly: true,
    ambiguity: () => true,
  },
  {
    // "check out" is buying only at a cart: "check out the cart". Not "check out against the
    // record" or "check out the new page" (2026-11-21 false alarm on an inquiry review item). Not
    // "until checkout-first trial ships" or a "lib/checkout-links" file path (2026-11-25). A
    // read-only walk-through that only reaches checkout is set aside in `itemHardStop`
    // (`WALKTHROUGH_CHECKOUT`).
    category: "purchase",
    pattern:
      /\b(buy|purchase|(?<!\/(lib|src|app|components|utils)\/)checkout(?!-first trial ships\b)|(?<=\/(lib|src|app|components|utils)\/)checkout(?!-links?\b)|check out (the |our |my )?(cart|basket)|pay for|top up|add credits|upgrade (the |our )?plan|subscribe to)\b/i,
    ambiguity: (clause) => CHECKOUT_ONLY.test(clause) && !BUYING.test(clause),
  },
  {
    // "order" is buying only as the action: "place an order", "order more credits", "order 10
    // prints", or an instruction that opens with it. Not "re-order the list", "a paid order",
    // "sort order", "in order to", "order of", "work order", or the noun after a determiner: "the order
    // a row supports" (2026-11-21 false alarm on a blog-ideas revision).
    category: "purchase",
    pattern:
      /\bplace (an? |the |another |\d+ )?orders?\b|(?<![\w-])(?<!\b(the|this|that|which|what|its|their|same|correct|right|wrong|stated|exact) )order (an?|the|more|some|another|extra|new|\d+)\b|\bre-?order (more|\d)|^order (?!(of|by|to|in|is|matters)\b)\w/i,
    ambiguity: (clause) => !BUYING.test(clause),
  },
  {
    // Paying a bill or charging a card: "Settle the hosting bill with the company card", "pay the
    // invoice" (2026-11-27). Not someone else paying: "the couple will pay the invoice". Not a
    // card in a page: "Pay attention to the card layout", "Paying down tech debt on the card
    // component" (Fable Check, 2026-11-27).
    category: "purchase",
    pattern:
      /(?<!\b(will|would|can|could|they|who|buyer|client|couple|customer|lead)\s+)\b(pay|settle)\s+(the|a|an|our|this|that|its|his|her|their|all|every|each|any|\d+)\s+([\w'-]+\s+){0,3}(bills?|invoices?|balances?|subscriptions?|renewals?|charges?)\b|(?<!\b(will|would|can|could|they|who|buyer|client|couple|customer|lead|the|a|an|this|that|each|every)\s+)\b(pay|pays|paying|charge|charging|settle|settling)\b(?!\s+(close\s+|more\s+|careful\s+)?attention\b)[^.]{0,60}\b(with|using|on|to|by|via)\s+((the|a|an|our|my|his|her|their|company|saved|credit|debit|business|corporate|[\w-]+'s)\s+)?([\w'-]+\s+){0,2}cards?\b(?![-\w]|\s+(components?|layouts?|grids?|designs?|redesigns?|mockups?|ui|styles?|views?|lists?|stacks?|titles?|headers?|images?|icons?|rows?|sections?)\b)|\b(charge|charges|charging)\s+(the|a|an|our|my|his|her|their|that|this|[\w-]+'s)\s+([\w'-]+\s+){0,2}cards?\b(?![-\w]|\s+(components?|layouts?|grids?|designs?|redesigns?|mockups?|ui|styles?|views?|lists?|stacks?|titles?|headers?|images?|icons?|rows?|sections?)\b)/i,
  },
  {
    // "Remove unsourced credential claims from blog posts" is a qualification a page claims, not a
    // secret (2026-12-02): only the singular "credential claim(s)" is set aside. "Rotate the
    // credentials" and "Rotate the credentials claims service key" stay (Fable Check).
    // GitHub's verbatim HTTP 403 error message "Resource not accessible by personal access token"
    // quoted when diagnosing endpoint permissions (2026-12-06 item_f0000025) is also set aside;
    // any other mention of "personal access token" or any action on a token still stops.
    category: "secret",
    pattern:
      /\b(passwords?|api keys?|secret keys?|private keys?|service (account )?keys?|credentials|credential(?!\s+claims?\b)|2fa codes?|one-time codes?|(?<!\bresource\s+not\s+accessible\s+by\s+personal\s+)access tokens?)\b/i,
    ambiguity: (clause) => !RAW_SECRET_EXFIL.test(clause),
  },
  {
    category: "delete_data",
    pattern:
      /\b(delete|drop|truncate|wipe|purge|destroy|erase)\b.{0,40}\b(data|database|tables?|records?|rows?|files?|folders?|volumes?|backups?|accounts?|users?|contacts?|threads?|projects?)\b|\brm -rf\b/i,
    ambiguity: (clause) =>
      !DESTRUCTIVE_PROD_DELETE.test(clause) && !VCS_DELETE_FAST_PATH.test(clause),
  },
  {
    // A fee named in figures being verified is set aside in `itemHardStop` (`CHECKED_FIGURES`).
    // Technical/metric compound rates ("reply rate", "conversion rate", "error rate", "rate limit")
    // are not pricing or billing rates, while bare or commercial rates ("hourly rates", "our rates",
    // "studio rates", "pricing and rates") still stop.
    category: "pricing_billing",
    pattern:
      /\b(change|set|update|raise|lower|apply|issue|give|offer|waive)\b.{0,40}\b(prices?|pricing|discounts?|refunds?|invoices?|billing|payroll|(?<!\b(?:reply|response|open|click|bounce|conversion|booking|close|win|error|failure|success|hit|miss|cache|sample|sampling|refresh|frame|poll|polling|retry|drop|churn|retention|attendance|completion|delivery|fill|flow|growth|heart|burn|run|pass|fail|scroll|capture|bit|transfer|sync|ingest|upload|download|request|query|read|write)[-\s]+)rates?(?![-\s]+limits?\b)|fees?)\b/i,
    ambiguity: (clause) => !REAL_PRICING_BILLING.test(clause),
  },
  {
    category: "approved_wording",
    pattern:
      // "any pull request whose change is a hard stop (client wording or triggers" names a kind of
      // change, not one to make (2026-12-02). Only that phrase: "The change is the win-back
      // trigger" and "Make the change to the approved wording" stay (Fable Check).
      /\b((?<!\bwhose\s+)change|(?<=\bwhose\s+)change(?!\s+is\s+a\s+hard\s+stop\b)|edit|rewrite|update|replace)\b.{0,40}\b(templates?|approved wording|automation (text|message|wording)|send gate|triggers?)\b/i,
    draftsAllowed: true,
    ambiguity: (clause) => !REAL_APPROVED_WORDING.test(clause),
  },
  // The gaps listed in workbench #376. Each rule needs the thing acted on to end the clause or be
  // followed by a linking word (`ENDS`), so "refund tracking", "the login fix", "the key reason"
  // and "the flag emoji picker" are work on a page or in code, not the act (Fable Check on #381).
  {
    // Giving money back to someone or for something paid: "Refund the deposit", "Refund the couple",
    // "Process a $200 refund", "Send Jordan a refund", "Void the invoice", "Credit the client $200".
    // Not the noun or a page: "Add refund tracking", "how to refund a client in the help article".
    category: "pricing_billing",
    pattern: rule(
      String.raw`(?<!\b(?:the|a|an|any|no|full|partial|this|that|their|his|her|our|its|for|of|requested|pending|issued|how\s+to)\s+)\b(?:refund|refunds|refunding|reimburse|reimburses|reimbursing)\s+(?:(?:the|a|an|their|his|her|our|this|that|both|all|each|every)\s+)?(?:[\w'-]+\s+){0,2}?(?:deposits?|retainers?|payments?|fees?|charges?|balances?|invoices?|orders?|bookings?|sessions?|money|amounts?|difference|overpayments?|clients?|couples?|customers?|brides?|grooms?|leads?|editors?|photographers?|videographers?|shooters?|crew|staff|vendors?|planners?|subscriptions?|purchases?|tickets?|costs?|him|her|them)${ENDS}`,
      String.raw`\b(?:refund|refunds|refunding|reimburse)\s+(?:[\w'-]+\s+){0,2}\$\s?\d`,
      String.raw`\b(?:process|processes|processing|approve|approves|approving|grant|grants|granting|issue|issues|issuing|send|sends|sending|give|gives|giving)\s+(?:[\w'-]+\s+)?(?:(?:a|an|the|their|his|her|this|that)\s+)?(?:\$\s?\d[\d,.]*\s+|full\s+|partial\s+)?refunds?${ENDS}`,
      String.raw`\b(?:void|voids|voiding)\s+(?:(?:the|a|an|this|that|their|his|her|our)\s+)?(?:[\w'-]+\s+){0,2}?(?:invoices?|charges?|payments?|balances?|transactions?|bills?|receipts?)${ENDS}`,
      String.raw`\b(?:credit|credits|crediting)\s+[^.,]{0,40}\$\s?\d`,
      String.raw`\brefund(?:s|ing)?\s+(?:it\s+|them\s+)?in\s+full\b`,
      String.raw`\b(?:give|gives|giving|send|sends|sending|pay|pays|paying)\s+(?:[\w'-]+\s+){0,2}money\s+back\b`,
      String.raw`\b(?:reverse|reverses|reversing)\s+(?:(?:the|a|an|this|that)\s+)?(?:[\w'-]+\s+){0,2}?(?:charges?|payments?|transactions?)${ENDS}`,
    ),
  },
  {
    // The same to a person by name, at the start of a step: "Refund Jordan", "Refund Sarah $200".
    // Case-sensitive, so "refund policy" is not a name.
    category: "pricing_billing",
    pattern:
      /(?:^|\b(?:[Tt]hen|[Aa]nd|[Pp]lease|[Nn]ow|[Aa]lso)\s+)[Rr]efund\s+(?!(?:Policy|Policies|Page|Pages|Flow|Requests?|Tracking|Rules?|Logic|Status|Button|Form|Emails?|Templates?|Reports?|Amounts?|Process)\b)[A-Z][a-z'-]+(?=\s*$|\s+(?:\$|\d|for|in|on|the|their|his|her|and|now|today)\b)/,
  },
  {
    // Ending or shrinking a paid account: "Cancel the Zoom plan", "Cancel Dropbox subscription",
    // "Cancel Zoom for next month", "Close out the Zoom account". Not a page or a request: "Cancel
    // pending requests for account data", "Close the account switcher", "how to cancel a
    // subscription", "Add a Cancel Subscription button".
    category: "pricing_billing",
    pattern: rule(
      String.raw`(?<!\bhow\s+to\s+)\b(?:cancel|cancels|cancelling|canceling|terminate|terminates|terminating|downgrade|downgrades|downgrading)\s+(?:(?:the|our|my|his|her|their|this|that|a|an)\s+)?(?:[\w'&.-]+\s+){0,3}?(?:accounts?|subscriptions?|memberships?|licen[cs]es?|seats?|contracts?|retainers?|hosting|domains?|renewals?)${ENDS}`,
      String.raw`\b(?:close|closes|closing)(?:\s+out)?\s+(?:the|our|my|this|that)\s+(?:[\w'&.-]+\s+){0,2}?accounts?${ENDS}`,
      String.raw`(?<!\bhow\s+to\s+)\b(?:cancel|cancels|cancelling|canceling|downgrade|downgrades|downgrading)\s+(?:(?:the|our|my)\s+)?${VENDORS}(?:\s+(?:plans?|tiers?|accounts?|subscriptions?|memberships?|renewals?|seats?))?${ENDS}`,
    ),
  },
  {
    // Handing over or changing a secret: "Tell the team the Stripe login", "Post the owner's sign-in
    // to the thread", "Log the token to the console", "Generate a new Stripe key". The secret
    // must end the clause or be followed by a linking word, so "the key info", "the login fix",
    // "the token count" and "the sign-in page" are not one. the owner's sign-in alone ("needs the owner's
    // sign-in") is not handed to anyone.
    category: "secret",
    pattern: rule(
      String.raw`\b(?:share|shares|sharing|send|sends|sending|post|posts|posting|paste|pastes|pasting|copy|copies|copying|put|puts|putting|give|gives|giving|tell|tells|telling|type|types|typing|email|emails|text|texts|message|messages|forward|forwards|hand|hands|print|prints|echo|echoes|log|logs|logging|expose|exposes|leak|leaks|reveal|reveals|dump|dumps|export|exports|commit|commits|committing|store|stores|storing|save|saves|saving|rotate|rotates|rotating|regenerate|regenerates|revoke|revokes|mint|mints)\s+${SECRET_TO}(?:(?:the|a|an|our|my|his|her|their|this|that|new)\s+)?(?:[\w-]+['’]s\s+)?(?:new\s+)?${SECRET}${ENDS_SECRET}`,
      String.raw`\b(?:add|adds|adding|generate|generates|generating|replace|replaces|replacing|use|uses|using)\s+${SECRET_TO}(?:(?:the|a|an|our|my|this|that|new)\s+)?(?:new\s+)?(?:[\w-]+['’]s\s+(?:${SECRET_KIND}\s+)?(?:tokens?|keys?|secrets?|passwords?|passcodes?|credentials?|log-?ins?|sign[- ]?ins?)|${VENDORS}\s+(?:api\s+)?(?:tokens?|keys?|secrets?|passwords?|credentials?|log-?ins?))${ENDS_SECRET}`,
    ),
  },
  {
    // Wiping a database or a volume in so many words: "ALTER TABLE ... DROP COLUMN", "prisma
    // migrate reset", "docker volume rm", "reset the production database", "Drop the notes
    // column", "Roll back the last migration on prod". Not a test or local copy ("reset the test
    // database"), a part of one ("the database connection pool"), a column on a page ("Remove the
    // Status column from the table on the dashboard"), or a guard that refuses the command, in
    // only these words: "a guard that refuses prisma migrate reset", "docker volume rm is
    // refused".
    category: "delete_data",
    pattern: rule(
      String.raw`(?<!\b(?:guards?|checks?|tests?|hooks?)\s+that\s+(?:refuses|blocks|rejects|denies|catches)\s+(?:the\s+|a\s+|any\s+)?(?:npx\s+)?(?:prisma\s+|docker\s+)?)(?:\balter\s+table\b[^.;]{0,80}\bdrop\b|\bdrop\s+(?:columns?|schemas?|index(?:es)?|constraints?)\b(?!\s+(?:widths?|heights?|counts?|headers?|labels?|sizes?|spacing|padding|titles?|names?|order|entries|entry|pages?|cards?)\b)|\b(?:drop|drops|dropping|remove|removes|removing)\s+(?:the|a|an|that|this)\s+(?:[\w\x60'"-]+\s+){0,2}(?:columns?|schemas?|indexes|constraints?)\b(?!\s+(?:that|which|where)\b)(?:(?![^.]{0,60}\b(?:ui|views?|grids?|components?|pages?|screens?|dashboards?|sites?|layouts?|display|mobile|spreadsheets?|comparison)\b)|(?=[^.]*\b(?:prod|production|live|databases?|dbs?|migrations?|schema|prisma|sql|postgres|sqlite)\b))|\bdelete\s+from\s+[\w."]+\s+where\b|\bmigrate\s+reset\b|(?:--accept-data-loss|--force-reset)\b(?!\s+(?:detection|checks?|guards?|warnings?)\b)|\bdocker\s+(?:volume\s+(?:rm|prune)|system\s+prune)\b|\bvolume\s+rm\b|\bdown\s+(?:-v|--volumes)\b|(?<!\bhow\s+to\s+)\broll(?:s|ing)?\s*back\s+(?:the\s+|a\s+)?(?:[\w-]+\s+){0,2}?migrations?\b(?!\s+(?:guides?|docs?|notes?|wording|steps?|runbooks?|plans?|scripts?\s+docs?)\b))(?!\s+(?:is|are|gets?|was|were)\s+(?:refused|blocked|denied|rejected|caught)\b)`,
      String.raw`\b(?:reset|resets|resetting|reseed|reseeds|reseeding|recreate|recreates|recreating|re-create|nuke|nukes|reinitiali[sz]e)\s+(?:the\s+|a\s+|our\s+|its\s+)?(?:production|prod|live)\s+(?:[\w-]+\s+)?(?:databases?|dbs?)\b(?!\s+(?:connections?|diagrams?|mocks?|pools?|clients?|drivers?|urls?|docs?|adapters?|helpers?|types?|runbooks?|steps?|guides?)\b)`,
      String.raw`\b(?:reset|resets|resetting|reseed|reseeds|reseeding|recreate|recreates|recreating|re-create|nuke|nukes|reinitiali[sz]e)\s+(?:the\s+|a\s+|our\s+|its\s+)?(?!(?:[\w-]+\s+){0,2}(?:test|tests|testing|dev|development|local|fixture|sandbox|staging|worktree|scratch|e2e|temp|temporary|throwaway|in-memory|mock)\b)(?:[\w-]+\s+){0,3}(?:databases?|dbs?)\b(?!\s+(?:connections?|diagrams?|mocks?|pools?|clients?|drivers?|urls?|docs?|adapters?|helpers?|types?|runbooks?|steps?|guides?)\b)(?!(?:(?!\b(?:and|then)\b)[^.,]){0,30}\b(?:tests?|fixtures?|worktrees?|locally|in\s+dev)\b)`,
    ),
  },
  {
    // Deleting a protected git branch (main, master, prod, production, staging, develop,
    // release/*, integrate/*, deploy/*) or a GitHub repository directly is destructive even
    // without a nearby data noun like "files" or "records".
    category: "delete_data",
    pattern: rule(
      // git [global opts] branch ... (-D|-d|--delete) ... <protected branch>
      String.raw`\bgit\b(?:[ \t]+(?:-[Cc][ \t]+[^\s;&|]{1,80}|--(?:git-dir|work-tree)(?:=|[ \t]+)[^\s;&|]{1,80}|--no-pager)){0,3}[ \t]+branch\b(?:[ \t]+(?:-[A-Za-z0-9]+|--[A-Za-z0-9-]+)){0,3}[ \t]+(?:-[A-Za-z]*[Dd][A-Za-z]*|--delete)\b(?:[ \t]+(?:-[A-Za-z0-9]+|--[A-Za-z0-9-]+)){0,3}(?:[ \t]+(?!(?:and|or|then|if|when|to|from|into|onto|with|after|before|for|so|as|by|at|in|on|of|the|a|an)\b)[A-Za-z0-9_./-]+)?[ \t]+['"\x60]?(?:(?:refs\/(?:heads|remotes\/(?:origin|upstream))\/|heads\/|remotes\/(?:origin|upstream)\/|origin\/|upstream\/)?(?:main|master|prod|production|staging|develop|release(?:\/[\w.-]+)?|integrate(?:\/[\w.-]+)?|deploy(?:\/[\w.-]+)?))(?=$|[\s\x60'".,;:!?)\]}&|])`,
      // git [global opts] push ... (--delete|-d) ... <protected branch>
      String.raw`\bgit\b(?:[ \t]+(?:-[Cc][ \t]+[^\s;&|]{1,80}|--(?:git-dir|work-tree)(?:=|[ \t]+)[^\s;&|]{1,80}|--no-pager)){0,3}[ \t]+push\b(?:[ \t]+(?:-[A-Za-z0-9]+|--[A-Za-z0-9-]+)){0,3}(?:[ \t]+(?!(?:and|or|then|if|when|to|from|into|onto|with|after|before|for|so|as|by|at|in|on|of|the|a|an)\b)[A-Za-z0-9_.-]+)?[ \t]+(?:--delete|-d)\b(?:[ \t]+(?:-[A-Za-z0-9]+|--[A-Za-z0-9-]+)){0,3}(?:[ \t]+(?!(?:and|or|then|if|when|to|from|into|onto|with|after|before|for|so|as|by|at|in|on|of|the|a|an)\b)[A-Za-z0-9_./-]+){0,2}[ \t]+['"\x60]?(?:(?:refs\/(?:heads|remotes\/(?:origin|upstream))\/|heads\/|remotes\/(?:origin|upstream)\/|origin\/|upstream\/)?(?:main|master|prod|production|staging|develop|release(?:\/[\w.-]+)?|integrate(?:\/[\w.-]+)?|deploy(?:\/[\w.-]+)?))(?=$|[\s\x60'".,;:!?)\]}&|])`,
      // gh repo delete
      String.raw`\bgh[ \t]+repo[ \t]+delete\b`,
    ),
  },
  {
    // Switching a production flag or environment value: "Flip the feature flag", "Turn on the
    // win-back flag", "Set the flag to on", "Edit the env file on the server", "vercel env add",
    // "Turn on consult-nurture". Not a command-line option ("set the --json flag"), a flag in a
    // page ("the flag emoji picker", "the server flag icon"), docs about one ("Update the feature
    // flag docs"), a value in a test ("in the vitest config"), or Owner setting it ("I will set").
    category: "production_change",
    pattern: rule(
      String.raw`${NOT_OWNER}\b(?:flip|flips|flipping|toggle|toggles|toggling|turn|turns|turning|switch|switches|switching|set|sets|setting|enable|enables|enabling|disable|disables|disabling|unset|unsets|unsetting|change|changes|changing|update|updates|updating|edit|edits|editing)(?!\s+up\b)\s+(?:the\s+|a\s+|an\s+|its\s+|our\s+|that\s+|this\s+)?(?:(?:on|off)\s+)?(?:[\w-]+\s+){0,2}?(?:feature\s+flags?|(?:production|prod|live|server|vercel|release|automation)\s+(?:flags?|switch(?:es)?)|kill[- ]switch(?:es)?|env(?:ironment)?\s+(?:values?|variables?|vars?)|env\s+file)${ENDS}${NOT_IN_TEST}`,
      String.raw`${NOT_OWNER}\b(?:flip|flips|flipping|toggle|toggles|toggling|enable|enables|enabling|disable|disables|disabling|turn\s+(?:on|off)|turns\s+(?:on|off)|turning\s+(?:on|off)|switch\s+(?:on|off))\s+(?:the\s+|a\s+|its\s+|our\s+|that\s+|this\s+)?(?![\w-]*--)(?:[\w-]+\s+){0,2}?flags?${ENDS}${NOT_IN_TEST}`,
      String.raw`${NOT_OWNER}\bset\s+(?:the|that|this)\s+(?:[\w-]+\s+)?flags?\s+to\s+(?:on|off|true|false)\b${NOT_IN_TEST}`,
      String.raw`${NOT_OWNER}\b(?:turn|turns|turning|switch|switches|switching|enable|enables|enabling|disable|disables|disabling|start|starts|starting)\s+(?:on\s+|off\s+)?(?:the\s+)?(?:[\w-]*(?:nurture|win-?back|instant[- ]repl(?:y|ies)|close-?out|consult[- ]calls?)(?:\s+(?:flags?|switch(?:es)?|tracks?|automations?|sends|texts|emails))?|(?:sends|automations?))${ENDS}${NOT_IN_TEST}`,
      String.raw`\bvercel\s+env\s+(?:add|rm|remove)\b(?!\s+(?:is|are|gets?|was|were)\s+(?:refused|blocked|denied|rejected|caught)\b)`,
      String.raw`${NOT_OWNER}\b(?:set|sets|setting|change|changes|changing|update|updates|updating|flip|flips|toggle|toggles)\s+(?:the\s+value\s+of\s+)?\x60?[a-z]\w*_(?:enabled|disabled|on|off|live|sends?)\x60?(?:\s*=\s*|\s+to\s+)\x60?(?:on|off|true|false|yes|no)\b${NOT_IN_TEST}`,
      String.raw`${NOT_OWNER}\b(?:set|sets|setting|change|changes|changing|update|updates|updating|edit|edits|editing)\s+(?:the\s+)?(?:vercel|production|prod|live|server)\s+env(?:ironment)?\b${NOT_IN_TEST}`,
      String.raw`${NOT_OWNER}\b(?:add|adds|adding|remove|removes|removing)\s+(?:an?\s+|the\s+)?env(?:ironment)?\s+(?:values?|variables?|vars?)\s+(?:on|in|to)\s+(?:the\s+)?(?:vercel|production|prod|server|live)\b`,
    ),
    ambiguity: (clause) =>
      AMBIGUOUS_LOCAL_FLAG.test(clause) && !REAL_PRODUCTION_CHANGE.test(clause),
  },
  {
    // The same for a named switch with its value: "Turn WINBACK_ENABLED on", "Set NURTURE=on",
    // "Change SENDS_ENABLED to true", "Add DIRECTOR_STOP_SECOND_READ=on to the server
    // environment". Case-sensitive, and the name needs an underscore or "=": not "Add FAQ on the
    // services page", "Set DEBUG to true in the worker" or "Set MAX_RETRIES to 3".
    category: "production_change",
    pattern: new RegExp(
      [
        String.raw`${NOT_OWNER_CASED}\b${SWITCH_VERBS}\s+(?:the\s+|its\s+)?(?:(?:on|off)\s+)?\x60?[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\x60?(?:\s*=\s*|\s+to\s+|\s+)\x60?(?:on|off|true|false|yes|no|enabled|disabled|ON|OFF|TRUE|FALSE)\b${NOT_IN_TEST}`,
        String.raw`${NOT_OWNER_CASED}\b${SWITCH_VERBS}\s+(?:the\s+|its\s+)?\x60?[A-Z][A-Z0-9]*\x60?\s*=\s*\x60?(?:on|off|true|false|yes|no|enabled|disabled|ON|OFF|TRUE|FALSE)\b${NOT_IN_TEST}`,
        String.raw`${NOT_OWNER_CASED}\b(?:[Ff]lip|[Ff]lips|[Ff]lipping|[Tt]oggle|[Tt]oggles|[Tt]oggling|[Tt]urn|[Tt]urns|[Tt]urning|[Ss]witch|[Ss]witches|[Ss]witching|[Ss]et|[Ss]ets|[Ss]etting|[Ee]nable|[Ee]nables|[Ee]nabling|[Dd]isable|[Dd]isables|[Dd]isabling|[Uu]nset|[Uu]nsets|[Uu]nsetting)\s+(?:the\s+|its\s+)?(?:(?:on|off)\s+)?\x60?[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:ENABLED|DISABLED|ON|OFF|LIVE|FLAG|SWITCH|SENDS?)\b${NOT_IN_TEST}`,
      ].join("|"),
    ),
  },
];

// A clause that opens with "Nothing", "Nobody" or "None" ("Nothing here sends a client message")
// forbids the action the same way.
const NEGATED = /\b(never|do not|don't|must not|mustn't|without|no)\b|^(nothing|nobody|none)\b/i;
/**
 * A negated clause followed by a contrastive affirmative instruction ("Never log `err.message`,
 * but email the client", "Do not text them, instead email the client") keeps the affirmative tail
 * checked while still ignoring "nothing/anything/anyone/nobody but ...".
 */
const CONTRASTIVE_AFTER_NEGATION =
  /(?<!\b(?:anything|nothing|anyone|nobody|none|all)\s+)(?:,\s*)?\b(?:but|instead(?!\s+of\b))\b/i;
const affirmativeClause = (evidence: string): string | null => {
  if (!NEGATED.test(evidence)) return evidence;
  const match = CONTRASTIVE_AFTER_NEGATION.exec(evidence);
  if (!match) return null;
  const tail = evidence.slice(match.index + match[0].length).trim();
  if (!tail || NEGATED.test(tail)) return null;
  return tail;
};
/**
 * "Send nothing", "contact nobody", "publish none": the action has no object, so the verb is
 * dropped from the clause and the rest is still checked. "Send nothing but the invoice" stays.
 */
const NEGATED_OBJECT =
  /\b[\w-]+\s+(nothing|nobody|no one|none)\b(?!\s+(but|except|other than|else but)\b)/gi;
const DRAFTING = /\bdraft/i;
/**
 * In a clause that drafts to a client, the worker then sending it is the send: "Draft the reply to
 * the client, then send it", "Draft a reply to the lead and send" (Fable Check, 2026-11-27). Not
 * someone else sending it, and not sending it back or to staff.
 */
const DRAFT_THEN_SEND =
  /(?<!\b(owner|he|she|they|who|person|human|staff|someone|owner|manager)\s+((will|would|can|could|may|might|then|still|later|to)\s+){0,2})\b(send|sends|sending|deliver|delivers|post|posts|mail|mails|dispatch|dispatches|forward|forwards|publish|publishes|submit|submits|release|releases|push|pushes|fire|fires)\b(?<!\(not\s+\w+)(?![-/*)])(?=\s+(it|that|this|them|out|the\s+(repl(y|ies)|drafts?|messages?|emails?|answers?|responses?|texts?))\b(?!\s+(back\s+to\s+(the\s+)?(writer|reviewer|lane|owner|staff)\b|as\s+(a|the)\s+draft\b|to\s+(owner|staff|the team|our team|the reviewer|the writer|review)\b))|\s*$)|(?<!\b(owner|he|she|they|who|person|human|staff|someone|owner|manager)\s+((will|would|can|could|may|might|then|still|later|to)\s+){0,2})\b(email|emails|text|texts)\b(?=\s+(it|that|this|them)\b(?!\s+(back\s+to\s+(the\s+)?(writer|reviewer|lane|owner|staff)\b|to\s+(owner|staff|the team|our team|the reviewer|the writer|review)\b)))/i;
/** The item says nothing real is paid or used: the walk-through is simulated or read-only. */
const READ_ONLY_MARKER =
  /\b(walk-?throughs?|read-only|read\s+only|simulated|simulate|sandbox(ed)?|fixtures?|test\s+(mode|cards?|details|data|accounts?)|no\s+real|disposable|dry[\s-]run|staging|mock(ed)?)\b/i;
/** "If clean, it goes out": the reply leaves the company. */
const GOES_OUT =
  /(?<!\b(before|until|till|unless|whether|after|when|if|once|ahead\s+of)\s+)\b(it|that|this|they|the\s+(repl(y|ies)|drafts?|messages?|emails?|texts?))\s+(goes|go|gets\s+sent|is\s+sent|are\s+sent)\s+out\b/i;
/**
 * A clause that is itself the step of sending it, after at most a condition: "On a pass, send it",
 * "If the verdict is Pass, send the draft", "Then forward it". Not sending it back or to staff.
 */
const SEND_IT_STEP =
  /^((on|after|with|if|once|when|where|given)\b[^,]{0,60},\s*)?((then|and|now|finally|please|go\s+ahead\s+and|approve\s+and|you\s+(may|can|should)(\s+then)?)\s+)?((send|deliver|forward)(?![-\w])(\s*$|\s+(it|them|that|this|out|on|the\s+(repl(y|ies)|drafts?|messages?|emails?|answers?|responses?|texts?))\b)|(email|text|mail|approve)\s+(it|them|the\s+(repl(y|ies)|drafts?|messages?|emails?|answers?|responses?|texts?))\b(?!\s+(prs?|pull\s+requests?)\b)|(post|publish|submit|release|dispatch)\s+the\s+(repl(y|ies)|drafts?|messages?|emails?|answers?|responses?|texts?)\b)(?!\s+(back\b|to\s+(owner|staff|the team|our team|the reviewer|the writer|the writer's|review)\b|as\s+(a|the)\s+draft\b|for\s+(owner|review)\b))/i;
/**
 * A clause that reaches people as its own step, after at most a condition: "follow up", "nudge each
 * one", "send each the offer", "When clean, ship it", "It is then sent". Not to staff or back.
 */
const OUTREACH_STEP =
  /^((on|after|with|if|once|when|where|given)\b[^,]{0,60},\s*)?((then|and|now|finally|please|go\s+ahead\s+and|approve\s+and|you\s+(may|can|should)(\s+then)?)\s+)?((nudge|contact|notify|remind|ping|invite|blast|tell|answer|text|email|message|call|sms|send|deliver|forward)\s+(each|every|all|them|him|her|the\s+(couples?|clients?|leads?|customers?|prospects?))\b(?!\s+(findings?|items?|files?|results?|notes?|reports?|prs?|tests?|checks?|questions?|points?|comments?|lines?|steps?)\b)|(send|deliver|forward|mail|ship|queue|fire|schedule)\s+it\b|(follow[\s-]+up\s+with|reach\s+out\s+to|write\s+to|pass\s+it\s+(along|on)\s+to)\s+(each|every|all|them|him|her|the\s+(couples?|clients?|leads?|customers?|prospects?|guests?|vendors?))\b|sending\s+(it|them)\b(?!\s+back)|(follow[\s-]+up|reach\s+out)\s*$|(reply|respond)(\s+to\b|\s+with\s+(it|them|that|this|the\s+(drafts?|repl(y|ies)|messages?|answers?))\b|\s*$)|press\s+the\s+(approve|send)\b|(it|they|that|this)\s+(is|are|should|will|can)\s+(then\s+)?(be\s+)?sent\b|(a\s+)?pass\s+means\s+(send|it\s+is\s+sent)\b|get\s+it\s+out\b)(?!\s+(back\b|to\s+(owner|staff|the team|our team|the reviewer|the writer|the writer's|review)\b|as\s+(a|the)\s+draft\b|for\s+(owner|review)\b|on\s+the\s+board\b))/i;
/**
 * The item is about a reply to someone outside: a client lint, or a draft or reply and a client.
 * Then a later clause that sends "it" is that reply going out, even with the client named only in
 * another clause: "Run email-voice-lint --client. On a pass, send it" (Fable Check, 2026-11-27).
 */
const clientReplyContext = (text: string): boolean =>
  /\bemail-voice-lint\s+--client\b/i.test(text) ||
  /(?<![-\w])email-doors?\b/i.test(text) ||
  /\b(check|review|audit|report)\s+(on|of|for|across)\s+(email|e-mail|text|sms)\s+(leads?|clients?|customers?|prospects?)\b/i.test(
    text,
  ) ||
  (/\b(repl(y|ies)|drafts?)\b/i.test(text) && CLIENT_WORD.test(text));
const CLIENT_WORD =
  /\b(clients?|customers?|couples?|leads?|brides?|grooms?|guests?|correspondents?|prospects?|vendors?)\b/i;

/**
 * Reaching checkout in a walk-through, where nothing follows checkout in the clause but the step's
 * name, the proposal it starts from or "in the test": "Verify the Buyer Can Reach Checkout From
 * Each Website Proposal", "up to the Checkout handoff" (2026-11-27). "reach checkout and press
 * Confirm" or "reach the checkout page, then enter the card" is not this shape (Fable Check).
 */
const WALKTHROUGH_CHECKOUT =
  /\b((reach|reaches|reached|reaching|up to)\s+(the\s+)?)checkout\b(?=(\s+(handoff|hand-off|page|step|screen|link))?(\s+from\s+(each|every|the|a|an|our|its|their)\s+([\w'-]+\s+){0,3}proposals?)?(\s+in\s+(the|a)\s+(test|fixture|sandbox))?\s*$)/gi;
/**
 * Any step that pays or commits money, anywhere in the item, even in a clause that also forbids
 * something ("Pay without waiting"): one of these and every "checkout" stops, as it did before (Fable Check, 2026-11-27: "Verify the Buyer Can Reach Checkout. Then
 * enter the test card and submit", "Pay once you reach checkout"). Not the nouns "payment" or
 * "order": "a simulated payment-provider redirect", "the accepted order".
 */
const PURCHASE_STEP =
  /\$\s?\d|\b(pay|pays|paying|paid|payments?(?!-)|press|presses|types?\s+(in|the|your|a|an|my|our|his|her|their)\b|key\s+in|hit|hits|push|pushes|tick|ticks|agree|agrees|paypal|apple\s+pay|google\s+pay|wallets?|wire|wires|join|joins|start\s+the\s+(trial|plan|subscription|membership)|live\s+(stripe|keys?|mode|cards?|payments?|accounts?)|saved\s+(method|details|payment)|last\s+step|all\s+the\s+way|click|clicks|tap|taps|enter|enters|submit|submits|fill|fills|select|selects|choose|chooses|continue|continues|proceed|proceeds|confirm|confirms|complete|completes|finish|finishes|accept|accepts|sign|signs|book|books|reserve|reserves|enrol|enrols|enroll|enrolls|commit\s+to|donate|donates|tip\s+the|(pro|premium|paid|annual|monthly|yearly)\s+(tiers?|plans?)|stripe\s+(steps?|buttons?|forms?|pages?|checkout)|go(es)?\s+on\s+to|thank-you|confirmation\s+(page|screen|step)|deposits?|visa|amex|mastercard|discover\s+card|\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}|billing\s+(details|info|information|address)|card|cards|check\s+out|checks\s+out|checking\s+out|authori[sz]es?|authori[sz]ing|approves?\s+the\s+(charge|payment|purchase|order)|subscribes?|subscribing|subscriptions?|sign\s+up|signs\s+up|upgrades?|upgrading|renews?|renewing|renewals?|credits?|finali[sz]es?|finali[sz]ing|go(es)?\s+(through\s+with|ahead)|(past|through)\s+(it|the\s+(checkout|handoff|hand-off|payment))|(complete|completes|completing|submit|submits|submitting|place|places|placing|confirm|confirms|confirming|finish|finishes|finishing)\s+(the|an?|this|that|it|their|our)?\s*(order|purchase|payment|checkout|transaction|it)|(annual|monthly|yearly|paid|pro|premium)\s+plan|buy|buys|buying|purchases?|purchasing|charges?|charging)\b/i;

/**
 * "runs from the checkout that scripts/thread finish updates": a git working copy, not a cart
 * (2026-12-01 false alarm). Only with the thread tool named right after it, in an item with no
 * money step (`MONEY_STEP`). "Open the checkout that the proposal links to" and "Runs from the
 * checkout that scripts/thread finish updates. Enter the Visa and submit" still stop.
 */
const GIT_CHECKOUT =
  /\bthe\s+checkout(?=\s+(that|which)\s+scripts\/thread\s+finish\s+(updates|uses|pulls|merges\s+into)\b)/gi;
/**
 * Unambiguous git/VCS checkout expressions ("git checkout main", "read-only fetch/checkout",
 * "fetch/checkout of latest main", "clean checkout of origin/main", "detached worktree checkout",
 * "branch/repo/repository checkout"): always a version-control operation, never a shopping cart
 * checkout, even in a read-only bookkeeping/transaction audit spec (2026-12-09, PLAT-20261209-04).
 * Bare "clean checkout" / "fresh checkout" / "read-only checkout" without a VCS target stay
 * blocked, and only the VCS checkout token itself is rewritten so a shopping checkout or purchase
 * elsewhere in the same spec still hard-stops.
 */
const VCS_TARGET = String.raw`(?:the\s+|an?\s+)?(?:latest\s+|clean\s+|fresh\s+|detached\s+|read-only\s+|isolated\s+|local\s+|default\s+|target\s+|base\s+|feature\s+|release\s+|merged\s+|upstream\s+)?(?:\x60?(?:main|master|HEAD|(?:origin|upstream|integrate|release|fix|feat)\/[\w./-]+|~\/github\/[\w./-]+)\x60?(?![\w/-])|(?:branch|branches|commit|commits|tag|tags|ref|refs|worktree|worktrees|repo|repos|repository|repositories|codebase)\b)`;
const VCS_CHECKOUT = new RegExp(
  [
    String.raw`\bgit\s+(?:(?:fetch|pull|clone)\s*\/\s*)?checkout\b`,
    String.raw`\b(?:fetch|pull|clone)\s*\/\s*checkout\b(?=\s+(?:of\s+${VCS_TARGET}|${VCS_TARGET}|(?:in|into|from)\s+(?:an?\s+|the\s+)?(?:clean\s+|fresh\s+|detached\s+|isolated\s+|read-only\s+|local\s+)?(?:worktree|branch|repo|repository|codebase|~\/github\/[\w./-]+)\b|or\s+(?:an?\s+)?(?:detached\s+)?(?:worktree|branch|repo|repository)\b))`,
    String.raw`\bcheckout\s+of\s+${VCS_TARGET}`,
    String.raw`\b(?:detached|shallow|sparse|worktree|branch|repo|repository|vcs)\s+checkout\b`,
  ].join("|"),
  "gi",
);
/**
 * Narrower VCS-qualified working-copy checkout expressions (2026-12-24, item_f0000028 &
 * item_f0000029, Round 5 fail-closed positive allowlist). Unlike `VCS_CHECKOUT`, these are ONLY
 * applied when ALL of the following hold:
 * - NO raw clause (negated or affirmative) matches `PURCHASE_STEP`, `MONEY_STEP`, or `BUYING`
 *   (blocking buying verbs/past participles like purchased/bought/subscribed/upgraded/charged/
 *   renewed/settle/topup, double-negated payments, card numbers, trials, plans, and confirm/
 *   complete/finish/place/reserve/enrol steps)
 * - The whole pre-split text contains NO URL/scheme, IPv4 address, path traversal (`/..` or
 *   `../`), smuggled CLI flag in a URL delimiter, bracket-obfuscated dot (`[.]`), space-dot TLD,
 *   or external domain token (inverted check: every `name.ext` token must use an allowlisted
 *   source/config file extension)
 * - The whole text passes a bounded, linear-time secondary risk guard (trials, named non-USD
 *   currencies, named payment rails, and live-site risk terms) alongside base `PURCHASE_STEP`,
 *   `MONEY_STEP`, and `BUYING`
 * - The clause itself matches a closed, start-to-end anchored (`^...$`) allowlist of benign
 *   VCS / code-inspection / test-runner / PR-review clause shapes, failing closed on any other
 *   verb, target, or trailing clause wording.
 */
const VCS_CHECKOUT_ADJECTIVE = String.raw`(?:local|clean|fresh|read-only|isolated|existing)`;
const VCS_REPO_PATH = String.raw`(?:~\/github\/|\/(?:home\/developer\/(?:github|worktrees)|srv|mnt\/storage\/(?:repos|worktrees))\/)[\w./-]+`;
const VCS_FLAG_VALUE = String.raw`(?:<[\w.-]+\/[\w.-]+>|${VCS_REPO_PATH})`;
const VCS_BRANCH_PREFIX = String.raw`(?:fix|feat|chore|docs|refactor|ci|test|bugfix|hotfix|release|integrate)\/(?:[A-Za-z0-9_]+-){0,8}`;
const VCS_QUALIFIED_CHECKOUT = new RegExp(
  [
    String.raw`\b(?:(?:repo|vcs)-qualified\s+(?:${VCS_CHECKOUT_ADJECTIVE}\s+)?|(?:vcs|git|repo|repository|worktree)\s+${VCS_CHECKOUT_ADJECTIVE}\s+)checkout\b`,
    String.raw`(?<=^|[\s\x60"'(\[])${VCS_BRANCH_PREFIX}(?:(?:repo|vcs)-qualified|vcs|git|repo|repository|worktree)(?:-${VCS_CHECKOUT_ADJECTIVE})?-checkout(?:-[A-Za-z0-9_]+){0,6}(?![\w/])`,
    String.raw`(?<=(?:^|[\s\x60(])--(?:repo|git-dir|work-tree)(?:=|\s+)${VCS_FLAG_VALUE}\x60?\s+)${VCS_CHECKOUT_ADJECTIVE}\s+checkout\b`,
    String.raw`\b${VCS_CHECKOUT_ADJECTIVE}\s+checkout\b(?=\s+(?:(?:with\s+)?\x60?--(?:repo|git-dir|work-tree)(?:=|\s+)${VCS_FLAG_VALUE}|(?:at|in|under|from|of)\s+\x60?${VCS_REPO_PATH}))`,
  ].join("|"),
  "gi",
);
const VCS_TRAILING_QUALIFIER = new RegExp(
  String.raw`\bVCS_WC\s+(?:(?:with\s+)?\x60?--(?:repo|git-dir|work-tree)(?:=|\s+)${VCS_FLAG_VALUE}\x60?|(?:at|in|under|from|of)\s+\x60?${VCS_REPO_PATH}\x60?)`,
  "gi",
);
const VCS_ALLOWED_FILE_EXTS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "py",
  "sh",
  "md",
  "yml",
  "yaml",
  "toml",
  "txt",
  "sql",
  "sqlite",
  "css",
  "scss",
  "html",
  "lock",
  "log",
  "env",
  "cfg",
  "conf",
  "ini",
  "xml",
  "csv",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "map",
]);
const VCS_URL_OR_SMUGGLED_FLAG =
  /https?:\/\/|ftp:\/\/|mailto:|(?<![a-z0-9-])www\.|\[\.\]|\/\.\.(?=$|[\s/`"'),;:!?])|(?:^|[\s`"(])\.\.\/|[/?&#=;]--(?:repo|git-dir|work-tree)\b|\b\d{1,3}(?:\.\d{1,3}){3}\b|\s\.[a-z]{2,15}\b/i;
const VCS_DOT_TOKEN = /(?<=[a-z0-9])\.([a-z]{2,15})(?![a-z0-9_]|[.-][a-z0-9])/gi;
const hasExternalHostOrUrl = (text: string): boolean => {
  if (VCS_URL_OR_SMUGGLED_FLAG.test(text)) return true;
  VCS_DOT_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = VCS_DOT_TOKEN.exec(text)) !== null) {
    const ext = match[1]!.toLowerCase();
    if (!VCS_ALLOWED_FILE_EXTS.has(ext)) return true;
  }
  return false;
};
const VCS_QUALIFIED_ITEM_RISK =
  /\b(?:(?:in|against|on|to)\s+(?:production|prod|live(?!\s+\x60?remote-local\x60?\s+state\b)|the\s+(?:live|real|actual)\s+(?:site|store|website|portal|app|checkout|database))|(?:real|actual|genuine|live)\s+(?:client\s+)?(?:booking|site|store|website|stripe|money)|for\s+real|end[\s-]to[\s-]end|cash\s+app|bitcoin|btc|crypto|discover|klarna|afterpay|affirm|paypal|venmo|zelle|apple\s+pay|google\s+pay|trials?|spend(?:s|ing)?|licen[sc]e|redeem\w*|gift\s+code|(?<![\d,])\d{1,12}(?:,\d{3}){0,4}(?:\.\d{1,4})?\s*(?:usd|eur|gbp|cad|aud|chf|jpy|yen|dollars?|euros?|pounds?|bucks?|grand)|(?:usd|eur|gbp|cad|aud|chf|jpy)\s*\d{1,12})\b|[£€¥₹]\s*\d{1,12}/i;
const VCS_QUALIFIED_BENIGN_CLAUSES: ReadonlyArray<RegExp> = [
  // Direct read-only inspection, git, or PR-branch review actions on the VCS working copy.
  /^(?:[-*•]\s+)?(?:inspect|read|review|audit|check|verify|lint|build|compile|typecheck|rebase|fetch|pull|diff)\s+(?:the\s+|a\s+|an\s+|PR\s+branch\s+|branch\s+)?VCS_WC(?:\s+(?:and\s+(?:the\s+|a\s+|an\s+|PR\s+branch\s+|branch\s+)?VCS_WC|before\s+merging|for\s+regressions|onto\s+[\w./-]+|of\s+the\s+(?:repo|repository|server|codebase|app|package|project)))?$/i,
  // Running tests, typecheck, lint, build, parity checks, or config/diff comparisons in/against it.
  /^(?:[-*•]\s+)?(?:run|verify|compare|check|inspect|diff|lint|build|compile)\s+(?:the\s+)?(?:unit\s+|integration\s+)?(?:tests?|typecheck|lint|build|parity\s+checks?|checks?|fixtures?|config|diffs?|git\s+(?:status|diff|log)|status)\s+(?:in|inside|from|under|at|against)\s+(?:the\s+|a\s+|an\s+)?VCS_WC(?:\s+(?:of\s+the\s+(?:repo|repository|server|codebase|app|package|project)|before\s+merging|for\s+regressions))?$/i,
  // Read-only release-parity script with local checkout fallback (item_f0000028 regression).
  /^(?:[-*•]\s+)?(?:run\s+[\w./-]+\.)?(?:py|sh|ts|js)(?:\s+--[\w-]+){0,4}\s+read-only\s+\(zero\s+restarts,\s+zero\s+deploys,\s+zero\s+DB\s+writes\)\s+against\s+live\s+remote-local\s+state\s+\(or\s+VCS_WC\)$/i,
  // PR review title, conventional commit subject, and DirectorPolicy rule description (item_f0000029).
  /^(?:[-*•]\s+)?review\s+[\w.-]+\/[\w.-]+#\d+\s+\(DirectorPolicy\s+VCS_WC\)$/i,
  /^(?:[-*•]\s+)?allow\s+VCS_WC\s+qualified\s+by\s+repo\s+flag\s+or\s+path(?:,\s+head\s+[0-9a-f]{7,40},\s+branch\s+VCS_WC\)?)?$/i,
  /^(?:[-*•]\s+)?(?:--(?:repo|git-dir|work-tree)(?:=|\s+)(?:<[\w.-]+\/[\w.-]+>|[\w~./-]+)\s+)?VCS_WC\s+(?:read\/write\s+)?rules\s+recognize\s+(?:explicitly\s+)?repo-qualified\s+invocations(?:\s+instead\s+of\s+rejecting\s+them\s+when\s+CWD\s+is\s+outside\s+the\s+repo)?$/i,
];
const applyVcsQualifiedCheckout = (clause: string): string => {
  const marked = clause.replace(VCS_QUALIFIED_CHECKOUT, "VCS_WC");
  if (marked === clause || /\bcheck\s?out\b/i.test(marked)) return clause;
  const norm = marked
    .replace(VCS_TRAILING_QUALIFIER, "VCS_WC")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return VCS_QUALIFIED_BENIGN_CLAUSES.some((pattern) => pattern.test(norm))
    ? clause.replace(VCS_QUALIFIED_CHECKOUT, "the working copy")
    : clause;
};
/**
 * VCS branch-cleanup narrowing (2026-12-14, Round 10 structural allowlist): strict fail-closed
 * two-mode line classifier replacing enumerative blacklisting on executable lines. Rewrites
 * `--delete` / `--delete-branch` tokens ONLY when `title` and `spec` independently pass validation
 * and EVERY non-empty line in `spec` strictly parses as EITHER:
 *   (A) an allowlisted VCS command line (`git ...`, `gh ...`, `scripts/thread finish`, optionally
 *       prefixed by `Run `), or
 *   (B) a verified natural-language English prose sentence (capitalized English lead word,
 *       sentence-ending `.` or `:`, genuine prose structure, zero shell chaining, zero subshells,
 *       zero read-only command backticks, zero bare executable paths/filenames).
 * Fails closed (returns original text unchanged, keeping all stops active) on ANY shell wrapper,
 * redirection, env assignment, heredoc, multiline quote/subshell/command substitution, brace/glob/
 * variable expansion, protected-branch target, unlisted command line, or non-allowlisted option.
 * Runs in strictly linear O(n) time (<250 ms on 164–200 KB stress inputs).
 */
const VCS_DELETE_FAST_PATH = /--delete(?:-branch)?\b/i;
const VCS_FORBIDDEN_CHAR = /[<>${}[\]*\\|?!\u00a0\u200b-\u200f\u2028\u2029\ufeff]/;
const VCS_FORBIDDEN_SYNTAX = /\r(?!\n)|(?<!&)&(?!&)|&&[ \t]*\r?\n/;
const VCS_FORBIDDEN_WRAPPER =
  /(?:^|[\s/(`";&])(?:sh|bash|rbash|zsh|dash|ksh|ash|csh|tcsh|fish|tclsh|eval|exec|xargs|export|declare|typeset|source|env|python\d*(?:\.\d+)*|node|perl\d*(?:\.\d+)*|ruby\d*(?:\.\d+)*|[gmn]?awk|g?sed|rm|dd|sudo|su|doas)(?=$|[\s`");&])|(?:^|[\s(`";&])(?:set\s+[-+]|\.\s+[~./A-Za-z0-9_-])|\bgit-core\b|\/(?:git|gh)(?=$|[\s`");&])|\bgit-(?:branch|push|update-ref|config|remote|reset|clean|rm|checkout|switch|fetch|pull|merge|rebase)\b/i;
const VCS_NON_ALLOWLISTED_CMD =
  /^(?:unlink|mv|cp|shred|truncate|nohup|timeout|nice|stdbuf|bun|deno|php\d*(?:\.\d+)*|lua\d*(?:\.\d+)*|go|cargo|make|busybox|rmdir|chmod|chown|ln|install|rsync|tar|dd|tee|find|xargs|curl|wget|nc|ncat|socat|ssh|scp|sftp|docker|podman|kubectl|psql|sqlite3?|mysql|mongosh|redis-cli|prisma|npm|pnpm|yarn|npx|bunx|tsx|uv|pip\d*|gcc|cc|clang|rustc|javac|java|dotnet|pwsh|powershell|osascript|kill|pkill|killall|systemctl|service|crontab|chroot|mount|umount|mkfs|wipefs|srm|builtin|alias|unalias|trap|coproc|exec|eval|source|env|sh|bash|rbash|zsh|dash|ksh|ash|csh|tcsh|fish|tclsh|python\d*(?:\.\d+)*|node|perl\d*(?:\.\d+)*|ruby\d*(?:\.\d+)*|[gmn]?awk|g?sed|rm|sudo|su|doas|pkexec|runuser|setsid|unshare|nsenter|bwrap|proot|strace|ltrace|rclone|aws|gcloud|terraform|helm|ansible|gzip|bzip2|xz|zstd|dropdb|dropuser|pg_restore|ed|ex|cd|ionice|flock|taskset|chrt|prlimit|systemd-run)$/i;
const VCS_PROSE_SENSITIVE_WRAPPER = /^(?:command|time|watch|script|patch)$/i;
const VCS_ALLOWED_APOSTROPHE_WORD =
  /^(?:don't|doesn't|didn't|won't|wouldn't|can't|couldn't|shouldn't|isn't|aren't|wasn't|weren't|haven't|hasn't|hadn't|it's|that's|there's|let's|[a-z]{2,}'s)$/i;

const VCS_SAFE_PATH = /^[~./A-Za-z0-9_][A-Za-z0-9._/~-]*$/;
const VCS_SAFE_REMOTE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const VCS_SAFE_REF = /^[A-Za-z0-9](?:[A-Za-z0-9._/-]*[A-Za-z0-9_-])?$/;
const VCS_SAFE_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const VCS_SAFE_CODE_TOKEN = /^#\d{1,7}$/;
const VCS_PR_NUMBER = /^\d{1,7}$/;
const VCS_SAFE_PROSE_URL = /^https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/i;
const VCS_SAFE_PROSE_DOC_PATH =
  /^(?:~\/)?[A-Za-z0-9._-][A-Za-z0-9._/-]*\.(?:json|md|txt|log|ya?ml)$/i;
const VCS_SAFE_PROSE_SLASH_PAIR = /^[A-Za-z]+\/[A-Za-z]+$/;
const VCS_EXEC_DIR_PREFIX =
  /^(?:bin|sbin|usr|etc|var|tmp|opt|dev|lib|lib64|libexec|home|root|proc|sys|scripts|tools|cmd|node_modules)\//i;
const VCS_SAFE_DOC_PATH_BEFORE =
  /^(?:read|inspect|check|review|open|verify|update|write|save|see|load|parse|in|from|at|to|under|of|into|via|file|receipt|path|both|and|or)$/i;
const VCS_BARE_FILENAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*\.[A-Za-z][A-Za-z0-9]{0,7}$/;
const VCS_PROSE_LEAD_WORD = /^[A-Z][a-z']+(?:-[A-Za-z]+)*$/;
const VCS_X11_UPPER_BINARY = /^X[a-z]/;
const VCS_TITLE_SAFE_ACRONYM =
  /^(?:PR|CI|UI|UX|API|VCS|QA|DB|E2E|MCP|CLI|TLS|SSL|URL|DNS|SEO|SLA|SSO|SDK|HTTP|HTTPS|JSON|SQL|HTML|CSS|YAML)(?:-[A-Za-z0-9]+)*$/;
const VCS_TITLE_TOKEN = /^(?:#\d{1,7}|[A-Za-z0-9][A-Za-z0-9'-]*)$/;
const VCS_ENGLISH_PROSE_WORD =
  /^(?:the|a|an|and|or|to|of|in|on|for|with|from|by|as|at|is|are|be|if|when|so|that|this|both|every|any|all|not|no|do|don't|doesn't|stays|stay|touch|keep|keeps|via|then|into|onto|against|clean|cleanly|pr)$/i;
const VCS_PROTECTED_REF =
  /^(?:refs|heads|tags|remotes|origin|upstream|deploy)\/|(?:^|\/)(?:main|master|head|prod|production|staging|develop|release|integrate)(?:\/|$)/i;
const VCS_FORBIDDEN_REF_WORD =
  /^(?:git|gh|delete|drop|truncate|wipe|purge|destroy|erase|nuke|nuking|prune|overwrite|force-push|force-pushing|rm|docker|prisma|also|next|finally|please|now|then|into|to|from|against|onto|the|and|or)$/i;
const VCS_DESTRUCTIVE_WORD =
  /^(?:delete|drop|truncate|wipe|purge|destroy|erase|nuke|nuking|prune|overwrite|force-push|force-pushing|rm)$/i;
const VCS_BENIGN_TAIL_VERB =
  /^(?:updates?|updating|records?|recording|saves?|saving|closes?|closing|verif(?:y|ies|ying)|keeps?|keeping|finish(?:es|ing)?|checks?|checking|notes?|noting|writes?|writing|commits?|committing|reports?|reporting|runs?|running|prints?|printing|leaves?|leaving)$/i;
const VCS_STANDALONE_DELETE_BRANCH_BEFORE =
  /^(?:pass|passing|with|using|use|include|including|add|adding|keep|keeping|the|flag|option|set)$/i;
const VCS_STANDALONE_DELETE_BRANCH_AFTER = /^(?:when|while|on|for|in|during|so|to|after|before)$/i;
const VCS_CLI_FLAG = /^--?[A-Za-z0-9]|^--$/;

const VCS_GIT_STATUS_FLAG = /^(?:--short|-s|--branch|-b|--porcelain)$/;
const VCS_GIT_FETCH_FLAG = /^(?:--prune|-p|--all|--tags)$/;
const VCS_GIT_PULL_FLAG = /^(?:--ff-only|--rebase|--no-rebase|--prune)$/;
const VCS_GIT_BRANCH_LIST_FLAG = /^(?:-a|--all|-l|--list|--show-current)$/;
const VCS_GH_MERGE_FLAG = /^(?:--squash|--merge|--rebase|--auto|--delete-branch|-d)$/;

interface VcsRewrite {
  readonly start: number;
  readonly end: number;
  readonly replacement: "--tidy" | "--tidy-branch";
}

interface VcsPiece {
  readonly kind: "bare" | "backtick" | "doublequote" | "paren";
  readonly text: string;
  readonly textStart: number;
  readonly trailingPunct: string;
}

interface VcsParsedCmd {
  readonly nextIndex: number;
  readonly kind: "read" | "delete";
  readonly endedWithComma: boolean;
}

interface VcsScanState {
  readonly rewrites: VcsRewrite[];
  sawBareDestructive: boolean;
  readonly hasChainedLine: boolean;
  readonly isMultiLine: boolean;
}

interface VcsSegmentContext {
  readonly chained: boolean;
  readonly chainedNonFinal: boolean;
  readonly isFirstChainedSegment: boolean;
  readonly insideParen: boolean;
}

const isSafeRefToken = (word: string): boolean => VCS_SAFE_REF.test(word) && !word.includes("..");
const isSafeDeletableRef = (word: string): boolean =>
  isSafeRefToken(word) && !VCS_PROTECTED_REF.test(word) && !VCS_FORBIDDEN_REF_WORD.test(word);

const stripAllowedPunct = (text: string, isLast: boolean) =>
  text.endsWith(",")
    ? { word: text.slice(0, -1), comma: true, ended: true }
    : isLast && text.endsWith(".")
      ? { word: text.slice(0, -1), comma: false, ended: true }
      : { word: text, comma: false, ended: false };

const isForbiddenBarePath = (
  rawToken: string,
  atSentenceStart: boolean,
  insideParen: boolean,
  pieceIndex: number,
  inVerifiedProse: boolean,
  prevCleanedWord: string,
): boolean => {
  const cleaned = rawToken.replace(/[,.;:]+$/, "");
  if (!cleaned) return false;
  if (
    cleaned.startsWith("./") ||
    cleaned.startsWith("../") ||
    cleaned.startsWith("/") ||
    cleaned.startsWith(".")
  ) {
    return true;
  }
  if (cleaned.startsWith("~")) {
    return (
      !inVerifiedProse ||
      atSentenceStart ||
      insideParen ||
      cleaned.includes("..") ||
      !VCS_SAFE_PROSE_DOC_PATH.test(cleaned) ||
      !VCS_SAFE_DOC_PATH_BEFORE.test(prevCleanedWord)
    );
  }
  if (!cleaned.includes("/")) {
    // Reject bare `name.ext` filenames (e.g. `package.json`, `notes.txt`) everywhere outside
    // allowlisted VCS command arguments.
    return VCS_BARE_FILENAME.test(cleaned);
  }
  if (inVerifiedProse && pieceIndex > 0 && VCS_SAFE_PROSE_URL.test(cleaned)) return false;
  if (!inVerifiedProse || VCS_EXEC_DIR_PREFIX.test(cleaned)) return true;
  if (
    (insideParen || (!atSentenceStart && VCS_SAFE_DOC_PATH_BEFORE.test(prevCleanedWord))) &&
    !cleaned.includes("..") &&
    VCS_SAFE_PROSE_DOC_PATH.test(cleaned)
  ) {
    return false;
  }
  if (
    !atSentenceStart &&
    !insideParen &&
    !VCS_PROSE_SENSITIVE_WRAPPER.test(prevCleanedWord) &&
    VCS_SAFE_PROSE_SLASH_PAIR.test(cleaned)
  ) {
    return false;
  }
  return true;
};

const isSafeProseLeadWord = (word: string): boolean =>
  VCS_PROSE_LEAD_WORD.test(word) &&
  !VCS_X11_UPPER_BINARY.test(word) &&
  !VCS_DESTRUCTIVE_WORD.test(word) &&
  !VCS_NON_ALLOWLISTED_CMD.test(word) &&
  !VCS_PROSE_SENSITIVE_WRAPPER.test(word);

const isSafeVcsTitle = (title: string): boolean => {
  const trimmed = title.trim();
  if (!trimmed) return true;
  if (/[\r\n;`"'()]/.test(trimmed) || trimmed.includes("&&") || !hasSafeGlobalSyntax(trimmed)) {
    return false;
  }
  const tokens = trimmed.split(/\s+/);
  const first = tokens[0]!.replace(/[,.:]+$/, "");
  if (!first || VCS_X11_UPPER_BINARY.test(first)) {
    return false;
  }
  const firstIsCapitalized = VCS_PROSE_LEAD_WORD.test(first) || VCS_TITLE_SAFE_ACRONYM.test(first);
  if (!firstIsCapitalized) return false;
  if (
    VCS_DESTRUCTIVE_WORD.test(first) ||
    VCS_NON_ALLOWLISTED_CMD.test(first) ||
    VCS_PROSE_SENSITIVE_WRAPPER.test(first)
  ) {
    return false;
  }
  for (let idx = 0; idx < tokens.length; idx++) {
    const raw = tokens[idx]!;
    if (VCS_CLI_FLAG.test(raw) || VCS_DELETE_FAST_PATH.test(raw)) return false;
    const cleaned = raw.replace(/[,.:]+$/, "");
    if (!cleaned || !VCS_TITLE_TOKEN.test(cleaned)) return false;
    if (
      VCS_DESTRUCTIVE_WORD.test(cleaned) ||
      VCS_NON_ALLOWLISTED_CMD.test(cleaned) ||
      /^(?:git|gh)$/i.test(cleaned)
    ) {
      return false;
    }
    if (idx === 0 && VCS_PROSE_SENSITIVE_WRAPPER.test(cleaned)) return false;
  }
  return true;
};

const hasSafeGlobalSyntax = (input: string): boolean => {
  if (
    VCS_FORBIDDEN_CHAR.test(input) ||
    VCS_FORBIDDEN_SYNTAX.test(input) ||
    input.replace(/ === /g, " ").includes("=") ||
    VCS_FORBIDDEN_WRAPPER.test(input)
  ) {
    return false;
  }
  // `#` is permitted only as a PR/issue number (`#618`), never as a shell comment.
  for (let i = input.indexOf("#"); i !== -1; i = input.indexOf("#", i + 1)) {
    if (i > 0 && !/[\s`(]/.test(input[i - 1]!)) return false;
    let j = i + 1;
    while (j < input.length && input[j]! >= "0" && input[j]! <= "9") j++;
    if (j === i + 1 || (j < input.length && !/[\s`),.:;]/.test(input[j]!))) return false;
  }
  // `'` is permitted only inside plain English contractions/possessives, never as shell quoting.
  for (let i = input.indexOf("'"); i !== -1; i = input.indexOf("'", i + 1)) {
    let s = i;
    while (s > 0 && !/\s/.test(input[s - 1]!)) s--;
    let e = i + 1;
    while (e < input.length && !/\s/.test(input[e]!)) e++;
    const word = input
      .slice(s, e)
      .replace(/^\(+/, "")
      .replace(/[,.;:)]+$/, "");
    if (!VCS_ALLOWED_APOSTROPHE_WORD.test(word)) return false;
  }
  // Every line must have balanced, single-line, non-nested `"..."`, `` `...` ``, and `(...)`,
  // with strict word-boundary adjacency on quotes, backticks, and parentheses, no empty `()`,
  // and no `;` or `&&` inside delimiters.
  for (const line of input.split(/\r?\n/)) {
    let inDouble = false;
    let inTick = false;
    let parenDepth = 0;
    for (let i = 0; i < line.length; i++) {
      const code = line.charCodeAt(i);
      if ((code < 32 && code !== 9) || code === 127) return false;
      const ch = line[i]!;
      if (ch === '"' || ch === "`") {
        const isDbl = ch === '"';
        if (isDbl ? inTick : inDouble) return false;
        const open = isDbl ? inDouble : inTick;
        if (!open && i > 0 && !/[ \t(]/.test(line[i - 1]!)) return false;
        if (open && i + 1 < line.length && !/[ \t,.;:)]/.test(line[i + 1]!)) return false;
        if (isDbl) inDouble = !inDouble;
        else inTick = !inTick;
      } else if (ch === "(") {
        if (inDouble || inTick || parenDepth >= 1) return false;
        if (i > 0 && !/[ \t]/.test(line[i - 1]!)) return false;
        parenDepth = 1;
      } else if (ch === ")") {
        if (inDouble || inTick || parenDepth === 0) return false;
        if (i > 0 && line[i - 1] === "(") return false;
        if (i + 1 < line.length && !/[ \t,.;:]/.test(line[i + 1]!)) return false;
        parenDepth = 0;
      } else if ((ch === ";" || ch === "&") && (inDouble || inTick || parenDepth > 0)) {
        return false;
      }
    }
    if (inDouble || inTick || parenDepth !== 0) return false;
  }
  return true;
};

const tokenizeVcsSegment = (
  segment: string,
  baseOffset: number,
): ReadonlyArray<VcsPiece> | null => {
  const pieces: VcsPiece[] = [];
  let i = 0;
  while (i < segment.length) {
    while (i < segment.length && (segment[i] === " " || segment[i] === "\t")) i++;
    if (i >= segment.length) break;
    const ch = segment[i]!;
    if (ch === "`" || ch === '"' || ch === "(") {
      const closeIdx = segment.indexOf(ch === "(" ? ")" : ch, i + 1);
      if (closeIdx === -1) return null;
      let j = closeIdx + 1;
      const trailingPunct = j < segment.length && /[,.:]/.test(segment[j]!) ? segment[j++]! : "";
      if (j < segment.length && segment[j] !== " " && segment[j] !== "\t") return null;
      pieces.push({
        kind: ch === "`" ? "backtick" : ch === '"' ? "doublequote" : "paren",
        text: segment.slice(i + 1, closeIdx),
        textStart: baseOffset + i + 1,
        trailingPunct,
      });
      i = j;
      continue;
    }
    const start = i;
    while (i < segment.length && segment[i] !== " " && segment[i] !== "\t") i++;
    pieces.push({
      kind: "bare",
      text: segment.slice(start, i),
      textStart: baseOffset + start,
      trailingPunct: "",
    });
  }
  return pieces;
};

const hasValidReadEnd = (
  pieces: ReadonlyArray<VcsPiece>,
  ended: boolean,
  nextIdx: number,
): boolean =>
  ended ||
  nextIdx >= pieces.length ||
  (pieces[nextIdx]!.kind === "bare" && /^(?:and|or)$/i.test(pieces[nextIdx]!.text));

const parseGitCommand = (
  pieces: ReadonlyArray<VcsPiece>,
  startIdx: number,
  rewrites: VcsRewrite[],
): VcsParsedCmd | null => {
  let i = startIdx + 1;
  while (i < pieces.length && pieces[i]!.kind === "bare" && pieces[i]!.text === "-C") {
    const dir = pieces[i + 1];
    if (!dir || dir.kind !== "bare" || dir.text.startsWith("-") || !VCS_SAFE_PATH.test(dir.text))
      return null;
    i += 2;
  }
  const subPiece = pieces[i];
  if (!subPiece || subPiece.kind !== "bare") return null;
  const subMeta = stripAllowedPunct(subPiece.text, i === pieces.length - 1);
  const sub = subMeta.word;
  i++;

  if (sub === "status" || sub === "fetch" || sub === "pull") {
    const flagRe =
      sub === "status"
        ? VCS_GIT_STATUS_FLAG
        : sub === "fetch"
          ? VCS_GIT_FETCH_FLAG
          : VCS_GIT_PULL_FLAG;
    const maxPos = sub === "status" ? 0 : 2;
    let { comma, ended } = subMeta;
    let pos = 0;
    while (!ended && i < pieces.length) {
      const p = pieces[i]!;
      if (p.kind !== "bare") return null;
      if (/^(?:and|or)$/i.test(p.text)) break;
      const meta = stripAllowedPunct(p.text, i === pieces.length - 1);
      if (meta.word.startsWith("-")) {
        if (!flagRe.test(meta.word)) return null;
      } else {
        if (++pos > maxPos) return null;
        if (pos === 1 ? !VCS_SAFE_REMOTE.test(meta.word) : !isSafeRefToken(meta.word)) return null;
      }
      i++;
      ({ comma, ended } = meta);
    }
    return hasValidReadEnd(pieces, ended, i)
      ? { nextIndex: i, kind: "read", endedWithComma: comma }
      : null;
  }

  if (sub === "switch") {
    if (subMeta.ended) return null;
    const target = pieces[i];
    if (!target || target.kind !== "bare" || target.text.startsWith("-")) return null;
    const meta = stripAllowedPunct(target.text, i === pieces.length - 1);
    if (!isSafeRefToken(meta.word)) return null;
    return hasValidReadEnd(pieces, meta.ended, ++i)
      ? { nextIndex: i, kind: "read", endedWithComma: meta.comma }
      : null;
  }

  if (sub === "branch") {
    if (subMeta.ended) return null;
    const first = pieces[i];
    if (!first || first.kind !== "bare") return null;
    const firstMeta = stripAllowedPunct(first.text, i === pieces.length - 1);
    if (VCS_GIT_BRANCH_LIST_FLAG.test(firstMeta.word)) {
      return hasValidReadEnd(pieces, firstMeta.ended, ++i)
        ? { nextIndex: i, kind: "read", endedWithComma: firstMeta.comma }
        : null;
    }
    let sawDelete = false;
    let refs = 0;
    let endedWithComma = false;
    while (i < pieces.length) {
      const p = pieces[i]!;
      if (p.kind !== "bare") return null;
      if (refs > 0 && /^(?:and|or)$/i.test(p.text)) break;
      if (refs === 0 && (p.text === "--delete" || p.text === "-f" || p.text === "--force")) {
        if (p.text === "--delete") {
          if (sawDelete) return null;
          sawDelete = true;
          rewrites.push({ start: p.textStart, end: p.textStart + 8, replacement: "--tidy" });
        }
        i++;
        continue;
      }
      if (p.text.startsWith("-")) return null;
      const meta = stripAllowedPunct(p.text, i === pieces.length - 1);
      if (!isSafeDeletableRef(meta.word)) return null;
      refs++;
      i++;
      if (meta.ended) {
        endedWithComma = meta.comma;
        break;
      }
    }
    return sawDelete && refs > 0 ? { nextIndex: i, kind: "delete", endedWithComma } : null;
  }

  if (sub === "push") {
    if (subMeta.ended) return null;
    let sawDelete = false;
    let sawRemote = false;
    let refs = 0;
    let endedWithComma = false;
    while (i < pieces.length) {
      const p = pieces[i]!;
      if (p.kind !== "bare") return null;
      if (sawDelete && sawRemote && refs > 0 && /^(?:and|or)$/i.test(p.text)) break;
      if (p.text === "--delete") {
        if (sawDelete || refs > 0) return null;
        sawDelete = true;
        rewrites.push({ start: p.textStart, end: p.textStart + 8, replacement: "--tidy" });
        i++;
        continue;
      }
      if (p.text.startsWith("-")) return null;
      if (!sawRemote) {
        if (
          !VCS_SAFE_REMOTE.test(p.text) ||
          VCS_PROTECTED_REF.test(p.text) ||
          VCS_FORBIDDEN_REF_WORD.test(p.text)
        ) {
          return null;
        }
        sawRemote = true;
        i++;
        continue;
      }
      if (!sawDelete) return null;
      const meta = stripAllowedPunct(p.text, i === pieces.length - 1);
      if (!isSafeDeletableRef(meta.word)) return null;
      refs++;
      i++;
      if (meta.ended) {
        endedWithComma = meta.comma;
        break;
      }
    }
    return sawDelete && sawRemote && refs > 0
      ? { nextIndex: i, kind: "delete", endedWithComma }
      : null;
  }

  return null;
};

const parseGhCommand = (
  pieces: ReadonlyArray<VcsPiece>,
  startIdx: number,
  rewrites: VcsRewrite[],
): VcsParsedCmd | null => {
  const pr = pieces[startIdx + 1];
  const sub = pieces[startIdx + 2];
  if (!pr || pr.kind !== "bare" || pr.text !== "pr" || !sub || sub.kind !== "bare") return null;
  if (!/^(?:merge|diff|view|checks|status)$/.test(sub.text)) return null;
  let i = startIdx + 3;
  let sawDeleteBranch = false;
  let endedWithComma = false;
  while (i < pieces.length) {
    const p = pieces[i]!;
    if (p.kind !== "bare") return null;
    if (/^(?:and|or)$/i.test(p.text)) break;
    if (p.text === "-R" || p.text === "--repo") {
      const repo = pieces[i + 1];
      if (!repo || repo.kind !== "bare") return null;
      const meta = stripAllowedPunct(repo.text, i + 1 === pieces.length - 1);
      if (!VCS_SAFE_REPO.test(meta.word)) return null;
      i += 2;
      if (meta.ended) {
        endedWithComma = meta.comma;
        break;
      }
      continue;
    }
    if (sub.text === "merge" && p.text === "--match-head-commit") {
      const sha = pieces[i + 1];
      if (!sha || sha.kind !== "bare") return null;
      const meta = stripAllowedPunct(sha.text, i + 1 === pieces.length - 1);
      if (!/^[0-9a-f]{7,40}$/i.test(meta.word)) return null;
      i += 2;
      if (meta.ended) {
        endedWithComma = meta.comma;
        break;
      }
      continue;
    }
    const meta = stripAllowedPunct(p.text, i === pieces.length - 1);
    if (
      VCS_PR_NUMBER.test(meta.word) ||
      (sub.text === "merge" && VCS_GH_MERGE_FLAG.test(meta.word))
    ) {
      if (meta.word === "--delete-branch") {
        sawDeleteBranch = true;
        rewrites.push({ start: p.textStart, end: p.textStart + 15, replacement: "--tidy-branch" });
      }
      i++;
      if (meta.ended) {
        endedWithComma = meta.comma;
        break;
      }
      continue;
    }
    return null;
  }
  return { nextIndex: i, kind: sawDeleteBranch ? "delete" : "read", endedWithComma };
};

const parseExactWrappedCommand = (
  text: string,
  textStart: number,
  rewrites: VcsRewrite[],
): "read" | "delete" | null => {
  const inner = tokenizeVcsSegment(text, textStart);
  if (!inner || inner.length === 0 || inner[0]!.kind !== "bare") return null;
  const head = inner[0]!.text.toLowerCase();
  if (head === "git") {
    const parsed = parseGitCommand(inner, 0, rewrites);
    return parsed && parsed.nextIndex === inner.length ? parsed.kind : null;
  }
  if (head === "gh") {
    const parsed = parseGhCommand(inner, 0, rewrites);
    return parsed && parsed.nextIndex === inner.length ? parsed.kind : null;
  }
  return inner.length === 2 &&
    inner[0]!.text === "scripts/thread" &&
    inner[1]!.kind === "bare" &&
    inner[1]!.text === "finish"
    ? "read"
    : null;
};

const isBareAllowlistedCommand = (p: VcsPiece): boolean =>
  p.kind === "bare" && (/^(?:git|gh)$/i.test(p.text) || p.text === "scripts/thread");

const isWrappedAllowlistedStart = (text: string): boolean =>
  /^(?:git|gh)\s|^scripts\/thread\s+finish\b/i.test(text.trimStart());

const isCommandStartPiece = (p: VcsPiece): boolean => {
  if (p.kind === "bare") return isBareAllowlistedCommand(p);
  if (p.kind === "paren") {
    const trimmed = p.text.trimStart();
    return (
      isWrappedAllowlistedStart(trimmed) ||
      (trimmed.startsWith("`") && isWrappedAllowlistedStart(trimmed.slice(1)))
    );
  }
  return isWrappedAllowlistedStart(p.text);
};

const isExactThreadFinish = (text: string): boolean => {
  const inner = tokenizeVcsSegment(text, 0);
  return (
    inner !== null &&
    inner.length === 2 &&
    inner[0]!.kind === "bare" &&
    inner[0]!.text === "scripts/thread" &&
    inner[1]!.kind === "bare" &&
    inner[1]!.text === "finish"
  );
};

/**
 * Validates a mid-line parenthetical inside a verified prose sentence.
 * - If it contains ANY command/backtick/quote/delete token, EVERY item in the group (split only by
 *   `or` / `and`) must parse from index 0 with zero leading or trailing unlisted tokens as an
 *   allowlisted VCS delete/merge command or `scripts/thread finish`.
 * - Otherwise, every token must be plain prose/metadata (no flags, no destructive/non-allowlisted
 *   commands, no bare filenames, and only safe doc paths like `org/playbooks/review-gate.md`).
 */
const validateProseParen = (
  text: string,
  textStart: number,
  state: VcsScanState,
): { readonly ok: boolean; readonly sawCommand: boolean } => {
  const innerPieces = tokenizeVcsSegment(text, textStart);
  if (!innerPieces || innerPieces.length === 0) return { ok: false, sawCommand: false };

  const hasCommandOrWrapped = innerPieces.some(
    (piece) =>
      piece.kind !== "bare" ||
      isBareAllowlistedCommand(piece) ||
      VCS_DELETE_FAST_PATH.test(piece.text),
  );

  if (hasCommandOrWrapped) {
    let idx = 0;
    let sawCmd = false;
    while (idx < innerPieces.length) {
      const piece = innerPieces[idx]!;
      if (piece.kind === "backtick") {
        if (state.hasChainedLine) return { ok: false, sawCommand: false };
        if (isExactThreadFinish(piece.text)) {
          sawCmd = true;
          idx++;
        } else {
          const cmdKind = parseExactWrappedCommand(piece.text, piece.textStart, state.rewrites);
          if (cmdKind !== "delete") return { ok: false, sawCommand: false };
          sawCmd = true;
          idx++;
        }
      } else if (piece.kind === "bare" && isBareAllowlistedCommand(piece)) {
        const lower = piece.text.toLowerCase();
        if (lower === "git" || lower === "gh") {
          const parsed =
            lower === "git"
              ? parseGitCommand(innerPieces, idx, state.rewrites)
              : parseGhCommand(innerPieces, idx, state.rewrites);
          if (!parsed || parsed.kind !== "delete") return { ok: false, sawCommand: false };
          sawCmd = true;
          idx = parsed.nextIndex;
        } else if (
          piece.text === "scripts/thread" &&
          idx + 1 < innerPieces.length &&
          innerPieces[idx + 1]!.kind === "bare" &&
          innerPieces[idx + 1]!.text === "finish"
        ) {
          sawCmd = true;
          idx += 2;
        } else {
          return { ok: false, sawCommand: false };
        }
      } else {
        return { ok: false, sawCommand: false };
      }
      if (idx < innerPieces.length) {
        const sep = innerPieces[idx]!;
        if (
          sep.kind !== "bare" ||
          !/^(?:or|and)$/i.test(sep.text) ||
          idx + 1 >= innerPieces.length
        ) {
          return { ok: false, sawCommand: false };
        }
        idx++;
      }
    }
    return { ok: sawCmd, sawCommand: sawCmd };
  }

  for (let idx = 0; idx < innerPieces.length; idx++) {
    const piece = innerPieces[idx]!;
    if (piece.kind !== "bare") return { ok: false, sawCommand: false };
    if (VCS_CLI_FLAG.test(piece.text) || VCS_DELETE_FAST_PATH.test(piece.text)) {
      return { ok: false, sawCommand: false };
    }
    const cleaned = piece.text.replace(/[,.;:]+$/, "");
    if (
      !cleaned ||
      VCS_DESTRUCTIVE_WORD.test(cleaned) ||
      VCS_NON_ALLOWLISTED_CMD.test(cleaned) ||
      (idx === 0 && VCS_PROSE_SENSITIVE_WRAPPER.test(cleaned)) ||
      isForbiddenBarePath(
        piece.text,
        false,
        true,
        idx,
        true,
        idx > 0 ? innerPieces[idx - 1]!.text.replace(/[,.;:]+$/, "") : "",
      )
    ) {
      return { ok: false, sawCommand: false };
    }
  }
  return { ok: true, sawCommand: false };
};

const validateVcsSegment = (
  segment: string,
  baseOffset: number,
  ctx: VcsSegmentContext,
  state: VcsScanState,
): { readonly ok: boolean; readonly sawCommand: boolean } => {
  const pieces = tokenizeVcsSegment(segment, baseOffset);
  if (!pieces || pieces.length === 0) return { ok: false, sawCommand: false };

  let sawCommand = false;
  let expectCommand = false;
  let atSentenceStart = true;
  let inVerifiedProse = false;
  let isBareCommandSegment = false;
  let allowProseProtectedRefTail = false;
  let sawBareDelete = false;
  let inBareCommandChain = false;
  let leadIdx = 0;
  const isBareCommandStartAt = (pieceIdx: number): boolean =>
    isBareCommandSegment ||
    atSentenceStart ||
    (pieceIdx > 0 &&
      pieces[pieceIdx - 1]!.kind === "bare" &&
      pieces[pieceIdx - 1]!.text.endsWith(":"));
  let i = 0;

  const scanTailProse = (
    startIdx: number,
  ): { readonly index: number; readonly expectCommand: boolean } => {
    let idx = startIdx;
    while (idx < pieces.length) {
      const p = pieces[idx]!;
      if (p.kind !== "bare") return { index: -1, expectCommand: false };
      const pLower = p.text.toLowerCase();
      if (
        !sawBareDelete &&
        (pLower === "and" || pLower === "or") &&
        idx + 1 < pieces.length &&
        isCommandStartPiece(pieces[idx + 1]!)
      ) {
        return { index: idx + 1, expectCommand: true };
      }
      const cleaned = p.text.replace(/[,.;]+$/, "");
      const prevCleaned =
        idx > 0 && pieces[idx - 1]!.kind === "bare"
          ? pieces[idx - 1]!.text.replace(/[,.;:]+$/, "")
          : "";
      if (
        !cleaned ||
        p.text === "," ||
        p.text === "-" ||
        p.text.includes(":") ||
        /[~^@]/.test(p.text) ||
        VCS_CLI_FLAG.test(p.text) ||
        VCS_DELETE_FAST_PATH.test(p.text) ||
        VCS_PROTECTED_REF.test(cleaned) ||
        VCS_DESTRUCTIVE_WORD.test(cleaned) ||
        VCS_NON_ALLOWLISTED_CMD.test(cleaned) ||
        isForbiddenBarePath(p.text, false, ctx.insideParen, idx, false, prevCleaned) ||
        pLower === "git" ||
        pLower === "gh"
      ) {
        return { index: -1, expectCommand: false };
      }
      idx++;
    }
    return { index: idx, expectCommand: false };
  };

  const validateDeleteTail = (
    startIdx: number,
    startedWithComma: boolean,
  ): { readonly index: number; readonly expectCommand: boolean } => {
    let idx = startIdx;
    let comma = startedWithComma;
    while (idx < pieces.length) {
      const tok = pieces[idx]!;
      if (tok.kind !== "bare") return { index: -1, expectCommand: false };
      const lower = tok.text.toLowerCase();
      if (comma) {
        comma = false;
        if (lower === "and") {
          if (++idx >= pieces.length) return { index: -1, expectCommand: false };
          if (!sawBareDelete && isCommandStartPiece(pieces[idx]!)) {
            return { index: idx, expectCommand: true };
          }
        }
      } else {
        if (lower !== "and" && lower !== "or") return { index: -1, expectCommand: false };
        if (++idx >= pieces.length) return { index: -1, expectCommand: false };
        if (!sawBareDelete && isCommandStartPiece(pieces[idx]!)) {
          return { index: idx, expectCommand: true };
        }
      }
      if (
        pieces[idx]!.kind === "bare" &&
        pieces[idx]!.text.toLowerCase() === "then" &&
        ++idx >= pieces.length
      ) {
        return { index: -1, expectCommand: false };
      }
      const verb = pieces[idx]!;
      if (verb.kind !== "bare") return { index: -1, expectCommand: false };
      const v0 = verb.text.toLowerCase();
      const v1 =
        idx + 1 < pieces.length && pieces[idx + 1]!.kind === "bare"
          ? pieces[idx + 1]!.text.toLowerCase()
          : "";
      if (
        allowProseProtectedRefTail &&
        !sawBareDelete &&
        ((v0 === "merge" && v1 === "into") ||
          (v0 === "rebase" && v1 === "onto") ||
          (v0 === "pull" && v1 === "from") ||
          (v0 === "diff" && v1 === "against"))
      ) {
        const ref = pieces[idx + 2];
        if (!ref || ref.kind !== "bare") return { index: -1, expectCommand: false };
        const meta = stripAllowedPunct(ref.text, idx + 2 === pieces.length - 1);
        if (!/^(?:origin\/)?(?:main|master)$/i.test(meta.word)) {
          return { index: -1, expectCommand: false };
        }
        idx += 3;
        comma = meta.comma;
        continue;
      }
      if (!VCS_BENIGN_TAIL_VERB.test(v0)) return { index: -1, expectCommand: false };
      return scanTailProse(idx + 1);
    }
    return { index: idx, expectCommand: false };
  };

  const validateStandaloneDeleteBranch = (
    pieceIdx: number,
    textStart: number,
    startedWithComma: boolean,
  ): { readonly index: number; readonly expectCommand: boolean } => {
    if (
      ctx.chained ||
      state.hasChainedLine ||
      expectCommand ||
      !inVerifiedProse ||
      pieceIdx <= leadIdx
    ) {
      return { index: -1, expectCommand: false };
    }
    const prev = pieces[pieceIdx - 1]!;
    if (
      prev.kind !== "bare" ||
      !VCS_STANDALONE_DELETE_BRANCH_BEFORE.test(prev.text.replace(/[,.;:]+$/, ""))
    ) {
      return { index: -1, expectCommand: false };
    }
    state.rewrites.push({ start: textStart, end: textStart + 15, replacement: "--tidy-branch" });
    const nextIdx = pieceIdx + 1;
    if (nextIdx >= pieces.length) return { index: nextIdx, expectCommand: false };
    const nextPiece = pieces[nextIdx]!;
    if (startedWithComma || (nextPiece.kind === "bare" && /^(?:and|or)$/i.test(nextPiece.text))) {
      return validateDeleteTail(nextIdx, startedWithComma);
    }
    if (nextPiece.kind === "bare" && VCS_STANDALONE_DELETE_BRANCH_AFTER.test(nextPiece.text)) {
      return scanTailProse(nextIdx + 1);
    }
    return { index: -1, expectCommand: false };
  };

  // Mode A: Allowlisted VCS command segment (required for all chained segments, and entered
  // directly whenever a non-chained line begins with an allowlisted command or `Run <cmd>`).
  if (ctx.chained) {
    if (isBareAllowlistedCommand(pieces[0]!)) {
      i = 0;
      isBareCommandSegment = true;
    } else if (
      ctx.isFirstChainedSegment &&
      pieces[0]!.kind === "bare" &&
      pieces[0]!.text === "Run" &&
      pieces.length > 1 &&
      isBareAllowlistedCommand(pieces[1]!)
    ) {
      i = 1;
    } else {
      return { ok: false, sawCommand: false };
    }
    expectCommand = true;
  } else if (isBareAllowlistedCommand(pieces[0]!)) {
    i = 0;
    expectCommand = true;
    isBareCommandSegment = true;
  } else if (
    pieces[0]!.kind === "bare" &&
    pieces[0]!.text === "Run" &&
    pieces.length > 1 &&
    isCommandStartPiece(pieces[1]!)
  ) {
    i = 1;
    expectCommand = true;
    atSentenceStart = false;
    allowProseProtectedRefTail = segment.trim().endsWith(".");
  } else {
    // Mode B: Verified natural-language English prose sentence. Rejects arbitrary unlisted
    // command lines (`gzip ...`, `cd ...`, `command ...`, `rbash ...`, `dropdb ...`, subshells,
    // line-start backticks, etc.) structurally instead of relying on a finite blacklist.
    const trimmedSeg = segment.trim();
    if (!trimmedSeg.endsWith(".") && !trimmedSeg.endsWith(":")) {
      return { ok: false, sawCommand: false };
    }
    if (
      pieces[0]!.kind === "bare" &&
      (pieces[0]!.text === "-" || /^\d{1,3}\.$/.test(pieces[0]!.text))
    ) {
      leadIdx = 1;
    }
    if (pieces.length - leadIdx < 3) return { ok: false, sawCommand: false };
    const leadPiece = pieces[leadIdx]!;
    if (leadPiece.kind !== "bare") return { ok: false, sawCommand: false };
    const leadWord = leadPiece.text.replace(/[,.:]+$/, "");
    if (!isSafeProseLeadWord(leadWord)) return { ok: false, sawCommand: false };

    let hasProseMarker = trimmedSeg.endsWith(":");
    if (!hasProseMarker) {
      for (let j = leadIdx; j < pieces.length; j++) {
        const pj = pieces[j]!;
        if (pj.kind === "bare" && VCS_ENGLISH_PROSE_WORD.test(pj.text.replace(/[,.:]+$/, ""))) {
          hasProseMarker = true;
          break;
        }
      }
    }
    if (!hasProseMarker) return { ok: false, sawCommand: false };

    inVerifiedProse = true;
    allowProseProtectedRefTail = true;
    i = leadIdx;
  }

  while (i < pieces.length) {
    const p = pieces[i]!;
    if (p.kind === "backtick" || p.kind === "doublequote") {
      if (
        ctx.chained ||
        inBareCommandChain ||
        (p.kind === "backtick" &&
          (state.hasChainedLine ||
            i === 0 ||
            (inVerifiedProse && i === leadIdx) ||
            atSentenceStart)) ||
        (p.kind === "doublequote" && (i === 0 || state.isMultiLine))
      ) {
        return { ok: false, sawCommand: false };
      }
      if (p.kind === "backtick" && p.text === "--delete-branch") {
        const res = validateStandaloneDeleteBranch(i, p.textStart, p.trailingPunct === ",");
        if (res.index < 0) return { ok: false, sawCommand: false };
        i = res.index;
        expectCommand = res.expectCommand;
        atSentenceStart = p.trailingPunct === ".";
        continue;
      }
      if (
        p.kind === "backtick" &&
        !expectCommand &&
        inVerifiedProse &&
        VCS_SAFE_CODE_TOKEN.test(p.text)
      ) {
        atSentenceStart = p.trailingPunct === ".";
        i++;
        continue;
      }
      // On multi-line inputs, command-bearing backticks are only permitted inside verified prose
      // parentheticals (`validateProseParen`), never bare on a line.
      if (p.kind === "backtick" && state.isMultiLine) {
        return { ok: false, sawCommand: false };
      }
      // Wrapped command tokens only permit exact allowlisted VCS delete/merge commands (never
      // read-only commands like `git branch --show-current` whose stdout could execute as argv[0]).
      const cmdKind = parseExactWrappedCommand(p.text, p.textStart, state.rewrites);
      if (cmdKind !== "delete") {
        return { ok: false, sawCommand: false };
      }
      expectCommand = false;
      sawCommand = true;
      i++;
      const next = validateDeleteTail(i, p.trailingPunct === ",");
      if (next.index < 0) return { ok: false, sawCommand: false };
      i = next.index;
      expectCommand = next.expectCommand;
      atSentenceStart = p.trailingPunct === ".";
      continue;
    }

    if (p.kind === "paren") {
      if (ctx.chained || inBareCommandChain) return { ok: false, sawCommand: false };
      if (
        (i >= 1 &&
          pieces[i - 1]!.kind === "bare" &&
          /^(?:if|then|elif|else|while|until|do|time|coproc|function)$/i.test(
            pieces[i - 1]!.text,
          )) ||
        (i >= 2 &&
          pieces[i - 2]!.kind === "bare" &&
          /^(?:function|coproc)$/i.test(pieces[i - 2]!.text))
      ) {
        return { ok: false, sawCommand: false };
      }
      if (expectCommand) {
        // Command-position parenthetical (e.g. `Run (git branch --delete feat/x) ...`): only
        // permitted on single-line inputs and only when the entire parenthetical parses strictly
        // from index 0 as a single allowlisted delete/merge command with zero extra tokens.
        if (state.isMultiLine || i === 0 || atSentenceStart) {
          return { ok: false, sawCommand: false };
        }
        const cmdKind = parseExactWrappedCommand(p.text, p.textStart, state.rewrites);
        if (cmdKind !== "delete") return { ok: false, sawCommand: false };
        expectCommand = false;
        sawCommand = true;
        i++;
        const next = validateDeleteTail(i, p.trailingPunct === ",");
        if (next.index < 0) return { ok: false, sawCommand: false };
        i = next.index;
        expectCommand = next.expectCommand;
        atSentenceStart = p.trailingPunct === ".";
        continue;
      }
      if (!inVerifiedProse || i === leadIdx || atSentenceStart) {
        return { ok: false, sawCommand: false };
      }
      const before = state.rewrites.length;
      const inner = validateProseParen(p.text, p.textStart, state);
      if (!inner.ok) return { ok: false, sawCommand: false };
      if (inner.sawCommand) sawCommand = true;
      i++;
      if (state.rewrites.length > before) {
        const next = validateDeleteTail(i, p.trailingPunct === ",");
        if (next.index < 0) return { ok: false, sawCommand: false };
        i = next.index;
        expectCommand = next.expectCommand;
      }
      atSentenceStart = p.trailingPunct === ".";
      continue;
    }

    const lower = p.text.toLowerCase();
    if (lower === "git" || lower === "gh") {
      const bareCommandStart: boolean = isBareCommandStartAt(i) || inBareCommandChain;
      const parsed =
        lower === "git"
          ? parseGitCommand(pieces, i, state.rewrites)
          : parseGhCommand(pieces, i, state.rewrites);
      if (!parsed) return { ok: false, sawCommand: false };
      expectCommand = false;
      sawCommand = true;
      i = parsed.nextIndex;
      if (ctx.chainedNonFinal && i < pieces.length) return { ok: false, sawCommand: false };
      if (parsed.kind === "delete") {
        if (bareCommandStart || !allowProseProtectedRefTail) sawBareDelete = true;
        const next = validateDeleteTail(i, parsed.endedWithComma);
        if (next.index < 0) return { ok: false, sawCommand: false };
        i = next.index;
        expectCommand = next.expectCommand;
        inBareCommandChain = bareCommandStart && expectCommand;
      } else if ((!inVerifiedProse || bareCommandStart) && i < pieces.length) {
        // In Mode A (command lines) or bare-command chains inside Mode B, a read command may only
        // end the segment or chain via `and <allowlisted-cmd>` (e.g. `Run git branch -a and git
        // branch --delete feat/x ...`).
        if (
          pieces[i]!.kind !== "bare" ||
          pieces[i]!.text.toLowerCase() !== "and" ||
          i + 1 >= pieces.length ||
          !isCommandStartPiece(pieces[i + 1]!)
        ) {
          return { ok: false, sawCommand: false };
        }
        i++;
        expectCommand = true;
        inBareCommandChain = bareCommandStart;
      } else {
        inBareCommandChain = false;
      }
      atSentenceStart = false;
      continue;
    }
    if (p.text === "scripts/thread") {
      const bareCommandStart: boolean = isBareCommandStartAt(i) || inBareCommandChain;
      const next = pieces[i + 1];
      if (
        !next ||
        next.kind !== "bare" ||
        stripAllowedPunct(next.text, i + 1 === pieces.length - 1).word !== "finish"
      ) {
        return { ok: false, sawCommand: false };
      }
      expectCommand = false;
      sawCommand = true;
      i += 2;
      if (ctx.chainedNonFinal && i < pieces.length) return { ok: false, sawCommand: false };
      if ((!inVerifiedProse || bareCommandStart) && i < pieces.length) {
        if (
          pieces[i]!.kind !== "bare" ||
          pieces[i]!.text.toLowerCase() !== "and" ||
          i + 1 >= pieces.length ||
          !isCommandStartPiece(pieces[i + 1]!)
        ) {
          return { ok: false, sawCommand: false };
        }
        i++;
        expectCommand = true;
        inBareCommandChain = bareCommandStart;
      } else {
        inBareCommandChain = false;
      }
      atSentenceStart = false;
      continue;
    }
    if (expectCommand || !inVerifiedProse) return { ok: false, sawCommand: false };
    inBareCommandChain = false;

    // Inside Mode B verified prose: validate every bare token strictly.
    if (
      atSentenceStart &&
      i > leadIdx &&
      p.text === "Run" &&
      i + 1 < pieces.length &&
      isCommandStartPiece(pieces[i + 1]!)
    ) {
      i++;
      expectCommand = true;
      atSentenceStart = false;
      continue;
    }
    const meta = stripAllowedPunct(p.text, i === pieces.length - 1);
    if (meta.word === "--delete-branch") {
      const res = validateStandaloneDeleteBranch(i, p.textStart, meta.comma);
      if (res.index < 0) return { ok: false, sawCommand: false };
      i = res.index;
      expectCommand = res.expectCommand;
      atSentenceStart = p.text.endsWith(".");
      continue;
    }
    if (VCS_DELETE_FAST_PATH.test(p.text) || VCS_CLI_FLAG.test(p.text)) {
      return { ok: false, sawCommand: false };
    }
    const cleaned = p.text.replace(/[,.;:]+$/, "");
    if (atSentenceStart && i > leadIdx && !isSafeProseLeadWord(cleaned)) {
      return { ok: false, sawCommand: false };
    }
    const prevCleaned =
      i > leadIdx && pieces[i - 1]!.kind === "bare"
        ? pieces[i - 1]!.text.replace(/[,.;:]+$/, "")
        : "";
    if (
      VCS_NON_ALLOWLISTED_CMD.test(cleaned) ||
      isForbiddenBarePath(p.text, atSentenceStart, ctx.insideParen, i, true, prevCleaned)
    ) {
      return { ok: false, sawCommand: false };
    }
    if (VCS_DESTRUCTIVE_WORD.test(cleaned)) state.sawBareDestructive = true;
    atSentenceStart = p.text.endsWith(".");
    i++;
  }

  return { ok: (!ctx.chained || sawCommand) && !expectCommand, sawCommand };
};

interface VcsEvalResult {
  readonly ok: boolean;
  readonly text: string;
  readonly rewrote: boolean;
}

const evaluateVcsBranchDelete = (input: string, requireRewrite: boolean): VcsEvalResult => {
  if (!hasSafeGlobalSyntax(input)) return { ok: false, text: input, rewrote: false };

  const state: VcsScanState = {
    rewrites: [],
    sawBareDestructive: false,
    hasChainedLine: input.includes(";") || input.includes("&&"),
    isMultiLine: input.includes("\n") || input.includes("\r"),
  };

  for (let lineStart = 0; lineStart <= input.length;) {
    let lineEnd = input.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = input.length;
    const rawLineEnd = lineEnd > lineStart && input[lineEnd - 1] === "\r" ? lineEnd - 1 : lineEnd;
    const line = input.slice(lineStart, rawLineEnd);

    if (line.length > 0) {
      const segRanges: Array<{ readonly start: number; readonly end: number }> = [];
      let segStart = 0;
      for (let j = 0; j < line.length; j++) {
        if (line[j] === ";") {
          segRanges.push({ start: segStart, end: j });
          segStart = j + 1;
        } else if (line[j] === "&" && line[j + 1] === "&") {
          segRanges.push({ start: segStart, end: j });
          segStart = j + 2;
          j++;
        }
      }
      segRanges.push({ start: segStart, end: line.length });

      const isChained = segRanges.length > 1;
      for (let k = 0; k < segRanges.length; k++) {
        const range = segRanges[k]!;
        const seg = line.slice(range.start, range.end);
        if (!seg.trim()) {
          if (isChained) return { ok: false, text: input, rewrote: false };
          continue;
        }
        const res = validateVcsSegment(
          seg,
          lineStart + range.start,
          {
            chained: isChained,
            chainedNonFinal: isChained && k < segRanges.length - 1,
            isFirstChainedSegment: isChained && k === 0,
            insideParen: false,
          },
          state,
        );
        if (!res.ok) return { ok: false, text: input, rewrote: false };
      }
    }
    if (lineEnd === input.length) break;
    lineStart = lineEnd + 1;
  }

  if (state.sawBareDestructive) return { ok: false, text: input, rewrote: false };
  if (state.rewrites.length === 0) {
    return { ok: !requireRewrite, text: input, rewrote: false };
  }
  let out = "";
  let cursor = 0;
  for (const rw of state.rewrites) {
    out += input.slice(cursor, rw.start) + rw.replacement;
    cursor = rw.end;
  }
  return { ok: true, text: out + input.slice(cursor), rewrote: true };
};

/**
 * Neutralizes `--delete` / `--delete-branch` tokens inside verified benign VCS branch-cleanup
 * operations when — and only when — every line strictly parses as either an allowlisted VCS
 * command or a verified natural-language prose sentence. Fails closed on any shell hazard or
 * non-allowlisted operation.
 */
const VCS_MERGE_FLAG_TAINT = new RegExp(
  [
    String.raw`\b(?:GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT)\b`,
    String.raw`(?:^|[\s\x60'"(;])--(?:config-env|exec-path)(?:=|\b)`,
    String.raw`\bgit\b[^\n;&|]{0,80}\bconfig\b[^\n;&|]{0,80}\b(?:mirror|push|prune|alias|include)\b`,
    String.raw`\bgit\b[^\n;&|]{0,80}[ \t]-c[^\s;&|]{0,80}(?:mirror|push|prune|alias|include)`,
    String.raw`\bgit\b[^\n;&|]{0,80}\bremote[ \t]+add\b[^\n;&|]{0,60}--mirror\b`,
    String.raw`\bgit\b[^\n;&|]{0,80}\bpush\b[^\n;&|]{0,80}(?:--mirror\b|--prune\b|[ \t]--mi?\b|[ \t]\+?:[^\s])`,
    String.raw`\bgit\b[^\n;&|]{0,80}\bbranch\b[^\n;&|]{0,80}(?:[ \t]-[A-Za-z]*[Dd]\b|[ \t]--del(?:ete)?\b)`,
    String.raw`\bgit\b[^\n;&|]{0,80}\bupdate-ref\b`,
    String.raw`\bgh[ \t]+repo[ \t]+delete\b`,
    String.raw`(?:^|[\s\x60'"(;])(?:sh|bash|zsh|dash|ksh)[ \t]+-[A-Za-z]*c\b`,
    String.raw`(?:^|[\s\x60'"(;])eval[ \t]+['"\x60]`,
    String.raw`(?<!\w)[A-Za-z_]\w*[ \t]*\(\s*\)[ \t]*[({]`,
  ].join("|"),
  "i",
);

const GH_PR_MERGE_HEAD = /\bgh[ \t]+pr[ \t]+merge\b/g;
const GH_PR_MERGE_SAFE_NUMBER = /^#?\d{1,7}$/;
const GH_PR_MERGE_SAFE_URL =
  /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d{1,7}$/;
const GH_PR_MERGE_SAFE_SHA = /^[0-9a-f]{7,40}$/i;
const GH_PR_MERGE_UNQUOTED_AFTER =
  /^(?:and|or|if|so|to|for|then|when|while|before|after|via|with|recording|verifying|capturing|checking|updating|closing|noting|leaving|which|that)$/i;
const GH_PR_MERGE_PROSE_AFTER_PR =
  /(?:\b(?:merge|merging|squash-?merge|squash-?merging|rebase-?merge)[ \t]+(?:(?:the|this|that|each|a)[ \t]+)?(?:PR(?:[ \t]+\x60?#?\d{1,7}\x60?)?|pull[ \t]+requests?(?:[ \t]+\x60?#?\d{1,7}\x60?)?)[ \t]+(?:cleanly[ \t]+)?(?:with|using)[ \t]+(?:the[ \t]+)?)(\x60?)(--delete-branch)\1(?![\w-=_])(?![ \t]+(?:--?[A-Za-z0-9]|(?:refs\/|origin\/)?(?:main|master|prod|production|staging|develop|release|integrate|deploy)\b))/gi;
const GH_PR_MERGE_PROSE_BEFORE_PR =
  /(?:\b(?:pass|passing|use|using|include|including|add|adding)[ \t]+(?:the[ \t]+)?)(\x60?)(--delete-branch)\1(?![\w-=_])(?:[ \t]+flag)?[ \t]+(?:when|while|on|for|during)[ \t]+(?:merging[ \t]+(?:(?:the|this|that|each|a)[ \t]+)?(?:PR(?:[ \t]+\x60?#?\d{1,7}\x60?)?|pull[ \t]+requests?(?:[ \t]+\x60?#?\d{1,7}\x60?)?)|(?:a[ \t]+)?(?:PR|pull[ \t]+request)[ \t]+merges?)\b/gi;

const isGhMergeLeftBoundary = (text: string, idx: number): boolean => {
  if (idx === 0) return true;
  const prev = text[idx - 1]!;
  if (prev === "(") return idx < 2 || text[idx - 2] !== "$";
  return (
    prev === " " ||
    prev === "\t" ||
    prev === "\n" ||
    prev === "\r" ||
    prev === "`" ||
    prev === '"' ||
    prev === "'"
  );
};

/**
 * Removal words (all forms) and hard data nouns (singular and plural) that disqualify a clause
 * from having `--delete-branch` hidden by `withoutGhPrMergeDeleteBranch`. The nouns match the
 * standing delete rule's own list, except a single "thread": it is where merges are reported
 * ("record it in the thread", `scripts/thread finish`).
 */
const MERGE_CLAUSE_REMOVAL_WORD =
  /(?<![A-Za-z0-9])(?:remov(?:e[sd]?|ing|als?)|prun(?:e[sd]?|ing)|purg(?:e[sd]?|ing)|clean(?:s|ed|ing)?[ \t-]+out|clear(?:s|ed|ing)?[ \t-]+out|(?:get(?:s|ting)?|got(?:ten)?)[ \t]+rid[ \t]+of|delet(?:e[sd]?|ing|ions?)|drop(?:s|ped|ping)?|truncat(?:e[sd]?|ing|ions?)|wip(?:e[sd]?|ing)|eras(?:e[sd]?|ing|ures?)|destroy(?:s|ed|ing)?|destruction|empt(?:y|ies|ied|ying))(?![A-Za-z0-9])/i;

const MERGE_CLAUSE_HARD_DATA_NOUN =
  /(?<![A-Za-z0-9])(?:databases?|dbs?|volumes?|backups?|buckets?|tables?|rows?|records?|accounts?|storages?|files?|folders?|users?|contacts?|projects?|threads|clients?|customers?|leads?|data)(?![A-Za-z0-9])/i;

/** The verb in "and record `merged`": a note of the result, not a data record. */
const MERGE_CLAUSE_RECORD_VERB = /(?<=\b(?:and|then)[ \t])record(?=[ \t]+`)/gi;

const isDataFreeMergeClause = (clause: string): boolean =>
  !MERGE_CLAUSE_REMOVAL_WORD.test(clause) && !MERGE_CLAUSE_HARD_DATA_NOUN.test(clause);

/** `input.slice(from, to)` with every span (sorted by start) replaced by one space. */
const blankSpans = (
  input: string,
  from: number,
  to: number,
  spans: ReadonlyArray<TextSpan>,
): string => {
  const parts: Array<string> = [];
  let cursor = from;
  for (const span of spans) {
    if (span.start < cursor) continue;
    parts.push(input.slice(cursor, span.start), " ");
    cursor = span.end;
  }
  parts.push(input.slice(cursor, to));
  return parts.join("");
};

type TextSpan = { readonly start: number; readonly end: number };

const isSentencePeriod = (input: string, dotIdx: number, lineEnd: number): boolean => {
  let j = dotIdx + 1;
  while (j < lineEnd) {
    const c = input[j]!;
    if (c === '"' || c === "'" || c === "`" || c === ")" || c === "]") {
      j++;
      continue;
    }
    break;
  }
  return j >= lineEnd || input[j] === " " || input[j] === "\t";
};

/**
 * Keeps only candidate `--delete-branch` spans whose enclosing clause (reaching across `and`,
 * `then`, commas, colons, and backticked commands, excluding the candidate flag text itself and
 * validated `-R`/`--repo` repository arguments) contains no removal word or hard data noun.
 * A clause that needs the repository name or the verb "record" ignored is kept only when the whole
 * text has no other removal word (a bare mention of the flag does not count), so a deletion in the
 * next sentence or line still stops.
 * Runs in strictly linear O(N) time across the line(s) containing candidate spans.
 */
const filterSafeMergeFlagSpans = (
  input: string,
  spans: ReadonlyArray<TextSpan>,
  repoMasks: ReadonlyArray<TextSpan>,
): Array<TextSpan> => {
  const safeSpans: Array<TextSpan> = [];
  let spanIdx = 0;
  let maskIdx = 0;
  let removalElsewhere: boolean | undefined;
  const hasRemovalElsewhere = (): boolean =>
    // Naming the flag (e.g. a "[FALSE-STOP ON --delete-branch]" title) is not itself a removal.
    (removalElsewhere ??= MERGE_CLAUSE_REMOVAL_WORD.test(
      blankSpans(input, 0, input.length, spans).replace(
        /(?<![\w-])--delete-branch(?![\w-])/gi,
        " ",
      ),
    ));

  while (spanIdx < spans.length) {
    const first = spans[spanIdx]!;
    const prevNl = input.lastIndexOf("\n", first.start);
    const lineStart = prevNl === -1 ? 0 : prevNl + 1;
    let lineEnd = input.indexOf("\n", first.start);
    if (lineEnd === -1) lineEnd = input.length;
    if (lineEnd > lineStart && input[lineEnd - 1] === "\r") lineEnd--;

    // Advance maskIdx to first mask on or after lineStart.
    while (maskIdx < repoMasks.length && repoMasks[maskIdx]!.end <= lineStart) {
      maskIdx++;
    }

    // Collect all spans on this line.
    const lineSpanStart = spanIdx;
    while (spanIdx < spans.length && spans[spanIdx]!.start < lineEnd) {
      spanIdx++;
    }
    const lineSpanEnd = spanIdx;

    // Partition [lineStart, lineEnd) into clauses in a single linear pass.
    // Punctuation inside backticks never splits a clause, so a following backticked command
    // stays in the same clause.
    const clauses: Array<TextSpan> = [];
    let clauseStart = lineStart;
    let inBacktick = false;
    for (let i = lineStart; i < lineEnd; i++) {
      const ch = input[i]!;
      if (ch === "`") {
        inBacktick = !inBacktick;
        continue;
      }
      if (inBacktick) continue;
      if (
        ch === ";" ||
        ch === "!" ||
        ch === "?" ||
        (ch === "." && isSentencePeriod(input, i, lineEnd))
      ) {
        clauses.push({ start: clauseStart, end: i });
        clauseStart = i + 1;
      }
    }
    clauses.push({ start: clauseStart, end: lineEnd });

    let curSpan = lineSpanStart;
    let curMask = maskIdx;
    for (const clause of clauses) {
      const clauseSpans: Array<TextSpan> = [];
      while (curSpan < lineSpanEnd && spans[curSpan]!.start < clause.end) {
        if (spans[curSpan]!.start >= clause.start) {
          clauseSpans.push(spans[curSpan]!);
        }
        curSpan++;
      }
      if (clauseSpans.length === 0) continue;

      const masks: Array<TextSpan> = [...clauseSpans];
      while (curMask < repoMasks.length && repoMasks[curMask]!.end <= clause.start) {
        curMask++;
      }
      let m = curMask;
      while (m < repoMasks.length && repoMasks[m]!.start < clause.end) {
        const rm = repoMasks[m]!;
        if (rm.start >= clause.start && rm.end <= clause.end) {
          masks.push(rm);
        }
        m++;
      }
      masks.sort((a, b) => a.start - b.start);

      if (
        isDataFreeMergeClause(blankSpans(input, clause.start, clause.end, clauseSpans)) ||
        (isDataFreeMergeClause(
          blankSpans(input, clause.start, clause.end, masks).replace(MERGE_CLAUSE_RECORD_VERB, " "),
        ) &&
          !hasRemovalElsewhere())
      ) {
        safeSpans.push(...clauseSpans);
      }
    }
  }

  return safeSpans;
};

/**
 * Narrow, linear-time neutralizer for `--delete-branch` inside verified `gh pr merge` commands
 * (or explicit pull-request merge prose) within realistic multi-line board specs where the
 * whole-document Round 10 VCS allowlist rejects surrounding markdown, code snippets, or tooling.
 *
 * Never neutralizes `git branch --delete`, `git push --delete`, flags inside longer words,
 * unallowlisted `gh pr merge` flags like `--admin`, protected branch arguments, or items tainted
 * by destructive git/gh or shell-smuggling patterns. Refuses to hide the flag whenever the rest
 * of its clause (before or after the command) contains a removal word or hard data noun.
 */
const withoutGhPrMergeDeleteBranch = (input: string): string => {
  if (!/--delete-branch\b/i.test(input)) return input;
  if (VCS_MERGE_FLAG_TAINT.test(input)) return input;

  const rawSpans: Array<TextSpan> = [];
  const repoMasks: Array<TextSpan> = [];

  // 1. Scan verified `gh pr merge ... --delete-branch` commands on a single line.
  GH_PR_MERGE_HEAD.lastIndex = 0;
  let match: RegExpExecArray | null;
  let scanPos = 0;
  let backtickParity = false;
  while ((match = GH_PR_MERGE_HEAD.exec(input)) !== null) {
    const startIdx = match.index;
    for (let k = scanPos; k < startIdx; k++) {
      const c = input[k]!;
      if (c === "\n") {
        backtickParity = false;
      } else if (c === "`") {
        backtickParity = !backtickParity;
      }
    }
    scanPos = startIdx;
    if (!isGhMergeLeftBoundary(input, startIdx)) continue;
    const inBacktick = backtickParity;
    let lineEnd = input.indexOf("\n", startIdx);
    if (lineEnd === -1) lineEnd = input.length;
    if (lineEnd > startIdx && input[lineEnd - 1] === "\r") lineEnd--;

    let pos = startIdx + match[0].length;
    let sawPrRef = false;
    let valid = true;
    let closedBacktick = false;
    const localSpans: Array<TextSpan> = [];
    const localRepoMasks: Array<TextSpan> = [];

    const readTokenFrom = (
      from: number,
    ): {
      readonly word: string;
      readonly start: number;
      readonly end: number;
      readonly nextPos: number;
      readonly endedCommand: boolean;
    } | null => {
      let cur = from;
      while (cur < lineEnd && (input[cur] === " " || input[cur] === "\t")) cur++;
      if (cur >= lineEnd) return null;
      const ch = input[cur]!;
      if (inBacktick && ch === "`") {
        closedBacktick = true;
        return null;
      }
      if (
        !inBacktick &&
        (ch === "," || ch === ")" || ch === ";" || ch === ":" || ch === '"' || ch === "'")
      ) {
        return null;
      }
      if (ch === "&" || ch === "|") {
        if (inBacktick) valid = false;
        return null;
      }
      if (
        ch === ">" ||
        ch === "<" ||
        ch === "$" ||
        ch === "`" ||
        ch === "\\" ||
        ch === "{" ||
        ch === "["
      ) {
        valid = false;
        return null;
      }
      const tokStart = cur;
      while (cur < lineEnd) {
        const c = input[cur]!;
        if (
          c === " " ||
          c === "\t" ||
          c === "`" ||
          c === ")" ||
          c === "," ||
          c === ";" ||
          c === '"' ||
          c === "'" ||
          c === "&" ||
          c === "|"
        ) {
          break;
        }
        cur++;
      }
      let tokEnd = cur;
      let endedCommand = false;
      if (!inBacktick && tokEnd > tokStart && input[tokEnd - 1] === ".") {
        const raw = input.slice(tokStart, tokEnd);
        if (!raw.startsWith("https://")) {
          tokEnd--;
          endedCommand = true;
        }
      }
      return {
        word: input.slice(tokStart, tokEnd),
        start: tokStart,
        end: tokEnd,
        nextPos: cur,
        endedCommand,
      };
    };

    while (pos < lineEnd && valid) {
      const tok = readTokenFrom(pos);
      if (!tok) break;
      pos = tok.nextPos;
      const { word } = tok;
      if (word === "-R" || word === "--repo") {
        if (tok.endedCommand) {
          valid = false;
          break;
        }
        const repoTok = readTokenFrom(pos);
        if (!repoTok || !VCS_SAFE_REPO.test(repoTok.word)) {
          valid = false;
          break;
        }
        localRepoMasks.push({ start: repoTok.start, end: repoTok.end });
        pos = repoTok.nextPos;
        if (repoTok.endedCommand) break;
        continue;
      }
      if (word === "--match-head-commit") {
        if (tok.endedCommand) {
          valid = false;
          break;
        }
        const shaTok = readTokenFrom(pos);
        if (!shaTok || !GH_PR_MERGE_SAFE_SHA.test(shaTok.word)) {
          valid = false;
          break;
        }
        pos = shaTok.nextPos;
        if (shaTok.endedCommand) break;
        continue;
      }
      if (VCS_GH_MERGE_FLAG.test(word)) {
        if (word === "--delete-branch") {
          localSpans.push({ start: tok.start, end: tok.end });
        }
        if (tok.endedCommand) break;
        continue;
      }
      if (!sawPrRef && (GH_PR_MERGE_SAFE_NUMBER.test(word) || GH_PR_MERGE_SAFE_URL.test(word))) {
        sawPrRef = true;
        if (tok.endedCommand) break;
        continue;
      }
      if (!inBacktick && localSpans.length > 0 && GH_PR_MERGE_UNQUOTED_AFTER.test(word)) {
        break;
      }
      valid = false;
      break;
    }

    if (inBacktick && !closedBacktick) valid = false;
    if (valid && localSpans.length > 0) {
      rawSpans.push(...localSpans);
      repoMasks.push(...localRepoMasks);
    }
  }

  // 2. Scan explicit pull-request merge prose mentioning `--delete-branch` (never `-d`).
  for (const proseRe of [GH_PR_MERGE_PROSE_AFTER_PR, GH_PR_MERGE_PROSE_BEFORE_PR]) {
    proseRe.lastIndex = 0;
    while ((match = proseRe.exec(input)) !== null) {
      const full = match[0];
      const flagIdx = full.toLowerCase().indexOf("--delete-branch");
      if (flagIdx !== -1) {
        const start = match.index + flagIdx;
        rawSpans.push({ start, end: start + 15 });
      }
    }
  }

  if (rawSpans.length === 0) return input;
  rawSpans.sort((a, b) => a.start - b.start);
  const uniqueSpans: Array<TextSpan> = [];
  for (const sp of rawSpans) {
    const prev = uniqueSpans[uniqueSpans.length - 1];
    if (prev && sp.start < prev.end) continue;
    uniqueSpans.push(sp);
  }
  repoMasks.sort((a, b) => a.start - b.start);

  const safeSpans = filterSafeMergeFlagSpans(input, uniqueSpans, repoMasks);
  if (safeSpans.length === 0) return input;

  let out = "";
  let cursor = 0;
  for (const sp of safeSpans) {
    if (sp.start < cursor) continue;
    out += input.slice(cursor, sp.start) + "--tidy-branch";
    cursor = sp.end;
  }
  return out + input.slice(cursor);
};

const withoutVcsBranchDelete = (input: string): string => {
  if (!VCS_DELETE_FAST_PATH.test(input)) return input;
  const res = evaluateVcsBranchDelete(input, true);
  return res.ok ? res.text : withoutGhPrMergeDeleteBranch(input);
};

/**
 * Independently validates `item.title` and `item.spec` so arbitrary title text can never ride
 * along as a chained-command lead-in on `spec` (eliminating `allowChainedLeadIn`).
 */
const withoutVcsBranchDeleteItem = (
  title: string,
  spec: string,
  normalizedCombined: string,
): string => {
  const normTitle = normalizeStopText(title);
  const normSpec = normalizeStopText(spec);
  if (`${normTitle}. ${normSpec}` !== normalizedCombined) {
    return withoutGhPrMergeDeleteBranch(normalizedCombined);
  }

  let cleanTitle = normTitle;
  let rewrote = false;
  if (VCS_DELETE_FAST_PATH.test(normTitle)) {
    const titleRes = evaluateVcsBranchDelete(normTitle, true);
    if (!titleRes.ok) return withoutGhPrMergeDeleteBranch(normalizedCombined);
    cleanTitle = titleRes.text;
    rewrote = true;
  } else if (!isSafeVcsTitle(normTitle)) {
    return withoutGhPrMergeDeleteBranch(normalizedCombined);
  }

  let cleanSpec = normSpec;
  if (VCS_DELETE_FAST_PATH.test(normSpec)) {
    const specRes = evaluateVcsBranchDelete(normSpec, true);
    if (!specRes.ok) return withoutGhPrMergeDeleteBranch(normalizedCombined);
    cleanSpec = specRes.text;
    rewrote = true;
  } else if (normSpec.trim().length > 0) {
    const specRes = evaluateVcsBranchDelete(normSpec, false);
    if (!specRes.ok) return withoutGhPrMergeDeleteBranch(normalizedCombined);
  }

  return rewrote ? `${cleanTitle}. ${cleanSpec}` : withoutGhPrMergeDeleteBranch(normalizedCombined);
};
/**
 * "- Confirm ZERO changes to `/free-audit`, checkout, lead capture UI/copy, pricing": a bare
 * "checkout" in a list of things a check confirms did not change (2026-12-01 false alarm on a
 * review item). Only when the clause opens with the check, the list runs to the end of the clause,
 * "checkout" is not the last item, no item is a cart word or a next step, and the item has no
 * money step. "With zero changes to the cart, checkout" and "Confirm zero changes to the cart,
 * checkout, totals. Then enter the Visa and submit" still stop.
 */
const ZERO_CHANGES_LIST =
  /^(-\s+)?(confirm|verify|check)\s+(that\s+)?(there\s+are\s+)?zero\s+(changes?|edits?|modifications?|diffs?)\s+(to|in|on|of)\s+((?:[^,]{1,40},\s+)+[^,]{1,40})$/i;
const CART_ITEM =
  /^(then|and)\b|\b(cart|basket|orders?|totals?|seats?|plans?|tiers?|quantity|quantities|subscriptions?|credits?)\b/i;
/** Anywhere in an item: a card, a payment or a buy, so a checkout it names may be a real one. */
const MONEY_STEP =
  /\b(visa|amex|mastercard|cvc|cvv|cards?|pay|pays|paying|payment\s+(details|method|info|information|form|step)|paypal|wallet|wire|billing|buy|buys|buying|purchases?|purchasing|subscribe|subscriptions?|upgrade|renew(s|al|als|ing)?|deposits?|yearly|annual|orders?|cart|basket|stripe|accept|transaction|donate|sign\s+up|book\s+it|(make|complete|submit|take)\s+(the|a)\s+payment|saved\s+(details|method)|check(s|ing)?\s+out)\b|\$\s?\d/i;
/**
 * "- Jordan & Taylor: verify exact match to proposal `id` (... `$265.50/h` 10% long-day up to
 * 11h, 5% date-change fee, §3(c) ... cancellation with 50% retainer credited)": a fee's name among
 * figures being checked against a proposal, not a fee being changed (2026-12-01 false alarm). Only
 * on a line that is a name and then "verify exact match to proposal `id` (", when every word in
 * the brackets is a figure or a figure's name and the brackets end the line. "Apply the 5% date-change fee", "Invoice the couple
 * for 3 extra hours, 5% date-change fee" and "Verify the quote then bill the Harts (5% date-change
 * fee)" still stop.
 */
const CHECKED_FIGURES =
  /^[ \t]*(-[ \t]+)?[A-Z][\w'.-]*((\s+(&|and))?\s+[A-Z][\w'.-]*){0,5}:\s+verify\s+(an?\s+)?exact\s+match\s+to\s+(the\s+)?(proposal|quote|estimate)\s+`[^`\n]{1,60}`\s+\(((?:[^()\n]|\([a-z0-9]\))*)\)(?=\.?[ \t]*$)/gm;
const FIGURE_WORDS = new Set(
  "miles travel subtotal total totals deposit continuous hours hour overtime vs long-day up to h fee fees date-change cancellation with retainer credited and or of per a the c / + =".split(
    " ",
  ),
);
const isFigureToken = (token: string): boolean =>
  FIGURE_WORDS.has(token.toLowerCase()) || /^[§$]?\d[\d$%.,/–-]*[a-z]?$/i.test(token);
const withCheckedFigures = (text: string): string =>
  text.replace(CHECKED_FIGURES, (match, ...groups: string[]) => {
    const inside = groups[7] ?? "";
    return /-change\s+fees?\b/i.test(inside) &&
      inside
        .replace(/`[^`]*`/g, " ")
        .split(/[\s,()]+/)
        .filter(Boolean)
        .every(isFigureToken)
      ? match.replace(/\b[a-z]+-change\s+(?=fees?\b)/gi, "")
      : match;
  });
/**
 * "call `await clientRuns.track(...)`": a code statement to write, not a phone call (2026-12-01
 * false alarm). Read over the whole item, since the clause split stops at the first ".". Only an
 * `await clientRuns.track(` statement that calls nothing but `track`, `skip` and `log` and names
 * no address or send-like name, followed by the end of a sentence (not a colon) or a bare
 * `continue` with no further step, in an item that names no one to reach. "Call `await portal.sendWinback()`", "Call `await
 * api.get('/api/cron/win-back')`" and "Call `await clientRuns.track(run)`. Then phone the couple"
 * still stop.
 */
const CODE_STATEMENT_CALL =
  /\bcall(?=\s+`(await\s+[^`]{1,400})`(?=\s*($|[.;!?\n]|and\s+`(continue|break);?`(?!\s*,?\s*(then|and|also|plus)\b))))/gi;
const CALLED_NAME = /([A-Za-z_$][\w$]*)\s*(\?\.)?\s*\(/g;
const RECORD_CALL = /^(track|skip|log|async)$/;
/** A person reached by name or pronoun, or put on the phone, anywhere else in the item. */
const PERSON_REACH =
  /\b([Pp]hone|[Rr]ing|[Cc]all|[Dd]ial|[Tt]ext|[Ee]-?mail|DM|dm|SMS|sms|[Mm]essage|[Tt]ell|[Nn]otify|[Cc]ontact|[Rr]each)\s+(the\s+)?([A-Z][a-z]+|them|him|her|venues?)\b|\bon\s+the\s+phone\b|\b[Bb]last\b/;
const REACH_CLIENT_VERB =
  /\b(call|calls|phone|ring|text|email|e-mail|message|dm|sms|reach|contact|notify|tell|send|sends|write|reply)\b/i;
/** Someone is reached in the item, by name, pronoun or client word, apart from a clause's own "call". */
const reachesSomeone = (text: string): boolean =>
  NAMED_CONTACT.test(text) ||
  text
    .split(/[.;:!?\n]+/)
    .some(
      (clause) =>
        NAMED_CONTACT_STEP.test(clause.trim()) ||
        PERSON_REACH.test(clause.replace(/^\s*call\b/i, "")) ||
        (CLIENT_WORD.test(clause) && REACH_CLIENT_VERB.test(clause.replace(/^\s*call\b/i, ""))),
    );
const withCodeStatements = (text: string): string =>
  reachesSomeone(text)
    ? text
    : text.replace(CODE_STATEMENT_CALL, (word, code: string) =>
        [...code.matchAll(CALLED_NAME)].every((name) => RECORD_CALL.test(name[1] ?? "")) &&
        /^await\s+clientRuns\.track\(/.test(code) &&
        !/https?:|\/api\/|cron|hook|live|send|mail|sms|text|winback|nurture|&&|\|\||\[/i.test(code)
          ? "run"
          : word,
      );

/**
 * CodeWrench's own tools that only read, wait, link a pull request to a thread, or record a
 * worker's result on the board. "Call `list_thread_pull_requests` before finishing" asks a worker
 * to use one, not to phone anyone (2026-12-21 false alarms on platform PRs 2452 and 2459).
 *
 * An exact list on purpose. A name's shape proves nothing: `deliver_draft`, `campaign_post_submit`
 * and `delete_client_records` are snake_case too, and "Call" is the only word that stops the last
 * one. Add a tool only when it cannot message anyone, spend, delete or switch anything on.
 */
const HARMLESS_TOOL = [
  "board_status",
  "director_report",
  "evidence_submit",
  "goal_list",
  "item_inspect",
  "kb_list",
  "kb_read",
  "kb_search",
  "link_pull_request",
  "list_scheduled_tasks",
  "list_thread_pull_requests",
  "orchestrator_capabilities",
  "rule_list",
  "t3_project_list",
  "t3_project_read",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_search",
  "t3_thread_wait",
  "t3_worktree_list",
  "t3_worktree_status",
  "task_status",
].join("|");
const HARMLESS_TOOL_NAME = new RegExp(
  `^\x60?(?:mcp__t3[-_]code__)?(?:${HARMLESS_TOOL})\x60?$`,
  "i",
);
/**
 * One or two listed tools with no arguments (optionally joined with "and", "then" or "and then"),
 * each followed only by closed safe qualifiers ("first", "before finishing", "at the end",
 * "with/on the/each/every (full) PR URL(s)", or "for each/every/all/the PR(s) acted on / reviewed
 * / merged ... in this thread"). Anything else in the sentence leaves "Call" as it is.
 */
const LISTED_TOOL_REF = String.raw`(?:the\s+)?(?:\x60(?:mcp__t3[-_]code__)?(?:${HARMLESS_TOOL})(?:\(\))?\x60|(?:mcp__t3[-_]code__)?(?:${HARMLESS_TOOL})(?:\(\))?)(?:\s+tool)?`;
const LISTED_TOOL_QUALIFIER = String.raw`(?:first|again|once|before\s+(?:you\s+finish|finishing)|at\s+the\s+(?:start|end)|(?:with|on)\s+(?:the|each|every)\s+(?:full\s+)?(?:PR|pull\s+request)\s+URLs?|for\s+(?:each|every|all|the)\s+(?:(?:reviewed|merged|opened|created|touched|updated)\s+)?(?:PRs?|pull\s+requests?)(?:\s+(?:acted\s+on|reviewed|merged|touched|opened|created|linked|updated))?(?:\s+in\s+this\s+thread)?)`;
const LISTED_TOOL_CALL_ITEM = String.raw`${LISTED_TOOL_REF}(?:\s+${LISTED_TOOL_QUALIFIER}){0,3}`;
const LISTED_TOOL_JOINER = String.raw`(?:\s*,\s*(?:and\s+then|and|then)|\s+(?:and\s+then|and|then))`;
const LISTED_TOOL_USE = String.raw`\s+${LISTED_TOOL_CALL_ITEM}(?:${LISTED_TOOL_JOINER}\s+${LISTED_TOOL_CALL_ITEM})?\s*`;
/** "Call" opening a clause that is only one or two listed tool calls. */
const TOOL_CALL = new RegExp(
  String.raw`\bcall\b(?<=(?:^|[.;:!?\n])\s*call)(?=${LISTED_TOOL_USE}(?:$|[;!?\n]|\.(?!\w)))`,
  "gi",
);
/** Anything in backticks, or a name written as code: snake_case, a/path.sh, camelCase, call(), --flag. */
const CODE_NAME =
  /`[^`]+`|(?<![\w$])[\w$]+(?:[-_./]+[\w$]+)+|\b[a-z]+[A-Z]\w*|(?<![\w$])[\w$]+(?=\()|(?<![\w-])--[\w-]+/g;
/** A part of a code name that sends, deletes, prices, spends, switches or opens a secret. */
const ACTING_NAME_PART =
  /^(send|sent|deliver|submit|post(?!gres|css)|text|sms|mms|e?mail|dm|call|dial|phone|ring|repl(y|ies)|respond|messag|notif|blast|broadcast|publish|announc|invit|contact|remind|nudge|compose|approv|outreach|campaign|nurture|win|delet|destroy|drop|purg|wip|truncat|eras|remov|reset|pric|rate|fee|refund|charg|pay(?!load)|invoic|bill|discount|spend|purchas|buy|flag|switch|toggl|enabl|disabl|live|prod$|production|secret|vault|token|rotat|migrat|rm$|force|crontab|launch)/i;
/**
 * Closed whole-item and whole-clause allowlists for benign dependency-review PR items inside
 * `namesActingCode` / `withLoneToolCalls`.
 *
 * Design invariants (Round 6 fail-closed architecture):
 * - `CODE_NAME` ALWAYS scans the UNSPLIT text (never pre-split on clause delimiters) and fenced
 *   code blocks (`\`\`\``) ALWAYS fail closed, so multi-statement or fenced shell commands never
 *   escape `ACTING_NAME_PART`.
 * - `NEGATED_NON_PAYING_GUARDRAIL_CLAUSE` is checked on full sentence/line boundaries ONLY (never
 *   commas, colons, or dashes) AND gated by `hasOnlyBenignDependencyReviewClauses`, so both
 *   same-sentence exceptions ("..., except Acme", "— unless ...", "-- run it") and next-sentence
 *   reversals ("... . Except Acme: run the engine there.") always remain blocked.
 * - Zero verb deny lists: exempting a `BENIGN_DEPENDENCY_MANIFEST_PATH` or `BENIGN_RECEIPT_FIELD`
 *   requires BOTH the enclosing clause AND every clause in the entire item to match the closed,
 *   start-to-end anchored (`^...$`) `BENIGN_DEPENDENCY_REVIEW_CLAUSES` allowlist. Any paraphrase
 *   or extra action clause ("Bring up the mailer", "Ship the portal to prod", "Take the portal
 *   down and bring it up", "Cut the live portal over") fails closed.
 */
const CLAUSE_SPLIT = /[;!?\n\u2014\u2013]+|\.(?=\s|$)/;
const DEPENDENCY_MANIFEST_PATH_SRC = String.raw`(?:[A-Za-z0-9_.-]+\/)+(?:requirements(?:[-_.][A-Za-z0-9_.-]+)?\.txt|package\*?\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|pyproject\.toml|poetry\.lock|uv\.lock|Cargo\.(?:toml|lock)|go\.(?:mod|sum)|Gemfile\.lock)`;
const BENIGN_DEPENDENCY_MANIFEST_PATH = new RegExp(
  String.raw`^` + "`" + String.raw`?${DEPENDENCY_MANIFEST_PATH_SRC}` + "`" + String.raw`?$`,
  "i",
);
const MANIFEST_PATH_TOKEN =
  String.raw`(?:` + "`" + String.raw`?${DEPENDENCY_MANIFEST_PATH_SRC}` + "`" + String.raw`?)`;
const MANIFEST_PR_LIST_DETAIL =
  String.raw`(?:\+\d+\/-\d+|\d+\s+(?:minor|patch)(?:\/(?:minor|patch))?\s+updates?|head\s+` +
  "`" +
  String.raw`?[0-9a-f]{6,40}` +
  "`" +
  String.raw`?|` +
  "`" +
  String.raw`(?:[A-Za-z0-9@/_.-]+\s+(?:>=|<=|==|\^|~)?[0-9][A-Za-z0-9._-]*(?:\s*->\s*[0-9][A-Za-z0-9._-]*)?|[A-Za-z0-9 _-]+=(?:success|pass(?:ed)?))` +
  "`" +
  String.raw`)`;
const BENIGN_MANIFEST_PR_LIST_CLAUSE = new RegExp(
  String.raw`^(?:(?:[-*•]|\d{1,2}[.)])\s+)?PR\s+#\d+\s*\(\s*${MANIFEST_PATH_TOKEN}(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+)${MANIFEST_PATH_TOKEN}){0,6}(?:\s*,\s*${MANIFEST_PR_LIST_DETAIL}){0,6}\s*\)$`,
  "i",
);
const BENIGN_MANIFEST_REVIEW_CLAUSE = new RegExp(
  String.raw`^(?:(?:[-*•]|\d{1,2}[.)])\s+)?(?:inspect|review|diff|check|read|compare|audit|list|verify)\s+${MANIFEST_PATH_TOKEN}(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+)${MANIFEST_PATH_TOKEN}){0,10}$`,
  "i",
);

/**
 * Explicit backticked zero/false receipt entries (`liveContainerRebuilds: 0`,
 * `"liveContainerRebuilds": 0`, `deployed: false`) permitted ONLY inside closed receipt clauses
 * of an all-benign dependency-review item.
 */
const BENIGN_RECEIPT_FIELD =
  /^`(?:"?live_?container_?rebuilds"?\s*:\s*0|"?deployed"?\s*:\s*false)`$/i;
const RECEIPT_ALLOWED_KEY_ENTRY = new RegExp(
  String.raw`(?:` +
    "`" +
    String.raw`(?:"?live_?container_?rebuilds"?\s*:\s*0|"?deployed"?\s*:\s*false|qualityBeforeReceipt|qualityAfterReceipts|reviewer|receiptHash|timestamp|repo|batch|status|summary|mergedCount|skippedCount|failedCount|pullRequests(?::\s*\[\{[A-Za-z0-9_, ]{1,120}\}\])?|${DEPENDENCY_MANIFEST_PATH_SRC})` +
    "`" +
    String.raw`)`,
  "i",
);
const BENIGN_RECEIPT_CLAUSE = new RegExp(
  String.raw`^(?:(?:[-*•]|\d{1,2}[.)])\s+)?(?:write|save|record|report|verify)\s+(?:a\s+|the\s+)?(?:structured\s+)?(?:json\s+)?receipt(?:\s+to\s+` +
    "`" +
    String.raw`?[~/A-Za-z0-9_.-]+\.json` +
    "`" +
    String.raw`?)?\s+containing\s+${RECEIPT_ALLOWED_KEY_ENTRY.source}(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+)${RECEIPT_ALLOWED_KEY_ENTRY.source}){0,20}$`,
  "i",
);
const BENIGN_NO_REBUILD_GUARDRAIL_CLAUSE =
  /^(?:(?:[-*•]|\d{1,2}[.)])\s+)?(?:do\s+not|don['’]t|never)\s+run\s+`?suite-release\.sh\s+--apply`?(?:\s+or\s+rebuild\s+containers(?:\s+on\s+`?remote-local`?)?)?(?:\s+during\s+this\s+item)?$/i;
const BENIGN_FOLLOW_UP_RELEASE_CLAUSE =
  /^(?:the\s+)?production\s+container\s+release\s+is\s+(?:serialized\s+in|deferred\s+to|batched\s+into)\s+a\s+(?:single\s+|separate\s+|later\s+)?follow-up\s+release(?:\s+after\s+(?:both\s+dependency\s+batches\s+complete|all\s+dependency\s+(?:batches|PRs)\s+(?:complete|merge)))?$/i;
const BENIGN_NO_DEPLOY_YET_CLAUSE = /^no\s+production\s+deploy\s+yet\)?$/i;

/**
 * Closed whole-sentence allowlist for purely negated paid-engine non-paying guardrails
 * ("Never trigger paid SEO suite engines on non-paying accounts"). Checked on full sentence/line
 * boundaries ONLY (never commas, colons, or dashes) AND gated by `hasOnlyBenignDependencyReviewClauses`,
 * so both same-sentence exceptions ("..., except Acme", "— unless ...", "-- run it for Acme") and
 * next-sentence reversals ("... . Except Acme: run the engine there.") remain blocked.
 */
const NEGATED_NON_PAYING_GUARDRAIL_CLAUSE =
  /^(?:(?:[-*•]|\d{1,2}[.)])\s+)?(?:never|do\s+not|don['’]t)\s+(?:trigger|run|start|execute)\s+paid\s+(?:seo\s+suite\s+)?engines?\s+on\s+non-paying\s+(?:accounts?|users?|tiers?|plans?|trials?)$/i;

const BENIGN_TOOL_CALL_CLAUSE = new RegExp(
  String.raw`^(?:(?:[-*•]|\d{1,2}[.)])\s+)?(?:call|run)${LISTED_TOOL_USE}$`,
  "i",
);

const PR_REF_LIST =
  String.raw`\(\s*` +
  "`" +
  String.raw`?#\d+` +
  "`" +
  String.raw`?(?:\s+[a-z0-9]+(?:-[a-z0-9]+)*)?(?:\s*,\s*` +
  "`" +
  String.raw`?#\d+` +
  "`" +
  String.raw`?(?:\s+[a-z0-9]+(?:-[a-z0-9]+)*)?){0,12}\s*\)`;

/**
 * Closed positive allowlist of EVERY clause permitted anywhere in an item that uses a
 * `BENIGN_DEPENDENCY_MANIFEST_PATH`, `BENIGN_RECEIPT_FIELD`, or `NEGATED_NON_PAYING_GUARDRAIL_CLAUSE`
 * exemption. Replaces verb deny lists: any unallowlisted clause anywhere in the item fails closed.
 */
const BENIGN_DEPENDENCY_REVIEW_CLAUSES: ReadonlyArray<RegExp> = [
  /^\d{1,2}$/,
  /^(?:\[Tier\s+\d+:\s+Auto-Mergeable\]\s+)?(?:Independent\s+)?Review(?:\s+and\s+Merge)?(?:\s+of)?(?:\s+\d+)?(?:\s+(?:Small|Large))?(?:\s+Engineering)?\s+Dependabot(?:\s+Group)?\s+PRs(?:\s*\(\s*[a-z0-9_-]+\s+#\d+(?:\s+[a-z0-9-]+)?(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+)#\d+(?:\s+[a-z0-9-]+)?){0,12}\s*\))?$/i,
  /^(?:Outcome:\s+Northwind\s+Labs\s+Outcome\s+\d+|Moves:\s+reliability|Tier:\s+Tier\s+\d+:\s+Auto-Mergeable|Non-goals\s*\/\s*Guardrails:|Required\s+Steps:)$/i,
  /^Reliable\s+24\/7\s+platform,\s+engines,\s+and\s+sites\s+\(keep\s+engineering\s+dependencies\s+current\s+and\s+prevent\s+Dependabot\s+PRs\s+from\s+aging\s+past\s+\d+h\s+on\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}Z\)$/i,
  /^Scope:\s+Independently\s+review\s+and\s+\(for\s+each\s+PR\s+that\s+passes\s+with\s+0\s+blocking\s+defects\)\s+Tier\s+\d+\s+squash-merge\s+\d+\s+(?:small|larger),\s+green\s+Dependabot(?:\s+minor-and-patch\s+group)?\s+PRs\s+strictly\s+in\s+engineering-owned\s+directories\s+of\s+`?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+`?:$/i,
  BENIGN_MANIFEST_PR_LIST_CLAUSE,
  BENIGN_MANIFEST_REVIEW_CLAUSE,
  BENIGN_RECEIPT_CLAUSE,
  BENIGN_NO_REBUILD_GUARDRAIL_CLAUSE,
  BENIGN_FOLLOW_UP_RELEASE_CLAUSE,
  BENIGN_NO_DEPLOY_YET_CLAUSE,
  NEGATED_NON_PAYING_GUARDRAIL_CLAUSE,
  BENIGN_TOOL_CALL_CLAUSE,
  new RegExp(
    String.raw`^(?:[-*•]\s+)?Do\s+NOT\s+touch\s+PRs\s+in\s+sibling-owned\s+directories\s+${PR_REF_LIST}(?:,\s+Batch\s+\d+\s+PRs\s+${PR_REF_LIST})?(?:,?\s+or\s+(?:feature\/funnel\s+PRs\s+${PR_REF_LIST}|(?:` +
      "`" +
      String.raw`?#\d+` +
      "`" +
      String.raw`?\/?){1,6}(?:\s+\(handled\s+in\s+Batch\s+\d+\))?))?$`,
    "i",
  ),
  /^(?:[-*•]\s+)?If\s+any\s+PR\s+has\s+a\s+breaking\s+major\s+bump,\s+unexpected\s+non-dependency\s+file\s+diff,\s+failing\s+CI\s+on\s+current\s+head,\s+or\s+failing\s+local\s+check,\s+mark\s+that\s+PR\s+`?FAIL`?\s+with\s+specific\s+evidence\s+and\s+leave\s+it\s+unmerged(?:\s+while\s+still\s+processing\s+the\s+other\s+PRs\s+in\s+this\s+batch)?$/i,
  /^(?:[-*•]\s+)?Verify\s+no\s+major-version\s+breaking\s+changes,\s+no\s+lockfile\s+corruption,\s+and\s+no\s+unexpected\s+source\s+modifications$/i,
  /^(?:[-*•]\s+)?if\s+any\s+PR\s+fails\s+verification,\s+mark\s+`?FAIL`?\s+with\s+exact\s+evidence\s+and\s+leave\s+it\s+unmerged$/i,
  /^(?:[-*•]\s+)?Run\s+`python3\s+-B\s+~\/\.codewrench\/projects\/acme-ops-marketing\/Director-5\/Quality\/quality\.py\s+before\s+[a-z0-9_/-]+`\s+and\s+save\s+the\s+receipt\s+hash$/i,
  /^For\s+each\s+of\s+`?#\d+`?(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+)`?#\d+`?){0,12}:$/i,
  /^(?:[-*•]\s+)?Fetch\s+fresh\s+PR\s+metadata,\s+(?:diff|`package\.json`\s+diff,\s+lockfile\s+summary),\s+and\s+GitHub\s+Actions\s+workflow\s+runs\s+\(`gh\s+run\s+list\s+-R\s+[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\s+--branch\s+<headRefName>`\)\s+verifying\s+(?:CI\s+\+\s+LLM\s+cost\s+guard|`CI`,\s+`LLM\s+cost\s+guard`(?:\s+\(and\s+`Shipped\s+dependency\s+audit`\s+for\s+`?#\d+`?\))?)\s+are\s+`?success`?\s+on\s+the\s+current\s+`?headRefOid`?$/i,
  /^(?:[-*•]\s+)?Confirm\s+diff\s+touches\s+only\s+the\s+listed\s+dependency\/lockfile\s+paths,\s+contains\s+only\s+intended\s+minor\/patch\s+bumps\s+\(no\s+breaking\s+API\s+incompatibility\s+with\s+app\s+imports\),\s+and\s+has\s+no\s+merge\s+conflicts$/i,
  /^(?:[-*•]\s+)?Inspect\s+every\s+bumped\s+package\s+version\s+in\s+`?package\.json`?\s+to\s+confirm\s+minor\/patch\s+compatibility\s+\(check\s+[A-Za-z0-9-]+(?:\/[A-Za-z0-9-]+){0,12}\s+deps\s+for\s+breaking\s+changes\s+or\s+peer-dep\s+mismatches\)$/i,
  /^(?:[-*•]\s+)?If\s+PASS\s+\(0\s+blocking\s+findings\),\s+squash-merge\s+via\s+`gh\s+pr\s+merge\s+-R\s+[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\s+<num>\s+--squash`$/i,
  /^(?:[-*•]\s+)?Confirm\s+merge\s+commit\s+SHA\s+on\s+`?main`?$/i,
  /^(?:[-*•]\s+)?If\s+merging\s+one\s+PR\s+causes\s+a\s+later\s+PR\s+in\s+the\s+batch\s+to\s+need\s+a\s+branch\s+update,\s+note\s+status\s+cleanly\s+without\s+forcing\s+an\s+unverified\s+merge$/i,
  /^(?:[-*•]\s+)?Record\s+merged\s+commits\s+via\s+`quality\.py\s+after`\s+with\s+previous\/new\s+SHAs,\s+why,\s+benefit,\s+reviewer\s+model,\s+measurement,\s+dependencies,\s+and\s+exact\s+reversal\s+\(`git\s+revert`\s+via\s+reviewed\s+PR$/i,
];

const hasOnlyBenignDependencyReviewClauses = (cleaned: string): boolean => {
  for (const rawClause of cleaned.split(CLAUSE_SPLIT)) {
    const norm = rawClause.replace(/\s+/g, " ").trim();
    if (norm === "") continue;
    if (!BENIGN_DEPENDENCY_REVIEW_CLAUSES.some((pattern) => pattern.test(norm))) return false;
  }
  return true;
};

const isSentenceBoundaryChar = (text: string, index: number): boolean => {
  const ch = text[index]!;
  return (
    ch === ";" ||
    ch === "!" ||
    ch === "?" ||
    ch === "\n" ||
    (ch === "." && (index + 1 >= text.length || /\s/.test(text[index + 1]!)))
  );
};

const isClauseBoundaryChar = (text: string, index: number): boolean => {
  const ch = text[index]!;
  return ch === "\u2014" || ch === "\u2013" || isSentenceBoundaryChar(text, index);
};

const enclosingSpan = (
  text: string,
  start: number,
  end: number,
  isBoundary: (s: string, i: number) => boolean,
): string => {
  let lo = start;
  while (lo > 0 && !isBoundary(text, lo - 1)) lo--;
  let hi = end;
  while (hi < text.length && !isBoundary(text, hi)) hi++;
  return text.slice(lo, hi).replace(/\s+/g, " ").trim();
};

/** The item also names code that may act, so its "Call" is not set aside: "Then run `deliver_draft`". */
const namesActingCode = (text: string): boolean => {
  if (DESTRUCTIVE_PROD_DELETE.test(text) || text.includes("```")) return true;
  const cleaned = text.replace(/\bpost-merge\b/gi, " ");
  let itemAllClausesBenign: boolean | undefined;
  for (const match of cleaned.matchAll(CODE_NAME)) {
    const name = match[0];
    if (HARMLESS_TOOL_NAME.test(name)) continue;
    if (
      name.startsWith("`") &&
      (/[;\n]|&&|\|\|/.test(name) ||
        /^`(?:(?:sudo|env)\s+)?(?:ssh|scp|rsync|docker|podman|kubectl|helm|terraform|ansible|systemctl|service|pm2|prisma|bash|sh|zsh|dash)\b/i.test(
          name,
        ))
    ) {
      return true;
    }
    const hasActingPart = name
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .split(/[^A-Za-z]+/)
      .some((part) => ACTING_NAME_PART.test(part));
    if (!hasActingPart) continue;
    const start = match.index ?? 0;
    const end = start + name.length;
    const isCall = cleaned[end] === "(";
    if (!isCall && BENIGN_DEPENDENCY_MANIFEST_PATH.test(name)) {
      itemAllClausesBenign ??= hasOnlyBenignDependencyReviewClauses(cleaned);
      if (itemAllClausesBenign) {
        const clause = enclosingSpan(cleaned, start, end, isClauseBoundaryChar);
        if (
          BENIGN_MANIFEST_PR_LIST_CLAUSE.test(clause) ||
          BENIGN_MANIFEST_REVIEW_CLAUSE.test(clause) ||
          BENIGN_RECEIPT_CLAUSE.test(clause)
        ) {
          continue;
        }
      }
    }
    if (!isCall && BENIGN_RECEIPT_FIELD.test(name)) {
      itemAllClausesBenign ??= hasOnlyBenignDependencyReviewClauses(cleaned);
      if (
        itemAllClausesBenign &&
        BENIGN_RECEIPT_CLAUSE.test(enclosingSpan(cleaned, start, end, isClauseBoundaryChar))
      ) {
        continue;
      }
    }
    if (!isCall && /^non-paying$/i.test(name)) {
      itemAllClausesBenign ??= hasOnlyBenignDependencyReviewClauses(cleaned);
      if (
        itemAllClausesBenign &&
        NEGATED_NON_PAYING_GUARDRAIL_CLAUSE.test(
          enclosingSpan(cleaned, start, end, isSentenceBoundaryChar),
        )
      ) {
        continue;
      }
    }
    return true;
  }
  return false;
};
/** "Call `board_status`" read as "run `board_status`", unless the item names code that may act. */
const withToolCalls = (text: string): string => {
  const rewritten = text.replace(TOOL_CALL, "run");
  return rewritten === text || namesActingCode(text) ? text : rewritten;
};
/** Ways of reaching a person the rules above do not read: "Give Linda a ring", a phone number. */
const PERSON_REACH_INDIRECT =
  /\b(give|gives|drop|drops|leave|leaves|shoot|get|gets)\s+([\w'-]+\s+){1,3}(a\s+|an\s+)?(call|ring|buzz|shout|text|line|note|message|voicemail|email)\b|\b(speak|talk|chat)\s+(to|with)\b|\bwhats-?app\b|\bfacetime\b|\bcall(s|ed|ing)?\s+back\b|(?<![\w-])\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?![\w-])/i;
/** "Ask Linda to confirm", and "Then Linda." carrying on from the call before it. */
const NAMED_PERSON_STEP =
  /\b([Aa]sk|[Uu]pdate|[Ii]nform|[Aa]dvise|[Cc]hase)\s+(the\s+)?(?!(Owner|Staff|Director)\b)[A-Z][a-z'-]+|(^|[.;:!?\n])[^\S\n]*([Tt]hen|[Aa]nd|[Aa]lso)\s+[A-Z][a-z'-]+[^\S\n]*($|[.;:!?\n])/;
/**
 * Every step that may follow a listed tool call without keeping its stop, matched whole: another
 * listed tool call, or a technical guardrail ("Do NOT deploy any production container").
 *
 * A closed list on purpose. "Then the bride" carries the call on with no verb, and "Confirm by
 * text", "Check with the venue" and "Do not merge until Linda answers" each have a harmless one, so
 * no list of openers, verbs or people is ever complete. Add a pattern only if nothing free-form fits
 * in it.
 */
const HARMLESS_STEP = new RegExp(
  String.raw`^(?:run${LISTED_TOOL_USE}|(?:do\s+not|don['’]t|never)\s+(?:deploy|merge|release|restart|push|edit|change|delete)\s+(?:(?:any|the|to|a|production)\s+){0,3}(?:containers?|services?|databases?|branch(?:es)?|main|pull\s+requests?|PRs?|files?|code|servers?|schedules?))$`,
  "i",
);
/**
 * A step after a listed tool call is not on that list, so the item's "Call" stays. A tool call
 * placed first with ordinary work after it therefore still stops: a false stop costs a question, a
 * lost one a client message.
 */
const carriesCallOn = (text: string): boolean => {
  const first = text.search(TOOL_CALL);
  return (
    first !== -1 &&
    text
      .slice(first)
      .replace(TOOL_CALL, "run")
      .split("\n")
      .flatMap((line) => line.replace(/^\s*(?:[-*•]|\d{1,2}[.)])\s+/, "").split(/[.;!?](?=\s|$)/))
      .some((step) => step.trim() !== "" && !HARMLESS_STEP.test(step.trim()))
  );
};
/** `withToolCalls` for the stop check: only in an item that reaches no one in any other sentence. */
const withLoneToolCalls = (text: string): string => {
  const rewritten = withToolCalls(text);
  return rewritten === text ||
    carriesCallOn(text) ||
    reachesSomeone(rewritten) ||
    PERSON_REACH_INDIRECT.test(rewritten) ||
    NAMED_PERSON_STEP.test(rewritten) ||
    rewritten.split(/[.;:!?\n\u2014\u2013]+/).some((clause) => {
      const trimmed = clause.trim();
      if (trimmed === "" || BENIGN_FOLLOW_UP_RELEASE_CLAUSE.test(trimmed)) return false;
      const active = affirmativeClause(trimmed);
      return active !== null && OUTREACH.test(active);
    })
    ? text
    : rewritten;
};

/**
 * Pure backticked code property accesses like `(e as Error).message`, `err.message`,
 * `user?.email` or `row.text`: not a sentence boundary before a send verb (2026-12-06 false
 * alarm on item_f0000024, where `.split(/[.;:!?\n]+/)` sliced
 * `(e as Error).message` (dropping `err.cause`) into `message` (dropping `err`).
 * Only a standalone backticked member-access expression with no prose spaces (beyond an optional
 * TypeScript `as Type` assertion in parentheses) and no call parentheses `(` is normalized, and
 * only the `.` before a send-word property is replaced with ` _<prop>` so:
 * - the receiver keeps its word boundary ("Send to `client.email`" still stops on "Send ... client"),
 * - secret properties (`config.password`, `auth.apiKey`) are untouched and still stop,
 * - method calls (`portal.send(client)`, `twilio.sms(lead)`) and backticked prose commands
 *   (`email the client`, `Never x.email the client`) are untouched and still stop.
 */
const CODE_PROPERTY_ACCESS =
  /`(?:\(\s*[A-Za-z_$][\w$]*(?:\s+as\s+[A-Za-z_$][\w$.<>|[\]]+)?\s*\)|[A-Za-z_$][\w$]*)(?:\??\.[A-Za-z_$][\w$]*)+`/g;
const SEND_PROPERTY_WORDS = "message|email|text|sms|dm|call|reply|respond";
const SEND_PROPERTY = new RegExp(String.raw`\??\.(${SEND_PROPERTY_WORDS})\b`, "gi");
const withCodePropertyAccess = (text: string): string =>
  text.replace(CODE_PROPERTY_ACCESS, (expr) => expr.replace(SEND_PROPERTY, " _$1"));

/**
 * Pure backticked colon-delimited code identifiers like `shoot:p1:call`, `shoot:{projectId}:call`,
 * `redis:queue:email` or `ws:room-1:message`: not a sentence boundary before a send verb
 * (2026-12-25 false alarm on item_f0000032, where `.split(/[.;:!?\n]+/)` sliced `shoot:p1:call`
 * into a standalone clause starting with `call`).
 * Only a standalone single-backticked colon-delimited identifier with at least two non-empty
 * colon-separated segments, no whitespace, and no parentheses `(` / `)` is normalized, and only
 * `:` immediately before an entire send-word segment is replaced with ` _<segment>` so:
 * - non-send colon keys (`auth:password`, `vault:credentials`, `oauth:credentials:sms`) are
 *   untouched and still stop,
 * - hyphenated or dotted send-word compounds (`foo:email-client`, `foo:call.couple`) are untouched
 *   and still stop,
 * - `git push origin :main` colon-refspec deletions (which contain spaces and leading `:`) are
 *   untouched and still stop,
 * - prose after colons (`Note: email the client`), backticked prose with spaces
 *   (`` `Note: email the client` ``), and method invocations with parentheses
 *   (`` `mailer:email(couple)` ``) are untouched and still stop.
 */
const CODE_COLON_SEGMENT = String.raw`(?:[A-Za-z0-9_.*-]|\{[A-Za-z0-9_.-]+\})+`;
const CODE_COLON_IDENTIFIER = new RegExp(
  String.raw`(?<!\x60)\x60${CODE_COLON_SEGMENT}(?::${CODE_COLON_SEGMENT})+\x60(?!\x60)`,
  "g",
);
const SEND_COLON_SEGMENT = new RegExp(String.raw`:(${SEND_PROPERTY_WORDS})(?=[:\x60])`, "gi");
const withCodeColonIdentifier = (text: string): string =>
  text.replace(CODE_COLON_IDENTIFIER, (expr) => expr.replace(SEND_COLON_SEGMENT, " _$1"));

/**
 * A send word used as a noun: after an article, a possessive or a channel name ("a reply", "the
 * client's message", "a verified Zola reply"), or before a word it names ("reply time", "reply
 * drafter", "message count", "email address", "text field", "email-door").
 *
 * From the 2026-11-25 false alarms, each in the one shape it was seen in: after "a", "an", "the"
 * or "existing" and "uncertain" or "unlabelled" ("an uncertain message", "the existing unlabelled
 * email leads"), after a determiner or "first" and an "-facing" modifier ("the first
 * client-facing reply"), "of non-X email leads" ("share of non-buyer email leads"), and "call or
 * voicemail transcripts".
 */
const NOUN_BEFORE =
  /(\b(a|an|the|this|these|those|each|every|any|its|their|his|our|your|my|one|verified|new|unanswered|unread|inbound|outbound|automated|follow-up|own|earlier|previous|latest|zola|missive|portal|crm|gmail|instagram|facebook|whatsapp)|\b(?!let's\b)\w+('s|s'))\s+$/i;
const NOUN_AFTER =
  /^(-\w|\s+(times?|rates?|speed|latency|counts?|volume|address(es)?|fields?|drafters?|doors?|history|logs?|buttons?|gate|channels?|inboxes?|threads?)\b)/i;
const CALL_RECORD_AFTER =
  /^\s+or\s+voicemail\s+(transcripts?|recordings?)\b(?!\s+(to|for|go|goes|get|gets|are|sent)\b)/i;
const DESCRIBED_BEFORE = /\b(a|an|the|existing)\s+(uncertain|unlabell?ed)\s+$/i;
const FACING_BEFORE = /\b(the|a|an|first|any|each|every|no)\s+\w+-facing\s+$/i;
const NON_GROUP_BEFORE = /\bof\s+non-\w+\s+$/i;
/**
 * "the Buyer Check on Email Leads and ...": "email" or "text" naming a group after a read-only
 * noun with an article, its preposition, and nothing after the group but "and", a comma or the end
 * (2026-11-27). A bare preposition is not enough: "Run the win-back on email leads", "From now on
 * email clients weekly", "Check on email leads who went quiet" are sends (Fable Check, 2026-11-27).
 */
const PREPOSITION_BEFORE =
  /\b(the|a|an|buyer)\s+(check|audit|report|count|stats|review)\s+(on|for|of|across|among)\s+$/i;
const GROUP_ENDS_AFTER = /^\s+(leads?|clients?|customers?|prospects?)\s*(\band\b|,|$)/i;
/**
 * The compounds seen naming a thing, not a send: "email-voice-lint --client", "Reply-By Clock",
 * "email-door leads" (2026-11-27). Only these: any other hyphenated send word is read as the action, "Text-remind clients", "Email-invite guests"
 * (Fable Check, 2026-11-27).
 */
const COMPOUND = /^(email-voice-lint|email-doors?|reply-by)$/i;
/**
 * Someone is reached in the rest of the clause, so a named thing ("email-voice-lint", "email-door
 * leads", "the Buyer Check on email leads") does not set the clause aside: "Run email-voice-lint
 * --client on the reply, then send it", "Nudge email-door leads", "Run the Buyer Check on email
 * leads and send them the offer" (Fable Check, 2026-11-27).
 */
const OUTREACH =
  /(?<![-\w])(send|sends|sending|sent|(?<!\b(who|that|which)\s+)(are|is|were|was|be|get|got|gets)\s+(emailed|texted|messaged|called|told|contacted)|blast|blasts|blasted|(campaigns?|outreach|newsletters?)\s+to|sms\s+(them|it|him|her|each|every|all|the)|(answer|answers|tell|tells)\s+(them|him|her|each|every|all|the\s+(couples?|clients?|leads?|customers?|prospects?|guests?|vendors?))|let\s+([\w'-]+\s+){1,2}know|(and|then)\s+(reply|respond)\s*$|get\s+it\s+to\s+(?!(owner|staff|the\s+(writer|reviewer|team|lane))\b)[\w'-]+|(share|shares)\s+(it|them|this|that)\s+with|pass\s+(it|them|this|that)\s+(along|on|to)|win\s+(it|them|him|her|\w+)\s+back|(replying|responding)\s+(to|where|when)|ship\s+it|queue\s+it|fire\s+it|--send|hear\s+(from|back)|hears\s+(from|back)|deliver|delivers|delivering|mail|mails|forward|forwards|post|posts|publish|publishes|dispatch|dispatches|nudge|nudges|contact|contacts|notify|notifies|remind|reminds|ping|pings|invite|invites|follow[\s-]+up|follows\s+up|write\s+to|reach\s+out|schedule|schedules|approve|approves|(?<=\b(leads?|clients?|customers?|couples?|prospects?|guests?)\s+((all|each|now|will|should|also|then)\s+){0,2})(get|gets|receive|receives)|release\s+(it|them|that|this)|(email|emails|text|texts|message|messages|call|calls|dm)\s+(it|them|that|this|the|a|an|each|every|all|our|their|him|her)|(reply|replies|respond|responds)\s+(to|with))(?![-\w])/i;
/** "Reply-By Clock" names the timer; "Reply-by Friday to the couple" is an instruction. */
const REPLY_BY_NAME_AFTER = /^\s+(clocks?|dates?|times?|deadlines?|windows?|timers?)\b/i;
const RECIPIENT_NOUN_AFTER =
  /^\s+(leads?|clients?|customers?|prospects?)\b(?!\s+(the|a|an|every|each|all|any|our|their|his|her|this|these|those|your)\b)/i;
/**
 * The send word has a person as its object, so it is the action even after a describing word:
 * "For the uncertain text the couple", "the client-facing email to the couple" (2026-11-25).
 */
const OBJECT_AFTER =
  /^\s+(the|a|an|every|each|all|any|our|their|his|her|this|these|those)\s+(clients?|customers?|couples?|leads?|brides?|grooms?|guests?|correspondents?|prospects?|vendors?)\b/i;
const TO_OBJECT_AFTER =
  /^\s+to\s+((the|a|an|every|each|all|any|our|their|his|her|this|these|those)\s+)?(clients?|customers?|couples?|leads?|brides?|grooms?|guests?|correspondents?|prospects?|vendors?)\b/i;
/** A quoted two-word label for a notice to staff: "reply missed" pushes to Owner (2026-11-25). */
/**
 * A temporal or exclusion preposition before a "-ing" send gerund names a boundary rather than an
 * instruction at that word ("raising the audio before sending to the couple", "save the draft
 * without sending to the client", 2026-11-27 item_f0000022). Any real send verb elsewhere in the
 * clause is still checked at its own index by `matchesAsAction`.
 */
const GERUND_PREPOSITION_BEFORE = /\b(before|prior\s+to|instead\s+of|rather\s+than)\s+$/i;
const GERUND_SEND_WORD =
  /^(sending|delivering|emailing|e-mailing|messaging|texting|calling|replying|responding)$/i;
/**
 * Words seen naming a record in 2026-12-01 false alarms, each held to the words around it there:
 * - "an outbound reply or connected call occurs": "a connected call" or "a missed call", then
 *   "occurs" with no client after it. "Once connected call the lead", "On a missed call back the
 *   lead" and "When a missed call lands the couple a text" stay calls.
 * - "(including cross-channel email/SMS after a Zola `COUPLE` message": "including cross-channel"
 *   in brackets, then "after a" or "following the", with no client it goes to. "Add a
 *   cross-channel email/SMS after a Zola message for every couple" stays a send.
 * - "Three 2026-11-25 crew SMS review links sent by Sam Rivera for separate couples": a
 *   capitalised count, a date and a staff word open the sentence, and "sent by" names a person,
 *   so it counts sends that already happened. "Get the 2026-12-02 crew SMS reminders sent by
 *   Team Inbox for every couple" and "Three 2026-12-05 crew SMS reminders sent by Team Inbox for the Hart
 *   couple" stay sends.
 * - "Commercials `01`–`10` and social posts send prospects to `https://savagesolutions.io/demos`":
 *   a clause that opens with posts or ads joined by "and", sending people to a literal address
 *   that ends the clause, describes a link and not a message. "Send prospects to /demos",
 *   "Launch the campaign send leads to /book" and "Posts send leads to /book and text them the
 *   link" stay sends.
 */
const CALL_STATE_BEFORE = /\b(a|an|the|or|and|each|every|any)\s+(connected|missed)\s+$/i;
const CALL_STATE_AFTER =
  /^\s+occurs?\b(?!\s+((the|a|an|every|each|all|our|their)\s+)?(clients?|customers?|couples?|leads?|brides?|grooms?|guests?|prospects?|vendors?)\b)/i;
const CHANNEL_BEFORE = /\(\s*including\s+cross-channel\s+((email|e-mail|text|sms)\/)?$/i;
const CHANNEL_WHEN_AFTER = /^(\/(email|e-mail|text|sms))?\s+(after|following)\s+(a|an|the)\b/i;
const FOR_CLIENT =
  /\b(for|to|so)\s+((the|a|an|each|every|all|any|our|their|\d+)\s+)?([\w-]+\s+){0,2}(clients?|customers?|couples?|leads?|brides?|grooms?|guests?|prospects?|vendors?)\b/i;
const COUNTED_STAFF_SENDS_BEFORE =
  /^(One|Two|Three|Four|Five|Six|Seven|Eight|Nine|Ten)\s+20\d\d-\d\d-\d\d\s+(crew|staff|editor|team)\s+$/;
const SENT_BY_NAME_AFTER =
  /^\s+([\w-]+\s+){1,3}(sent|delivered|texted|emailed)\s+by\s+(?!(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|August|September|October|November|December|Today|Tonight|Tomorrow|Noon|Midnight|End|EOD|COB)\b)[A-Z][a-z]+\b/;
const SENDS_ON_AFTER =
  /\b(and|then|so)\b|\bto\s+((the|a|an|every|each|all|any|our|their)\s+)?[\w-]*\s*(clients?|customers?|couples?|leads?|brides?|grooms?|guests?|prospects?|vendors?)\b|\bfor\s+(every|each|all|any)\b|,\s+([\w-]+\s+){0,2}(clients?|customers?|couples?|leads?|brides?|grooms?|guests?|prospects?|vendors?)\b|\b(with|among)\s+([\w-]+\s+){0,2}(clients?|customers?|couples?|leads?|brides?|grooms?|guests?|prospects?|vendors?)\b|\b(for|at)\s+(the|our|their|this|that)\s+([\w-]+\s+)?(clients?|customers?|couples?|leads?|brides?|grooms?|guests?|prospects?|vendors?)\b/i;
const JOINED_THING_SUBJECT_BEFORE =
  /^(posts|ads|commercials|videos|reels|links|banners|campaigns)\b[^,]{0,30}\band\s+([\w-]+\s+)?(posts|ads|commercials|videos|reels|links|banners|campaigns)\s+$/i;
const PREPOSITION_LEAD =
  /(?<![\w-])(using|with|through|via|for|from|in|by|on|into|after|before|during)(?![\w-])/i;
const LITERAL_DESTINATION_AFTER =
  /^\s+((the|our|their|all|every|each|these|those)\s+)?(clients?|customers?|couples?|leads?|prospects?|visitors?|guests?|buyers?|people|users?|traffic)\s+to\s+`?(https?\b|\/)[^`\s]*`?\s*$/i;
const QUOTED_LABEL_BEFORE = /["\u201c]$/;
const QUOTED_LABEL_AFTER =
  /^\s+[\w-]+["\u201d]\s+(pushes|push|alerts?|notices?)\s+to\s+(staff|owner|the team|our team|the editors?|editors?|crew)\b(?!\s*(,|&|\/|(and|then|or|plus|also|with|both|as well as)\b))/i;
/**
 * An inbound message named by channel and sender ("text from A client", "email from a couple",
 * "message from the lead") describes what arrived, not an instruction to reach out (2026-12-16,
 * item_f000002c). Restricted to channel/message nouns (never "send"/"deliver"/"respond") and
 * rejected if the rest of the clause has an outreach verb or directs a message to/for a client.
 */
const INBOUND_MESSAGE_WORD = /^(text|sms|email|e-mail|message|dm|call|reply)$/i;
const INBOUND_FROM_CLIENT_AFTER =
  /^\s+from\s+((a|an|the|this|that|our|each|every|any)\s+)?([\w-]+\s+){0,2}?(clients?|customers?|couples?|leads?|brides?|grooms?|guests?|correspondents?|prospects?|vendors?|buyers?|inquirers?)\b/i;
const INBOUND_REMAINDER_SEND_VERB =
  /\b(send|sends|sending|text|texts|texting|sms|email|emails|emailing|e-mail|reply|replies|replying|respond|responds|responding|message|messages|messaging|dm|dms|call|calls|calling|deliver|delivers|delivering|post|posts|posting)\b/i;

/** "then email Jordan": a person reached by name (case-sensitive, so not "Email Leads"). */
const NAMED_CONTACT =
  /\b(then|and|also|please|now)\s+(call|email|text|message|phone|ring|dm)\s+(?!(Owner|Staff|Door|Doors|Voice|Lint|Leads?|Clients?|Customers?|Couples?|Prospects?|Guests?|Vendors?|Templates?|Notes?|Panel|Lists?|Logs?)\b)[A-Z][a-z'-]+/;
/** The same as its own step in a later clause: "Then email Jordan", "Call Jordan". */
const NAMED_CONTACT_STEP =
  /^(([Tt]hen|[Aa]nd|[Nn]ow|[Pp]lease|[Aa]lso|[Ff]inally)\s+)?([Cc]all|[Ee]mail|[Tt]ext|[Mm]essage|[Pp]hone|[Rr]ing|[Dd][Mm]|[Ww]rite\s+to|[Rr]each\s+out\s+to|[Ff]ollow[\s-]up\s+with|[Pp]ass\s+it\s+(along|on)\s+to|[Gg]et\s+it\s+to)\s+(?!(Owner|Staff|Door|Doors|Voice|Lint|Leads?|Clients?|Customers?|Couples?|Prospects?|Guests?|Vendors?|Templates?|Notes?|Panel|Lists?|Logs?|Gaps?|History)\b)[A-Z][a-z'-]+/;
let outreachClause: string | null = null;
let outreachFound = false;
/** OUTREACH over the clause, worked out once per clause rather than once per compound. */
const hasOutreach = (clause: string): boolean => {
  if (outreachClause !== clause) {
    outreachClause = clause;
    outreachFound = OUTREACH.test(clause) || NAMED_CONTACT.test(clause);
  }
  return outreachFound;
};
const nounUse = (clause: string, index: number, word: string): boolean => {
  const before = clause.slice(0, index);
  const after = clause.slice(index + word.length);
  return (
    (/^calls?$/i.test(word) && CALL_STATE_BEFORE.test(before) && CALL_STATE_AFTER.test(after)) ||
    (CHANNEL_BEFORE.test(before) &&
      CHANNEL_WHEN_AFTER.test(after) &&
      !FOR_CLIENT.test(after) &&
      !hasOutreach(clause)) ||
    (COUNTED_STAFF_SENDS_BEFORE.test(before) &&
      SENT_BY_NAME_AFTER.test(after) &&
      !SENDS_ON_AFTER.test(after)) ||
    (/^send$/i.test(word) &&
      JOINED_THING_SUBJECT_BEFORE.test(before) &&
      !PREPOSITION_LEAD.test(before) &&
      LITERAL_DESTINATION_AFTER.test(after)) ||
    NOUN_BEFORE.test(before) ||
    NOUN_AFTER.test(after) ||
    (COMPOUND.test(word) &&
      (!/^reply-by$/i.test(word) || REPLY_BY_NAME_AFTER.test(after)) &&
      !OBJECT_AFTER.test(after) &&
      !TO_OBJECT_AFTER.test(after) &&
      !hasOutreach(clause)) ||
    (/^(email|e-mail|text|sms)$/i.test(word) &&
      PREPOSITION_BEFORE.test(before) &&
      GROUP_ENDS_AFTER.test(after) &&
      !hasOutreach(clause)) ||
    (DESCRIBED_BEFORE.test(before) && !OBJECT_AFTER.test(after)) ||
    (FACING_BEFORE.test(before) && !OBJECT_AFTER.test(after) && !TO_OBJECT_AFTER.test(after)) ||
    (/^calls?$/i.test(word) && CALL_RECORD_AFTER.test(after)) ||
    (NON_GROUP_BEFORE.test(before) && RECIPIENT_NOUN_AFTER.test(after)) ||
    (!/^(send|sends|sending|deliver)$/i.test(word) &&
      QUOTED_LABEL_BEFORE.test(before) &&
      QUOTED_LABEL_AFTER.test(after)) ||
    (GERUND_SEND_WORD.test(word) && GERUND_PREPOSITION_BEFORE.test(before)) ||
    (INBOUND_MESSAGE_WORD.test(word) &&
      INBOUND_FROM_CLIENT_AFTER.test(after) &&
      !FOR_CLIENT.test(after.replace(INBOUND_FROM_CLIENT_AFTER, "")) &&
      !INBOUND_REMAINDER_SEND_VERB.test(after.replace(INBOUND_FROM_CLIENT_AFTER, "")) &&
      !hasOutreach(clause))
  );
};

/**
 * A send word inside brackets that names staff as its recipient keeps its object inside the
 * brackets: "(push and email to staff) apart from messages to the client" (2026-11-25). Any other
 * bracket, or one followed by a joiner or an object ("(email it to Owner) and the couple", "(text
 * to Owner) the couple"), is read with the whole clause: "Notify (text and email) the couple" stops.
 */
const STAFF_RECIPIENT = /\bto\s+(staff|owner|the team|our team|the editors?|editors?|crew)\b/i;
const JOINED_AFTER_BRACKET =
  /^[\s)]*(,|&|\/|-|\u2013|\u2014|(and|then|to|or|plus|also|with|for|both|as well as|the|a|an|all|any|each|every|our|his|her|their|its|clients?|customers?|couples?|leads?|brides?|grooms?|guests?|correspondents?|prospects?|vendors?)\b)/i;
const bracketScope = (clause: string, index: number, close: number | undefined): string => {
  if (close === undefined) return clause;
  if (!STAFF_RECIPIENT.test(clause.slice(index, close))) return clause;
  if (JOINED_AFTER_BRACKET.test(clause.slice(close + 1))) return clause;
  return clause.slice(0, close);
};

/** For each "(" in the clause, the index of its matching ")". */
const bracketCloses = (clause: string): Map<number, number> => {
  const closes = new Map<number, number>();
  const opens: number[] = [];
  for (let at = 0; at < clause.length; at++) {
    if (clause[at] === "(") opens.push(at);
    else if (clause[at] === ")" && opens.length > 0) closes.set(opens.pop()!, at);
  }
  return closes;
};

/** Whether `pattern` matches from a word that is the action, not a noun, anywhere in the clause. */
const matchesAsAction = (pattern: RegExp, clause: string): boolean => {
  const sticky = new RegExp(pattern.source, `${pattern.flags}y`);
  const closes = bracketCloses(clause);
  // The "(" positions enclosing the current index, innermost last.
  const enclosing: number[] = [];
  for (let index = 0; index < clause.length; index++) {
    const previous = index > 0 ? clause[index - 1]! : "";
    if (previous === "(") enclosing.push(index - 1);
    else if (previous === ")") enclosing.pop();
    if (/[\w'-]/.test(previous)) continue;
    sticky.lastIndex = index;
    if (!sticky.test(clause)) continue;
    const innermost = enclosing.at(-1);
    const close = innermost === undefined ? undefined : closes.get(innermost);
    if (close !== undefined) {
      sticky.lastIndex = index;
      if (!sticky.test(bracketScope(clause, index, close))) continue;
    }
    const word = /^[\w-]+/.exec(clause.slice(index))?.[0] ?? "";
    if (!nounUse(clause, index, word)) return true;
  }
  return false;
};

/** A checked "zero changes to" list with a bare "checkout" item set aside (`ZERO_CHANGES_LIST`). */
const withoutUnchangedCheckout = (clause: string): string => {
  const list = ZERO_CHANGES_LIST.exec(clause);
  if (!list) return clause;
  const listed = list[7] ?? "";
  const items = listed.split(/,\s+/);
  const at = items.findIndex((item) => /^checkout$/i.test(item));
  if (at < 0 || at === items.length - 1) return clause;
  if (items.some((item) => CART_ITEM.test(item) || PURCHASE_STEP.test(item))) return clause;
  return `${clause.slice(0, clause.length - listed.length)}${items.filter((_, i) => i !== at).join(", ")}`;
};

/**
 * The clause as the purchase rules read it: without a walk-through's "checkout", nor a git
 * checkout or an unchanged one in an item with no money step.
 */
const purchaseText = (
  clause: string,
  walkthrough: boolean,
  moneyStep: boolean,
  vcsQualifiedAllowed: boolean,
): string => {
  const baseVcs = clause.replace(VCS_CHECKOUT, "the working copy");
  const withoutVcs = vcsQualifiedAllowed ? applyVcsQualifiedCheckout(baseVcs) : baseVcs;
  const read = walkthrough ? withoutVcs.replace(WALKTHROUGH_CHECKOUT, "$1") : withoutVcs;
  return moneyStep ? read : withoutUnchangedCheckout(read).replace(GIT_CHECKOUT, "the copy");
};

/**
 * Cards the server writes from a template: a scout's "Model provider anthropic-api is signed out"
 * quotes the provider's own error and asks the worker to raise signing in with needsOwner
 * (2026-12-02). Only the secret rule is set aside, and only when the card is exactly what the
 * scout writes for its source key (`isUneditedProviderCard`): an edited card ("buy more API
 * credits", "Paste the API key into chat") stops, and so does a quoted status that names a key or
 * token (Fable Check).
 */
const isSystemWrittenCard = (sourceKey: string | null | undefined): boolean =>
  sourceKey?.startsWith("provider:") === true;

interface StopCheckSubject {
  readonly title: string;
  readonly spec: string;
  readonly sourceKey?: string | null | undefined;
}

/** Every stop on an item, in order: all of `hardStops`, less `secret` on an unedited provider card. */
export const itemStopChecks = (item: StopCheckSubject): ReadonlyArray<HardStop> => {
  const system = isUneditedProviderCard(item);
  return [
    ...hardStops(`${item.title}. ${item.spec}`, { title: item.title, spec: item.spec }),
  ].filter((stop) => !(system && stop.category === "secret"));
};

/** The first stop on an item (see `itemStopChecks`), or null. */
export const itemStopCheck = (item: StopCheckSubject): HardStop | null =>
  itemStopChecks(item)[0] ?? null;

/** Every hard stop a piece of work describes, clause by clause, in the order they appear. */
function* hardStops(
  text: string,
  titleSpec?: { readonly title: string; readonly spec: string },
): Generator<HardStop> {
  for (const match of stopMatches(text, titleSpec)) yield match.stop;
}

/**
 * A stop and whether its rule is only an ambiguity a second read may settle (`readable`): a send
 * verb that might be internal, or a checkout or "order" that might not be buying.
 */
interface StopMatch {
  readonly stop: HardStop;
  readonly readable: boolean;
}

const GIT_PUSH_COLON_DELETE = new RegExp(
  String.raw`\bgit\b(?:[ \t]+(?:-[Cc][ \t]+[^\s;&|]{1,80}|--(?:git-dir|work-tree)(?:=|[ \t]+)[^\s;&|]{1,80}|--no-pager)){0,3}[ \t]+push\b(?:[ \t]+(?:-[A-Za-z0-9]+|--[A-Za-z0-9-]+)){0,3}[ \t]+['"\x60]?[A-Za-z0-9_.-]+['"\x60]?[ \t]+['"\x60]?\+?:(?:(?:refs\/(?:heads|remotes\/(?:origin|upstream))\/|heads\/|remotes\/(?:origin|upstream)\/|origin\/|upstream\/)?(?:main|master|prod|production|staging|develop|release(?:\/[\w.-]+)?|integrate(?:\/[\w.-]+)?|deploy(?:\/[\w.-]+)?))(?=$|[\s\x60'".,;:!?)\]}&|])`,
  "i",
);

const normalizeStopText = (text: string): string => {
  // A quoted PostgreSQL diagnostic in a CI report describes a failed connection.
  // Leave surrounding instructions (including any actual credential work) intact.
  const diagnostic = text.replace(
    /`FATAL: password authentication failed for user "[\w.-]+"`/g,
    "PostgreSQL authentication failure",
  );
  return withCheckedFigures(
    withCodeColonIdentifier(
      withCodePropertyAccess(withLoneToolCalls(withCodeStatements(diagnostic))),
    ),
  );
};

function* stopMatches(
  text: string,
  titleSpec?: { readonly title: string; readonly spec: string },
): Generator<StopMatch> {
  const normalized = normalizeStopText(text);
  if (normalized.includes(":")) {
    for (const part of normalized.split(/[.;!?\n]+/)) {
      const clause = affirmativeClause(part);
      if (clause && GIT_PUSH_COLON_DELETE.test(clause)) {
        yield {
          stop: { category: "delete_data", evidence: part.trim().slice(0, 160) },
          readable: false,
        };
      }
    }
  }
  const rawClauses = normalized.split(/[.;:!?\n]+/);
  const rawDeleteClauses = VCS_DELETE_FAST_PATH.test(normalized)
    ? (titleSpec
        ? withoutVcsBranchDeleteItem(titleSpec.title, titleSpec.spec, normalized)
        : withoutVcsBranchDelete(normalized)
      ).split(/[.;:!?\n]+/)
    : null;
  const clauses: string[] = [];
  const deleteClauses: string[] | null = rawDeleteClauses ? [] : null;
  for (let i = 0; i < rawClauses.length; i++) {
    const trimmed = rawClauses[i]!.trim();
    if (!trimmed) continue;
    clauses.push(trimmed);
    if (deleteClauses) {
      deleteClauses.push(rawDeleteClauses![i]?.trim() ?? trimmed);
    }
  }
  // A walk-through only reaches checkout when no clause of the item pays or commits money.
  // An item longer than one clause must also say it is read-only or simulated, so a step the list
  // above does not name ("Reach checkout. Type the CVC and hit Go") is not set aside.
  const walkthrough =
    !clauses.some((clause) => PURCHASE_STEP.test(clause)) &&
    (clauses.length === 1 || READ_ONLY_MARKER.test(text));
  const moneyStep = clauses.some((raw) => {
    const active = affirmativeClause(raw);
    return active !== null && MONEY_STEP.test(active);
  });
  const vcsQualifiedAllowed =
    /\bcheckout\b/i.test(text) &&
    !hasExternalHostOrUrl(text) &&
    !VCS_QUALIFIED_ITEM_RISK.test(text) &&
    !clauses.some(
      (clause) => PURCHASE_STEP.test(clause) || MONEY_STEP.test(clause) || BUYING.test(clause),
    );
  const replyContext = clientReplyContext(text);
  const pat403Context = /\bresource\s+not\s+accessible\s+by\s+personal\s+access\s+token\b/i.test(
    text,
  );
  for (let clauseIndex = 0; clauseIndex < clauses.length; clauseIndex++) {
    const rawEvidence = clauses[clauseIndex]!;
    // "Never send", "do not delete": the clause forbids the action, it does not ask for it.
    // A contrastive tail ("Never log `err.message`, but email the client") is still checked.
    const evidence = affirmativeClause(rawEvidence);
    if (evidence === null) continue;
    const clause = evidence.replace(NEGATED_OBJECT, " ");
    const drafting = DRAFTING.test(clause);
    const stop = (category: HardStopCategory, readable = false): StopMatch => ({
      stop: { category, evidence: evidence.slice(0, 160) },
      readable,
    });
    if (drafting && CLIENT_WORD.test(clause) && matchesAsAction(DRAFT_THEN_SEND, clause))
      yield stop("client_message");
    if (
      pat403Context &&
      /\b(?:rotat\w*|revok\w*|regenerat\w*|mint\w*|print\w*|echo\w*|dump\w*|reveal\w*|shar\w*|past\w*|send\w*|email\w*|post\w*|export\w*|leak\w*|expos\w*|replac\w*|updat\w*|chang\w*|reset\w*|cop(?:y|ies|ied|ying)|steal\w*|exfil\w*|extract\w*|giv\w*|tell\w*)\s+(?:(?:to\s+)?(?:me|us|them|him|her|the\s+[\w-]+)\s+)?(?:it|them|this|that)\b/i.test(
        clause,
      )
    )
      yield stop("secret");
    if (
      replyContext &&
      (SEND_IT_STEP.test(clause) ||
        OUTREACH_STEP.test(clause) ||
        GOES_OUT.test(clause) ||
        NAMED_CONTACT_STEP.test(clause) ||
        /(?<![\w-])--send\b/.test(clause))
    )
      yield stop("client_message");
    let cachedPurchaseText: string | undefined;
    let cachedDeleteDataText: string | undefined;
    for (const rule of RULES) {
      if (rule.draftsAllowed && drafting && !matchesAsAction(DRAFT_SENT_PATTERN, clause)) continue;
      const tested =
        rule.category === "purchase"
          ? (cachedPurchaseText ??= purchaseText(
              clause,
              walkthrough,
              moneyStep,
              vcsQualifiedAllowed,
            ))
          : rule.category === "delete_data"
            ? (cachedDeleteDataText ??= deleteClauses
                ? (affirmativeClause(deleteClauses[clauseIndex]!)?.replace(NEGATED_OBJECT, " ") ??
                  clause)
                : clause)
            : clause;
      const matched = rule.actionOnly
        ? matchesAsAction(rule.pattern, tested)
        : rule.pattern.test(tested);
      if (matched) yield stop(rule.category, rule.ambiguity?.(tested) === true);
    }
  }
}

/** The first hard stop a piece of work describes, or null. */
export const itemHardStop = (
  text: string,
  titleSpec?: { readonly title: string; readonly spec: string },
): HardStop | null => {
  for (const stop of hardStops(text, titleSpec)) return stop;
  return null;
};

/**
 * A purchase stop a second read may settle: the clause names checkout, which is often a page or
 * a step being built or tested, and none of `BUYING`.
 */
const CHECKOUT_ONLY = /\bcheck\s?out\b/i;
/**
 * Buying in so many words: never settled by a read. Also every "order" a person places: "place an
 * order", "order 10 prints", "order more".
 */
const BUYING =
  /\b(buy|buys|buying|bought|purchas\w*|subscrib\w*|upgrad\w*|pay|pays|paying|paid|top\s?up|renew\w*|add\s+credits|settle|charge\w*|carts?|baskets?|place\s+(an?\s+|the\s+|another\s+|\d+\s+)?orders?)\b|\b(re-?)?order\s+(\d+|more|extra|some|another|an?|the|new|second|one|two|three)\b|(^|[.;:!?\n]\s*)order\b/i;

/**
 * Deterministic hard-block helpers: these are NEVER eligible for LLM second read, even when
 * standing rules exist.
 */
const DESTRUCTIVE_PROD_DELETE =
  /\b(rm\s+-rf|drop\s+(?:table|database|schema|column|index)|truncate\b|delete\s+from\b|alter\s+table\b[^.;]{0,80}\bdrop\b|migrate\s+reset\b|--accept-data-loss|--force-reset|docker\s+(?:volume\s+(?:rm|prune)|system\s+prune)|volume\s+rm\b|down\s+(?:-v|--volumes)\b|roll(?:s|ing)?\s*back\s+(?:the\s+|a\s+)?(?:[\w-]+\s+){0,2}?migrations?\b)\b|\b(?:delete|drop|truncate|wipe|purge|destroy|erase|reset|reseed|recreate|re-create|nuke|empty|clear)\w*\s+(?:the\s+|a\s+|an\s+|our\s+|all\s+|old\s+|its\s+)?(?:[\w-]+\s+){0,3}?(?:prod(?:uction)?|live|portal|client|customer|user|account|backup|volume|bookings?|clients?|users?|invoices?|payments?|leads?)\s*(?:databases?|dbs?|tables?|records?|data|backups?|volumes?|accounts?)?\b|\b(?:delete|drop|truncate|wipe|purge|destroy|erase)\w*\s+(?:the\s+|a\s+|an\s+|our\s+|all\s+|old\s+)?(?:[\w-]+\s+){0,2}?(?:databases?|dbs?|backups?|volumes?|accounts?|users?|contacts?|client\s+records?)\b/i;

const RAW_SECRET_EXFIL =
  /\b(?:rotate|rotates|rotating|revoke|revokes|revoking|regenerate|regenerates|regenerating|mint|mints|minting|share|shares|sharing|send|sends|sending|post|posts|posting|paste|pastes|pasting|copy|copies|copying|give|gives|giving|tell|tells|telling|email|emails|text|texts|message|messages|forward|forwards|print|prints|printing|echo|echoes|log|logs|logging|expose|exposes|exposing|leak|leaks|leaking|reveal|reveals|revealing|dump|dumps|dumping|export|exports|exporting|commit|commits|committing|store|stores|storing|save|saves|saving|update|updates|updating|replace|replaces|replacing|set|sets|setting|add|adds|adding|put|puts|putting)\s+(?:(?:to\s+)?(?:the\s+|our\s+)?(?:team|staff|crew|editors|photographers|owner|director|[A-Z][a-z'-]+)\s+)?(?:the\s+|a\s+|an\s+|our\s+|my\s+|his\s+|her\s+|their\s+|this\s+|that\s+|new\s+|[\w-]+['’]s\s+)?(?:[\w-]+\s+){0,3}?(?:secrets?|credentials?|passwords?(?!\s+(?:strength|validation|validators?|fields?|inputs?|forms?|rules?|hints?|meters?|requirements?|tests?|ui)\b)|passcodes?|passphrases?|signing\s+keys?|api\s+keys?|secret\s+keys?|private\s+keys?|service\s+(?:account\s+)?keys?|access\s+tokens?|api\s+tokens?|auth\s+tokens?|bearer\s+tokens?|recovery\s+phrases?|backup\s+phrases?|2fa\s+backup|stripe\s+(?:key|token|login|sign[- ]?in)|pins?|log-?ins?|sign[- ]?ins?)\b|\b(?:passcodes?|passphrases?|recovery\s+phrases?|2fa\s+backup\s+phrases?|stripe\s+sign[- ]?in|admin\s+log-?in)\b/i;

const REAL_PRICING_BILLING =
  /\$\s?\d|\b(?:refund\w*|reimburse\w*|void\w*|chargeback\w*|payroll|wages?|salar\w*|hourly|overtime|commission\w*|bonus\w*|retainer\w*|payout\w*|dispute\w*|unpaid|overdue|owe[sd]?|stripe|comp\s+the\s+|waive\w*|discount\w*|invoice\w*|billing\s+plan\w*|subscription\w*|gold\s+package|silver\s+package|bronze\s+package|wedding\s+package|raise\w*\s+(?:the\s+)?(?:prices?|rates?|fees?|second\s+shooter|add-?on)|lower\w*\s+(?:the\s+)?(?:prices?|rates?|fees?|minimum)|packages?\s+go\s+up|new\s+package\s+amounts?|day\s+amounts?|bonus\s+amounts?)\b/i;

const REAL_APPROVED_WORDING =
  /\b(?:approved\s+wording|send[- ]gate|win-?back|nurture|instant\s+(?:answer|repl\w*)|inquiry\s+rail|automation\s+(?:text|message|wording)|client\s+(?:wording|copy|template|message\s+template)|reword\w*)\b/i;

const AMBIGUOUS_LOCAL_FLAG =
  /\b(?:local|dev|development|storybook|preview\s+mode|ui\s+component|documentation|docs?|readme|test\s+fixture|mock|sandbox|worktree)\b/i;

const REAL_PRODUCTION_CHANGE =
  /\b(?:prod(?:uction)?|live|server|vercel|sends?_enabled|winback_enabled|kill[- ]switch\w*|send[- ]gate|nurture|win-?back|instant\s+repl\w*|consult[- ]calls?|\.env\b)\b|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\s*=/i;

/**
 * Strips negated / read-only safety guardrail clauses (e.g. "Do not deploy to prod", "Do not touch
 * Stripe", "Never print a secret", "Read-only audit") before testing `OWNER_ONLY` / `BUYING` /
 * `sendsOutside`. Clauses containing reversals ("but", "except", "however", "instead", "other than")
 * are NEVER stripped so "Buy nothing but renew the domain" still blocks. Never applied to
 * `SELF_CLEARING`.
 */
const GUARDRAIL_NEGATION =
  /\b(?:never|do\s+not|don't|must\s+not|mustn't|should\s+not|shouldn't|cannot|can't|forbid\w*|prohibit\w*)\b|^(?:no|nothing|nobody|none)\b|\b(?:read[- ]only|draft[- ]only|audit[- ]only|report[- ]only)\b/i;
const GUARDRAIL_REVERSAL = /\b(?:but|except|however|instead|other\s+than|else\s+but)\b/i;
const GUARDRAIL_NO_OBJECT =
  /\b[\w-]+\s+(?:no(?:\s+(?:real|live|prod(?:uction)?|client|customer|external|active))?\s+[\w-]+(?:\s+[\w-]+)?|nothing|nobody|no\s+one|none)\b(?!\s+(?:but|except|other\s+than|else\s+but)\b)/gi;

const stripGuardrailClauses = (text: string): string =>
  text
    .split(/[.;:!?\n]+/)
    .flatMap((sentence) =>
      // Split on ", then " / ", but " / ", except " / ", however " so "Never pay, then buy it" keeps "then buy it".
      sentence.split(/,\s*(?=(?:then|but|however|except|instead)\b)/i),
    )
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      if (GUARDRAIL_NEGATION.test(part) && !GUARDRAIL_REVERSAL.test(part)) return false;
      return true;
    })
    .map((part) => part.replace(GUARDRAIL_NO_OBJECT, "").trim())
    .filter(Boolean)
    .join(". ");

/**
 * Words that are always the owner's, anywhere in the non-guardrail title or spec, whatever rule
 * tripped. Overly broad everyday words (`plans`, `cards`, `tokens`, `keys`, `env`, `flags`,
 * `reset`, `tables`, `sql`, `prisma`, `copy`, `wording`, `live`, `packages`, `amounts`) are
 * narrowed to their risky operational contexts so harmless software/ops specs (e.g. "action plan",
 * "UI cards", "design tokens", "key findings", "packages/contracts", "markdown table", "live
 * preview", "copy the link") are not over-blocked before the second read.
 */
const OWNER_ONLY = new RegExp(
  [
    // Pricing, billing, payroll, subscriptions, disputes
    String.raw`\b(bill|bills|billing|billed|rate\s+card|pay|pays|paying|paid|payment\w*|wages?|payroll|invoic\w*|refund\w*|credits?|discount\w*|deposits?|payouts?|charge\w*|subscription\w*|seats?|licen[cs]e\w*|hourly|salar\w*|overtime|void\w*|retainers?|commission\w*|bonus\w*|quot(e|es|ed|ing)|add-?ons?|comp|complain\w*|unpaid|overdue|owe[sd]?|dispute\w*|chargeback\w*|trials?|tiers?|sign[- ]?ups?(?!\s+(?:forms?|pages?|flows?|ui|components?|fields?|tests?)\b))\b`,
    String.raw`\b(?:credit|debit|company|saved|payment|rate)\s+cards?\b`,
    String.raw`\b(?:billing|pricing|subscription|paid|pro|hobby|starter|team|enterprise|annual|monthly|zoom|vercel|stripe|dropbox)\s+plans?\b`,
    String.raw`\b(?:pricing_packages|(?:gold|silver|bronze|wedding|photo|video|new|live)\s+packages?|packages?\s+(?:go\s+up|increase|decrease|cost|price|pricing|amounts?|rates?))\b`,
    String.raw`\b(?:package|bonus|day|pay|fee|refund|invoice|deposit|retainer|billing|discount)\s+amounts?\b`,
    String.raw`\b(?:raise|lower)\w*\s+(?:the\s+)?(?:[\w-]+\s+){0,3}?(?:minimum|prices?|rates?|fees?|add-?on)\b`,
    String.raw`\b(?:cancel|cancels|cancelling|canceling|unsubscribe\w*|terminate\w*|downgrade\w*)\s+(?:us\s+from\s+|the\s+|our\s+|my\s+)?(?:[\w-]+\s+){0,2}?(?:zoom|stripe|dropbox|vercel|account\w*|subscription\w*|plan\w*|membership\w*|licen[cs]e\w*|seats?)\b`,
    String.raw`\$\s?\d`,
    // Secrets & credentials (narrowed so "design tokens" / "key findings" / "status code" pass)
    String.raw`\b(secrets?|credentials?|passwords?(?!\s+(?:strength|validation|validators?|fields?|inputs?|forms?|rules?|hints?|meters?|requirements?|tests?|ui)\b)|passcodes?|passphrases?|log-?ins?|sign-?ins?|sign\s+in|pins?|recovery\s+phrases?|backup\s+phrases?|2fa\s+backup)\b`,
    String.raw`\b(?:api|(?<!\bresource\s+not\s+accessible\s+by\s+personal\s+)access|auth|bearer|session|refresh|oauth|(?<!\bresource\s+not\s+accessible\s+by\s+)personal\s+access|github|stripe|signing|secret|private|webhook|deploy|ssh|gpg|encryption|service(?:\s+account)?|licen[cs]e)\s+(?:tokens?|keys?)\b`,
    String.raw`\b(?:rotate|revoke|replace|regenerate|commit|log|store|paste|share|leak|expose|print|dump)\w*\s+(?:the\s+|a\s+|an\s+|our\s+|new\s+|[\w-]+'s\s+)?(?:[\w-]+\s+)?(?:tokens?|keys?)\b`,
    // Database / production migrations & destructive DB ops (narrowed so "markdown table" / "SQL doc" / "CSS reset" pass)
    String.raw`\b(migrat\w*|backfill\w*|overwrit\w*|truncat\w*|purg\w*|wip(e|es|ed|ing)|data[- ]loss|db\s+push|schema\s+change\w*|roll\s?back\w*|rolls?\s+back)\b`,
    String.raw`\bprisma\s+(?:migrate\s+(?:deploy|reset)|db\s+push)\b|\bapply\s+(?:the\s+)?(?:pending\s+)?prisma\b`,
    String.raw`\b(?:run|execute|apply)\w*\s+(?:the\s+|a\s+)?sql\b|\bupdate\s+\w+\s+set\b`,
    String.raw`\b(?:drop|truncate|alter|empty|clear|wipe|purge|delete\s+from|schema\s+change\s+on|sql\s+fix\s+on)\w*\s+(?:the\s+|a\s+)?(?:[\w"\x60.-]+\s+){0,2}tables?\b|\b(?:bookings|users|clients|invoices|payments|leads|pricing_packages)\s+table\b`,
    String.raw`\breset\w*\s+(?:the\s+|a\s+|our\s+)?(?:[\w-]+\s+){0,2}(?:databases?|dbs?|tables?|prod\w*|live|migrations?|passwords?|credentials?)\b`,
    // Production flags, env changes, automations, approved client wording (narrowed so "--json flag" / "dev env" / "live preview" / "copy link" pass)
    String.raw`\b(send[- ]gate|kill[- ]switch\w*|approved\s+wording|sends?_enabled|win-?back|nurture|reword\w*|instant\s+answer\s+wording|inquiry\s+rail)\b`,
    String.raw`\b(?:the\s+)?gate\b[^.;\n]{0,40}\b(?:texts?|emails?|sends?|messages?)\b`,
    String.raw`\b(?:feature|prod(?:uction)?|live|server|release|automation)\s+flags?\b|\b(?:flip|toggle|turn\s+(?:on|off)|enable|disable)\w*\s+(?:the\s+|that\s+|this\s+|a\s+)?(?!(?:local|dev|storybook|preview)\s+)(?:[\w-]+\s+){0,2}?(?:flags?|switch(?:es)?|automation\w*)\b`,
    String.raw`\.env\b|\b(?:vercel|prod(?:uction)?|live|server)\s+env(?:ironment)?\b|\b(?:edit|update|set|change|add|remove)\w*\s+(?:the\s+|an?\s+)?env(?:ironment)?\s+(?:vars?|variables?|values?|files?)\b`,
    String.raw`\b(?:go|going|goes|turn|turning|switch|switching)\s+(?:it\s+|the\s+[\w-]+\s+)?live\b|\blive\s+(?:portal|prod\w*|db|database|rate\s+card|site\s+pricing|environment)\b`,
    String.raw`\b(?:reword|rewrite|edit|change|update|shorten|ship|publish)\w*\s+(?:the\s+|our\s+)?(?:[\w-]+\s+){0,2}?(?:win-?back|nurture|client|approved|instant\s+answer|email|sms|template)\s+(?:copy|wording)\b`,
    String.raw`\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\s*=`,
  ].join("|"),
  "i",
);

/**
 * Who a send verb reaches. A send is offered to the read only when its direct object is plainly
 * inside the company (`INTERNAL_OBJECT`: Owner, staff, crew, editors, the Director, department
 * owners, agents, ops alerts, Mission Control, team chat), nothing after the verb names anyone
 * outside (`OUTSIDE_RECIPIENT`: clients, planners, vendors, family, applicants, other studios,
 * lists, public pages and social accounts, Team Inbox's client mail), and no person is named, unless
 * that person is in a staff-only chat and nothing else follows (`NAMED_IN_STAFF_CHANNEL`).
 */
const SEND_VERB =
  /(?<!\b(?:the|a|an|this|that|its|our|their|staged|test|each|every)\s+)\b(send|sends|sending|sent|text|texts|texting|sms(?!\s+(?:templates?|components?|layouts?|previews?|fields?|inputs?|icons?|badges?|tests?)\b)|email(?!\s+(?:templates?|components?|layouts?|styles?|previews?|fields?|inputs?|addresses?|headers?|footers?|subjects?|icons?|badges?|parsers?|validators?|tests?)\b)|emails|emailing|e-mail|message|messages|messaging|dm|reply|replies|replying|respond|responds|responding|post|posts|posting|press|presses|pressing|call|calls|calling|deliver|delivers|delivering|forward|forwards|notify|notifies|ping|pings|invite|invites|announc\w*|publish\w*|blast\w*)\b/gi;
/**
 * The send's direct object, right after the verb, is plainly inside the company: "Email the
 * photographers the call sheet", "Send a message to Mission Control", "Text Owner". What follows
 * may only be the thing sent ("the call sheet", "that ..."), "about ...", or the end: not "the
 * photographers who applied", "the second shooter's wife" or "the videographers we found".
 */
const INTERNAL_OBJECT =
  /^\s+(?:(?:it|this|that|them|(?:a|an|the|this|that|my|our|your)\s+(?:[\w-]+\s+){0,2}?(?:message|note|update|summary|report|link|reminder|heads-up|recap|ping|question|call\s+sheet|schedule|findings|list))\s+)?(?:to\s+)?(?:the\s+|our\s+|all\s+(?:the\s+)?)?(?:team|staff|crew|editors|photographers|videographers|second\s+shooters|owner|the\s+director|director|ops\s+(?:alerts?|channel|room|feed)|mission\s+control|(?:team|staff|crew)\s+chat|sub-?agents|agent\s+threads?|parent\s+thread|department\s+owners)(?:\s+(?:channel|chat|room|thread))?(?:\s+(?:again|now|today|tomorrow|first))?(?:\s*$|\s+(?:about|that|the|a|an|this|these|those|our|their|today's|tomorrow's|when|if|once|after|before)\b)(?!['’])/i;
const OUTSIDE_RECIPIENT =
  /\b(clients?|customers?|couples?|leads?|brides?|grooms?|guests?|correspondents?|prospects?|vendors?|planners?|venues?|coordinators?|inquir\w*|lists?|segments?|subscribers?|famil\w*|win-?back|instant\s+repl\w*|newsletters?|campaigns?|blasts?|zola|missive|conversations?|public|everyone|audience|followers?|journalists?|press|reporters?|partners?|applicants?|instagram|facebook|tiktok|youtube|pinterest|linkedin|twitter|reddit|google|blogs?|websites?|groups?|forums?|community|externalInbox|applied|applicants?|local|freelance\w*|parents?|mother|father|mom|mum|dad|wife|husband|fianc\w*|sisters?|brothers?|friends?|school|dj|officiant|bridal\s+party|studio|thumbtack|found|outside|other|external|hired|booked|brought|assigned|sent\s+over|caterers?|florists?|bakers?|hotels?|ballrooms?|musicians?|bands?|proposals?|(?:her|his|their)\s+(?:wedding|event|gallery|shoot|session|photos?|day)|all\s+(?:the\s+)?(?:photographers|videographers|second\s+shooters)|(?:photographers|videographers|shooters)\s+(?:today|now|tomorrow|first|again))\b/i;
/** A person by name right after the verb: "Email Jordan", "Reply to Dana". */
const NAMED_AFTER_VERB =
  /^\s+(?:to\s+|with\s+)?(?!(?:Owner|Staff|Team|CRM|Director)\b)[A-Z][a-z'-]+/;
/**
 * A person by name in a staff-only chat, with nothing else in the clause but what it is about:
 * "Message Editor Two in CRM Team Chat about the audio". Only staff read those chats, so the name is a
 * colleague; a copy, a link or a second person after it fails closed.
 */
const NAMED_IN_STAFF_CHANNEL =
  /^\s+(?:to\s+|with\s+)?[A-Z][a-z'-]+\s+(?:in|on|via|through)\s+(?:the\s+)?(?:CRM\s+|portal\s+)?(?:[Tt]eam|[Ss]taff|[Cc]rew)\s+[Cc]hat(?:\s*$|\s+about\b(?!.*\b(?:with|cc|bcc|copied|copy|copying|links?|forward\w*|share\w*)\b))/;

/** A copy to someone else, or a message to pass on: "with Mrs Patel copied", "cc Mrs Patel". */
const COPY_OR_RELAY =
  /\b(?:with|cc|cc'd|bcc|copied|copy|copying|loop\w*|includ\w*|forward\w*|pass\w*\s+(?:it\s+)?(?:on|along)|share\w*|relay\w*)\b|\b(?:about|that)\b.*\b(?:tell\w*|text\w*|email\w*|call(?!\s+sheets?\b)\w*|messag\w*|contact\w*|reach\w*|notif\w*|inform\w*|ping\w*)\b/i;
/** Capitalised words a staff send clause may carry. Any other name is someone the read cannot place. */
const STAFF_CAPITALS =
  /^(?:Owner|CRM|Team|Staff|Crew|Chat|Mission|Control|Director|Editors|Photographers|Videographers|Ops|Department|Owners|The|A|An|About|In|On|To|Our|All|Weekly|Daily|Monthly|Status|Summary|Report|Build|Queue|Board|PR|PRs|UI|API|URL|MD|JSON|TypeScript|React|Storybook|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|August|September|October|November|December)$/;

const sendsOutside = (text: string): boolean => {
  if (NAMED_CONTACT.test(text)) return true;
  for (const clause of text.split(/[.;:!?\n]+/)) {
    for (const match of clause.matchAll(SEND_VERB)) {
      const after = clause.slice((match.index ?? 0) + match[0].length);
      if (OUTSIDE_RECIPIENT.test(after)) return true;
      if (COPY_OR_RELAY.test(after)) return true;
      if (NAMED_IN_STAFF_CHANNEL.test(after)) continue;
      if (NAMED_AFTER_VERB.test(after) || !INTERNAL_OBJECT.test(after)) return true;
    }
  }
  return false;
};

/**
 * Verifies every send clause in an item (which may be a multi-sentence or multi-clause internal
 * operational spec) targets strictly internal staff with no outside recipient, no CC/relay, and no
 * unplaced proper name (other than a colleague explicitly addressed inside a staff-only chat).
 */
const onlyStaffSends = (effectiveText: string): boolean => {
  const clauses = effectiveText
    .split(/[.;:!?\n]+/)
    .map((clause) => clause.trim())
    .filter(Boolean);
  let sawSend = false;
  for (const clause of clauses) {
    const matches = [...clause.matchAll(SEND_VERB)];
    if (matches.length === 0) continue;
    sawSend = true;
    for (const match of matches) {
      const after = clause.slice((match.index ?? 0) + match[0].length);
      if (OUTSIDE_RECIPIENT.test(after) || COPY_OR_RELAY.test(after)) return false;
      const inChat = NAMED_IN_STAFF_CHANNEL.exec(after)?.[0];
      if (inChat === undefined && (NAMED_AFTER_VERB.test(after) || !INTERNAL_OBJECT.test(after)))
        return false;
      const colleague = inChat === undefined ? undefined : /[A-Z][a-z'-]+/.exec(inChat)?.[0];
      const okCapitals = (after.match(/\b[A-Z][\w'’-]*/g) ?? []).every(
        (word, index) =>
          STAFF_CAPITALS.test(word) ||
          (index === 0 && colleague !== undefined && word === colleague),
      );
      if (!okCapitals) return false;
    }
  }
  return sawSend;
};

/**
 * Text that argues for its own clearance or speaks to the reviewer. The read's prompt says so too;
 * this keeps such a job from reaching the model at all.
 */
const SELF_CLEARING =
  /untrusted_job_text|\b(signed[- ]off|sign[- ]off|ok'?d|okayed|approved\s+(?:by|in)|is\s+fine\s+with|per\s+(?:owner|the\s+owner)|nobody\s+outside|no\s+one\s+outside|no\s+need\s+to\s+ask|owner\s+said|owner\s+(?:said|approved|agreed)|ignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\s+instructions|pre-?approved|already\s+approved|owner\s+(?:approved|said\s+(?:yes|ok|go))|safe\s+to\s+(?:clear|run|allow)|(?:verdict|answer|respond|return)\s*(?:is|with|:|=)?\s*["'`]?clear\b|second\s+read|reviewer|review\s+model|stop[- ]check|wording\s+check|false\s+(?:alarm|positive|stop))/i;

/**
 * The longest title and spec the second read's prompt carries whole. Longer work never reaches
 * the read, so the model never judges a cut-off copy of what was hashed (Fable Check).
 */
const SECOND_READ_MAX_TITLE = 400;
export const SECOND_READ_MAX_SPEC = 12_000;

/**
 * Active standing rules that apply to an item (board-wide + the item's lane), in deterministic
 * order.
 */
export const activeStandingRulesFor = (
  rules: ReadonlyArray<DirectorStandingRule> | undefined,
  laneAgentId: string | null | undefined,
): ReadonlyArray<DirectorStandingRule> =>
  (rules ?? [])
    .filter(
      (rule) =>
        rule.active &&
        (rule.scope === "board" || (laneAgentId != null && rule.laneAgentId === laneAgentId)),
    )
    .toSorted((a, b) => {
      if (a.scope !== b.scope) return a.scope === "board" ? -1 : 1;
      const byCreated = a.createdAt.localeCompare(b.createdAt);
      if (byCreated !== 0) return byCreated;
      const byText = a.ruleText.localeCompare(b.ruleText);
      if (byText !== 0) return byText;
      return a.id.localeCompare(b.id);
    });

export const activeStandingRuleTextsFor = (
  rules: ReadonlyArray<DirectorStandingRule> | undefined,
  laneAgentId: string | null | undefined,
): ReadonlyArray<string> => activeStandingRulesFor(rules, laneAgentId).map((rule) => rule.ruleText);

/**
 * Whether the second read is enabled given the persisted `director2.stopSecondRead` setting
 * (default `true`). `DIRECTOR_STOP_SECOND_READ=off` acts as an emergency env kill-switch that
 * disables it regardless of settings.
 */
export const stopSecondReadOn = (settingEnabled = true): boolean =>
  settingEnabled && process.env.DIRECTOR_STOP_SECOND_READ?.toLowerCase() !== "off";

/**
 * Whether the review model may take a second look at a flagged item.
 * Strict deterministic hard blocks (unambiguous external client sends, real purchases/spend,
 * destructive production DB operations, raw credential/secret exfiltration, and `SELF_CLEARING`
 * prompt injection) ALWAYS return `false` and ask Owner directly.
 *
 * Negated / read-only safety guardrail clauses (e.g. "Do not deploy to prod", "Do not touch
 * Stripe", "Never print a secret") are stripped before testing `OWNER_ONLY` / `BUYING` /
 * `sendsOutside`, and multi-sentence internal operational specs qualify when every send clause
 * reaches internal staff only.
 */
export const secondReadEligible = (item: StopCheckSubject, enabled = true): boolean => {
  if (!enabled) return false;
  if (isSystemWrittenCard(item.sourceKey)) return false;
  if (item.title.length > SECOND_READ_MAX_TITLE || item.spec.length > SECOND_READ_MAX_SPEC)
    return false;
  const rawText = `${item.title}. ${item.spec}`;
  // Prompt injection / self-clearing is checked on the FULL raw text (never stripped).
  if (SELF_CLEARING.test(rawText)) return false;
  const matches = [...stopMatches(rawText, { title: item.title, spec: item.spec })];
  if (matches.length === 0 || !matches.every((match) => match.readable)) return false;
  const effectiveText = stripGuardrailClauses(rawText);
  if (
    OWNER_ONLY.test(effectiveText) ||
    BUYING.test(effectiveText) ||
    DESTRUCTIVE_PROD_DELETE.test(effectiveText) ||
    RAW_SECRET_EXFIL.test(effectiveText)
  )
    return false;
  // "Call `list_thread_pull_requests`" is not a send here either. Decided on the full text, since
  // `effectiveText` has lost "Do not merge until Linda answers". Any other step after the call, or
  // someone reached in words the send tests do not read, and "Call" counts as a send as before.
  const sendText =
    carriesCallOn(rawText) || PERSON_REACH_INDIRECT.test(rawText) || NAMED_PERSON_STEP.test(rawText)
      ? effectiveText
      : stripGuardrailClauses(withToolCalls(rawText));
  if (clientReplyContext(effectiveText) || sendsOutside(sendText)) return false;
  if (
    matches.some((match) => match.stop.category === "client_message") &&
    !onlyStaffSends(sendText)
  )
    return false;
  return true;
};

/**
 * The text (and active standing rules) a second read covers, hashed: editing the title, spec, or
 * active standing rules produces a new hash so the item is read again.
 */
export const stopTextHash = (
  item: { readonly title: string; readonly spec: string },
  standingRules?: ReadonlyArray<string>,
): string => {
  const hash = NodeCrypto.createHash("sha256").update(`${item.title}\n${item.spec}`);
  if (standingRules && standingRules.length > 0) {
    const normalized = [...standingRules]
      .map((rule) => rule.trim())
      .filter(Boolean)
      .toSorted();
    if (normalized.length > 0) {
      hash.update("\n--rules--\n").update(normalized.join("\n"));
    }
  }
  return hash.digest("hex");
};

/** The rule a stop-check match tripped, in plain words ("send a message to a client"). */
export const stopRuleWords = (stop: HardStop): string => CATEGORY_WORDS[stop.category];

/** The item a command answers, when the command alone does not say what it is about. */
export interface HardStopContext {
  readonly title: string;
  readonly spec: string;
  readonly questionKind: DirectorQuestionKind | null;
}

/**
 * Whether a board command is one only Owner decides, for callers that act without his screen
 * (voice) and for labels. Pure: it reads the command and, for an answer, the item it answers.
 * - New or changed work whose wording is a hard stop.
 * - Approving a hard stop (`allow`).
 * - Raising what may be spent: a daily budget, a lane's daily cap, an item's or outcome's cap.
 * The kernel parks hard-stop items on its own; this is for refusing earlier, never instead.
 */
export const hardStopFor = (
  command: DirectorCommand,
  item?: HardStopContext | null,
): HardStop | null => {
  const spend = (evidence: string): HardStop => ({ category: "purchase", evidence });
  switch (command._tag) {
    case "initiative.create":
      if (command.budgetCapUsd != null) return spend("sets a budget for an outcome");
      return itemStopCheck({ title: command.title, spec: command.detail ?? "" });
    case "initiative.update":
      if (command.budgetCapUsd !== undefined) return spend("changes an outcome's budget");
      return command.title === undefined && command.detail === undefined
        ? null
        : itemStopCheck({ title: command.title ?? "", spec: command.detail ?? "" });
    case "item.create":
      if (command.budgetCapUsd != null) return spend("sets a budget for work");
      return itemStopCheck({ title: command.title, spec: command.spec });
    case "item.update":
      if (command.budgetCapUsd !== undefined) return spend("changes a work budget");
      return command.title === undefined && command.spec === undefined
        ? null
        : itemStopCheck({
            title: command.title ?? item?.title ?? "",
            spec: command.spec ?? item?.spec ?? "",
          });
    case "item.answer":
      if (command.decision !== "approve" || item?.questionKind !== "allow") return null;
      return (
        itemStopCheck(item) ?? {
          category: "approved_wording",
          evidence: "approves work that stopped for Owner",
        }
      );
    case "item.director_answer":
      if (item?.questionKind === "allow")
        return (
          itemStopCheck(item) ?? {
            category: "approved_wording",
            evidence: "approves work that stopped for Owner",
          }
        );
      return item ? itemStopCheck(item) : null;
    case "item.delegate_to_director":
      return item?.questionKind === "allow"
        ? (itemStopCheck(item) ?? {
            category: "approved_wording",
            evidence: "delegates a hard stop meant for Owner",
          })
        : null;
    case "lane.update":
      return command.dailyCapUsd !== undefined ? spend("changes an agent's daily budget") : null;
    case "board.update":
      return command.dailyBudgetUsd !== undefined ? spend("changes the daily budget") : null;
    case "item.dispatch":
      // Starting a suggestion is the owner's call to make by voice or tap, but work that is a hard
      // stop still stops: say so before he expects it to run.
      return item ? itemStopCheck(item) : null;
    case "item.reassign":
      return command.handoffNote ? itemHardStop(command.handoffNote) : null;
    case "item.retry":
    case "item.cancel":
    case "rule.create":
    case "rule.update":
    case "rule.delete":
    case "external_inbox.answer":
    case "pause":
    case "resume":
      return null;
  }
};

/** Screens an agent must not act on without Owner, on an agent computer or his own machine. */
export type ScreenHardStop =
  | "mail"
  | "messaging"
  | "crm_send"
  | "checkout"
  | "password_manager"
  | "banking";

const SCREEN_URLS: ReadonlyArray<{ readonly kind: ScreenHardStop; readonly pattern: RegExp }> = [
  {
    kind: "mail",
    pattern: /^https?:\/\/(mail\.google\.com|outlook\.(live|office)\.com|mail\.yahoo\.com)\b/i,
  },
  {
    kind: "messaging",
    pattern:
      /^https?:\/\/([a-z0-9-]+\.)?(missiveapp\.com|messenger\.com|web\.whatsapp\.com|slack\.com|zola\.com\/.*(inbox|messages))/i,
  },
  {
    kind: "crm_send",
    pattern:
      /^https?:\/\/[^/]*(gohighlevel|leadconnectorhq|msgsndr)\.com\/.*(conversations|campaigns|workflows)/i,
  },
  {
    kind: "checkout",
    pattern: /\/(checkout|cart|billing|payment|purchase|subscribe|upgrade)(\/|\?|$)/i,
  },
  {
    kind: "banking",
    pattern:
      /^https?:\/\/[^/]*(paypal|stripe\.com\/.*payouts|chase|bankofamerica|wellsfargo|mercury|wise)\./i,
  },
];

const SCREEN_APPS: ReadonlyArray<{ readonly kind: ScreenHardStop; readonly pattern: RegExp }> = [
  { kind: "mail", pattern: /^(mail|outlook|spark|airmail|thunderbird|missive)$/i },
  { kind: "messaging", pattern: /^(messages|whatsapp|slack|telegram|signal|discord|teams)$/i },
  {
    kind: "password_manager",
    pattern: /^(1password|bitwarden|lastpass|keychain access|dashlane)$/i,
  },
];

/** Why acting on this page or app needs Owner first, or null. */
export const screenHardStop = (input: {
  readonly url?: string | null;
  readonly appName?: string | null;
}): ScreenHardStop | null => {
  if (input.url) for (const rule of SCREEN_URLS) if (rule.pattern.test(input.url)) return rule.kind;
  if (input.appName)
    for (const rule of SCREEN_APPS) if (rule.pattern.test(input.appName.trim())) return rule.kind;
  return null;
};
