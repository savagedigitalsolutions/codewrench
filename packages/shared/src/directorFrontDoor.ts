/**
 * The Director's front door: a request Owner types or dictates into the Director's own
 * conversation (or the Today composer) becomes an outcome on the board when it asks for work,
 * while questions and chit-chat route cleanly to conversation instead of creating fake outcomes.
 */

export type DirectorMessageKind = "work" | "question" | "chat";

/** How long the same request, from either door, maps to the outcome it already made. */
export const OUTCOME_DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * One outcome's request in comparable form: the full text Owner gave (the detail when there is
 * one, else the title), lower case, spacing collapsed, closing punctuation dropped.
 */
export const outcomeFingerprint = (title: string, detail: string | null | undefined): string =>
  (detail?.trim() ? detail : title)
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s.!…]+$/u, "");

const CHAT =
  /^(?:hi|hey|hello|yo|morning|good (?:morning|afternoon|evening|night)|thanks?(?: you)?(?: so much)?|thx|ty|ok(?:ay)?|k|cool|great|nice|perfect|awesome|got it|sounds good|lol|haha|yes|yep|yeah|no|nope|sure|right|bye|later|good job|well done|nice work|great work|love it)(?:[\s,]+(?:director|team|man|mate|buddy))?[\s!.,🙂👍🙏]*$/iu;

/** A request phrased as a question: "Can you…", "Could you please…", "Would you mind…". */
const POLITE_REQUEST =
  /^(?:(?:hey|ok(?:ay)?|so|and)[\s,]+)?(?:can|could|would|will|wouldn't|won't) (?:you|we|someone|somebody|the team)\b|^(?:would you mind|do you mind|any chance (?:you|we) (?:can|could))\b|^(?:please|pls)\b/i;

const QUESTION_START =
  /^(?:(?:hey|ok(?:ay)?|so|and|director)[\s,]+)?(?:what|what's|whats|who|who's|whos|when|where|where's|why|how|how's|hows|which|is|are|was|were|am|do|does|did|has|have|had|should|shall|isn't|aren't|doesn't|didn't|any (?:news|update)|status)\b/i;

/**
 * Whether a message to the Director is work, a question, or chit-chat. Only work may become an
 * outcome; anything unclear counts as work and is left to the Director's own judgement.
 */
export const classifyDirectorMessage = (text: string): DirectorMessageKind => {
  const trimmed = text.trim();
  if (!/[\p{L}\p{N}]/u.test(trimmed)) return "chat";
  if (CHAT.test(trimmed)) return "chat";
  // A longer message holds a request more often than not, even when it ends in a question.
  const lines = trimmed.split("\n").filter((line) => line.trim() !== "");
  if (lines.length > 1) return "work";
  if (POLITE_REQUEST.test(trimmed)) return "work";
  if (trimmed.endsWith("?") || QUESTION_START.test(trimmed)) {
    // "What's left on the board? Also draft the newsletter" still asks for work.
    const sentences = trimmed.split(/(?<=[?.!])\s+/).filter(Boolean);
    const asks = sentences.filter((s) => !s.endsWith("?") && !QUESTION_START.test(s));
    return asks.length > 0 ? "work" : "question";
  }
  return "work";
};
