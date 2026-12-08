import type { DictationPolishResult } from "@t3tools/contracts";

export interface PolishMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}
/** Newest messages win the budget; tools, attachments and reasoning never enter this list. */
export function boundedPolishContext(messages: readonly PolishMessage[]): PolishMessage[] {
  let remaining = 6000;
  return messages
    .slice(-4)
    .toReversed()
    .flatMap((message) => {
      const text = message.text.slice(-remaining);
      if (!remaining || !text) return [];
      remaining -= text.length;
      return [{ role: message.role, text }];
    })
    .toReversed();
}
const tokens = (text: string, expression: RegExp) =>
  (text.match(expression) ?? []).map((v) => v.toLowerCase()).sort();
const differs = (a: string[], b: string[]) =>
  a.length !== b.length || a.some((value, index) => value !== b[index]);
const words = (text: string) =>
  tokens(text, /[\p{L}\p{N}_]+/gu).filter((w) => !["um", "uh", "erm"].includes(w));
export function polishSafetyReasons(
  raw: string,
  candidate: string,
  context: readonly PolishMessage[],
): DictationPolishResult["reasons"] {
  const reasons: Array<DictationPolishResult["reasons"][number]> = [];
  const checks = [
    [
      "numbers",
      /[+−-]?(?:[$£€]\s*)?[+−-]?(?:\d+(?:[.,:/-]\d+)*|[.,]\d+)(?:\s*%|\s*(?:dollars?|euros?|pounds?))?/gi,
    ],
    [
      "dates",
      /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|today|tomorrow|yesterday)\b/gi,
    ],
    ["negations", /\b(?:not|no|never|without|cannot|neither|nor|hardly|barely)\b|\b\w+n['’]t\b/gi],
    [
      "identifiers",
      /`[^`]+`|(?:\/|@)[\w./-]+|[<>=+*|&^~]+|\b\w+(?:[_./-]\w+)+\b|\b\w*[a-z][A-Z]\w*\b|\b[A-Z]{2,}\b/g,
    ],
  ] as const;
  for (const [reason, pattern] of checks)
    if (differs(tokens(raw, pattern), tokens(candidate, pattern))) reasons.push(reason);
  const names = new Set(
    (raw + " " + context.map((m) => m.text).join(" ")).match(
      /\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\b/g,
    ) ?? [],
  );
  for (const name of names) {
    const count = (s: string) => s.toLowerCase().split(name.toLowerCase()).length - 1;
    if (count(raw) !== count(candidate)) {
      reasons.push("names");
      break;
    }
  }
  // Heuristics cannot prove semantic equivalence. Only punctuation/case/filler-only edits
  // auto-apply; lexical edits (including homophones and spelled-out quantities) need review.
  if (
    differs(words(raw), words(candidate)) ||
    differs(
      tokens(raw, /[^\p{L}\p{N}\p{P}\p{Z}\s]/gu),
      tokens(candidate, /[^\p{L}\p{N}\p{P}\p{Z}\s]/gu),
    ) ||
    (words(raw).length > 0 &&
      raw
        .toLowerCase()
        .replace(/\b(?:um|uh|erm)\b/g, "")
        .replace(/[^\p{L}\p{N}_]/gu, "") !==
        candidate
          .toLowerCase()
          .replace(/\b(?:um|uh|erm)\b/g, "")
          .replace(/[^\p{L}\p{N}_]/gu, ""))
  )
    reasons.push("meaning");
  return reasons;
}
