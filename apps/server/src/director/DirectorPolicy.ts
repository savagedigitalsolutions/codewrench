import * as NodeCrypto from "node:crypto";

import type {
  DirectorCommand,
  DirectorQuestionKind,
  DirectorStandingRule,
} from "@t3tools/contracts";

import { isUneditedProviderCard } from "./ScoutProviderCard.ts";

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
    // quoted when diagnosing endpoint permissions (2026-12-06 item_132f42ca) is also set aside;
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
    ambiguity: (clause) => !DESTRUCTIVE_PROD_DELETE.test(clause),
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
const withCodeStatements = (text: string): string =>
  NAMED_CONTACT.test(text) ||
  text
    .split(/[.;:!?\n]+/)
    .some(
      (clause) =>
        NAMED_CONTACT_STEP.test(clause.trim()) ||
        PERSON_REACH.test(clause.replace(/^\s*call\b/i, "")) ||
        (CLIENT_WORD.test(clause) && REACH_CLIENT_VERB.test(clause.replace(/^\s*call\b/i, ""))),
    )
    ? text
    : text.replace(CODE_STATEMENT_CALL, (word, code: string) =>
        [...code.matchAll(CALLED_NAME)].every((name) => RECORD_CALL.test(name[1] ?? "")) &&
        /^await\s+clientRuns\.track\(/.test(code) &&
        !/https?:|\/api\/|cron|hook|live|send|mail|sms|text|winback|nurture|&&|\|\||\[/i.test(code)
          ? "run"
          : word,
      );

/**
 * Pure backticked code property accesses like `(e as Error).message`, `err.message`,
 * `user?.email` or `row.text`: not a sentence boundary before a send verb (2026-12-06 false
 * alarm on item_e22963fa, where `.split(/[.;:!?\n]+/)` sliced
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
const SEND_PROPERTY = /\??\.(message|email|text|sms|dm|call|reply|respond)\b/gi;
const withCodePropertyAccess = (text: string): string =>
  text.replace(CODE_PROPERTY_ACCESS, (expr) => expr.replace(SEND_PROPERTY, " _$1"));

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
 * without sending to the client", 2026-11-27 item_0607aabc). Any real send verb elsewhere in the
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
    (GERUND_SEND_WORD.test(word) && GERUND_PREPOSITION_BEFORE.test(before))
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
const purchaseText = (clause: string, walkthrough: boolean, moneyStep: boolean): string => {
  const read = walkthrough ? clause.replace(WALKTHROUGH_CHECKOUT, "$1") : clause;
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
  return [...hardStops(`${item.title}. ${item.spec}`)].filter(
    (stop) => !(system && stop.category === "secret"),
  );
};

/** The first stop on an item (see `itemStopChecks`), or null. */
export const itemStopCheck = (item: StopCheckSubject): HardStop | null =>
  itemStopChecks(item)[0] ?? null;

/** Every hard stop a piece of work describes, clause by clause, in the order they appear. */
function* hardStops(text: string): Generator<HardStop> {
  for (const match of stopMatches(text)) yield match.stop;
}

/**
 * A stop and whether its rule is only an ambiguity a second read may settle (`readable`): a send
 * verb that might be internal, or a checkout or "order" that might not be buying.
 */
interface StopMatch {
  readonly stop: HardStop;
  readonly readable: boolean;
}

function* stopMatches(text: string): Generator<StopMatch> {
  const clauses = withCheckedFigures(withCodePropertyAccess(withCodeStatements(text)))
    .split(/[.;:!?\n]+/)
    .map((clause) => clause.trim())
    .filter(Boolean);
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
  const replyContext = clientReplyContext(text);
  const pat403Context = /\bresource\s+not\s+accessible\s+by\s+personal\s+access\s+token\b/i.test(
    text,
  );
  for (const rawEvidence of clauses) {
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
    for (const rule of RULES) {
      if (rule.draftsAllowed && drafting && !matchesAsAction(DRAFT_SENT_PATTERN, clause)) continue;
      const tested =
        rule.category === "purchase" ? purchaseText(clause, walkthrough, moneyStep) : clause;
      const matched = rule.actionOnly
        ? matchesAsAction(rule.pattern, tested)
        : rule.pattern.test(tested);
      if (matched) yield stop(rule.category, rule.ambiguity?.(tested) === true);
    }
  }
}

/** The first hard stop a piece of work describes, or null. */
export const itemHardStop = (text: string): HardStop | null => {
  for (const stop of hardStops(text)) return stop;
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
  const matches = [...stopMatches(rawText)];
  if (matches.length === 0 || !matches.every((match) => match.readable)) return false;
  const effectiveText = stripGuardrailClauses(rawText);
  if (
    OWNER_ONLY.test(effectiveText) ||
    BUYING.test(effectiveText) ||
    DESTRUCTIVE_PROD_DELETE.test(effectiveText) ||
    RAW_SECRET_EXFIL.test(effectiveText)
  )
    return false;
  if (clientReplyContext(effectiveText) || sendsOutside(effectiveText)) return false;
  if (
    matches.some((match) => match.stop.category === "client_message") &&
    !onlyStaffSends(effectiveText)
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
      return itemHardStop(`${command.title}. ${command.detail ?? ""}`);
    case "initiative.update":
      if (command.budgetCapUsd !== undefined) return spend("changes an outcome's budget");
      return command.title === undefined && command.detail === undefined
        ? null
        : itemHardStop(`${command.title ?? ""}. ${command.detail ?? ""}`);
    case "item.create":
      if (command.budgetCapUsd != null) return spend("sets a budget for work");
      return itemHardStop(`${command.title}. ${command.spec}`);
    case "item.update":
      if (command.budgetCapUsd !== undefined) return spend("changes a work budget");
      return command.title === undefined && command.spec === undefined
        ? null
        : itemHardStop(
            `${command.title ?? item?.title ?? ""}. ${command.spec ?? item?.spec ?? ""}`,
          );
    case "item.answer":
      if (command.decision !== "approve" || item?.questionKind !== "allow") return null;
      return (
        itemHardStop(`${item.title}. ${item.spec}`) ?? {
          category: "approved_wording",
          evidence: "approves work that stopped for Owner",
        }
      );
    case "item.director_answer":
      if (item?.questionKind === "allow")
        return (
          itemHardStop(`${item.title}. ${item.spec}`) ?? {
            category: "approved_wording",
            evidence: "approves work that stopped for Owner",
          }
        );
      return item ? itemHardStop(`${item.title}. ${item.spec}`) : null;
    case "item.delegate_to_director":
      return item?.questionKind === "allow"
        ? (itemHardStop(`${item.title}. ${item.spec}`) ?? {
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
      return item ? itemHardStop(`${item.title}. ${item.spec}`) : null;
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
