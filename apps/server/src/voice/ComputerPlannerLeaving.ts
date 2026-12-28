import { plainName } from "@t3tools/shared/riskyNames";

import type { PlannerElement, PlannerScreen } from "./ComputerPlannerActions.ts";

/**
 * What abandons or closes what is open: a control, a menu item or a shortcut. The owner is asked
 * before one is pressed, unless their own words ask for that. Only names in English are known here.
 */

const PRESSED = /^(?:(?:\w+_)?button|link|menu_item|group|image)$/u;
const LEAVES =
  /^(?:(?:yes|no|ok|okay) )?(?:(?:cancel|abort|abandon|dismiss|discard|revert|quit|don t save|do not save|log ?(?:out|off)|sign ?out|hang up|end (?:the |this )?(?:call|meeting)|close(?! (?:to|up|friends?)\b)|exit(?! full ?screen\b))(?: |$)|leave(?: (?:this )?(?:page|site|meeting|call)| without saving| anyway)?$)/u;

/** "Leave it open" and "leave a comment" ask for no leaving. */
const LEAVE =
  "leav(?:e|ing)(?! (?:it|them)$| (?:\\S+ ){0,3}(?:open|on|off|as|alone|blank|empty|out|there|checked|unchecked|untouched|room|comment|note|message|review|reply|feedback)\\b)";
const LEAVING = `\\b(?:${[
  "(?:cancel|abort|abandon|dismiss|discard|revert|quit|exit|ditch|scrap)(?:l?ing|t?ing)?",
  "close(?! (?:to|by|up|of|friends?)\\b)",
  // Not "the closing date".
  "closing(?= (?:it|this|that|these|those|them|the|my|all|both|every\\w*)\\b)",
  "shut(?! up\\b)",
  LEAVE,
  "get(?:ting)? (?:\\S+ )?(?:rid|out) of",
  "(?:go|going|get|step|head|(?:take|bring|get) me) back",
  "back out",
  "throw(?:ing)? (?:\\S+ )?away",
  "go away",
  "(?:log(?:ging)?|sign(?:ing)?) ?(?:\\S+ )?out",
  "log(?:ging)? ?off",
  "hang(?:ing)? (?:\\S+ )?up",
  "end(?:ing)?(?! of\\b) (?:\\S+ ){0,2}(?:call|meeting)",
  "(?:press|click|hit|tap) (?:the )?(?:x|esc|escape)",
  "(?:cmd|command|ctrl|control) (?:w|q|period|f4)",
  "alt f4",
].join("|")})\\b`;
const ASKS_TO_LEAVE = new RegExp(
  `\\b(?:don ?t|do not|not|without) sav(?:e|ing)\\b|${LEAVING}`,
  "u",
);
/** Said anywhere in the request before the word, it may ask for the opposite. */
const NEGATED = new RegExp(
  `\\b(?:(?:do|should|must|wo|ca)n ?t|cannot|no|not|never|without|avoid(?:ing)?|stop(?:s|ping)?|keep(?:s|ing)?)\\b.*${LEAVING}`,
  "u",
);
/** Said before the word in the same clause, something else comes first, or it is only a question. */
const NOT_NOW = new RegExp(
  `\\b(?:before|instead of|rather than|read|tell|explain|describe|what|(?:is|are)(?:n ?t)?|where|find|show|which)\\b.*${LEAVING}`,
  "u",
);

/** Turns down what is open, or is through with it, and says no more than that. */
const DECLINES =
  /^(?:(?:oh|ok|okay|actually|no|well|please) )*(?:no|nope|no thanks|no thank you|not now|maybe later|don t bother|leave (?:it|them)|(?:i )?(?:ve )?changed my mind|(?:(?:i|we) (?:m|am|re|are) )?(?:all )?done (?:here|with (?:it|this|that|them|those|these|the|my)(?: \S+)?)|(?:never ?mind|forget|skip|scratch|i don t (?:want|need))(?: (?:it|this|that|them|those|these|the|my|about|all|\S+ing)(?: \S+){0,3})?)$/u;
const POLITE = /^(?:please|thanks|thank you|ok|okay|actually|sorry|oh|well|wait)$/u;

/**
 * Whether the owner's words ask to cancel, close or leave. "Never mind" and "I'm done with this" do
 * so only when they ask for nothing else: after "never mind that, make a new one" the new one is
 * what they want.
 */
const asksToLeave = (request = ""): boolean => {
  const clauses = request
    .split(/[,.;:!?\n–—]+|\b(?:and|then|but|so)\b/iu)
    .map(plainName)
    .filter(Boolean);
  // "Never mind, close this" does ask for it. "Never mind closing it" does not.
  const upTo = (index: number) =>
    [
      ...clauses.slice(0, index).map((clause) => clause.replace(/\bnever ?mind\b/u, "")),
      clauses[index],
    ].join(" ");
  const declines = (clause: string) =>
    DECLINES.test(clause) && !NEGATED.test(clause) && !NOT_NOW.test(clause);
  return (
    clauses.some(
      (clause, index) =>
        ASKS_TO_LEAVE.test(clause) && !NOT_NOW.test(clause) && !NEGATED.test(upTo(index)),
    ) ||
    (clauses.some(declines) && clauses.every((clause) => declines(clause) || POLITE.test(clause)))
  );
};

/** Whether pressing this abandons or closes what is open and nobody asked for that. */
export const leavesUnasked = (
  { role, name }: PlannerElement,
  request: string | undefined,
): boolean => {
  const plain = plainName(name);
  const leaves = PRESSED.test(role) && (LEAVES.test(plain) || (plain === "x" && role !== "link"));
  return leaves && !asksToLeave(request);
};

/** The same for an item of a menu. The menus it sits in close nothing. */
export const menuLeavesUnasked = (
  path: ReadonlyArray<string>,
  request: string | undefined,
): boolean => LEAVES.test(plainName(path.at(-1) ?? "")) && !asksToLeave(request);

/** The same for a shortcut, in the spelling of `normalizeKeys`. */
export const keysLeaveUnasked = (
  keys: string,
  { os, menuMode }: Pick<PlannerScreen, "os" | "menuMode">,
  request: string | undefined,
): boolean => {
  const parts = keys.split("+");
  const has = (...names: ReadonlyArray<string>) => names.some((name) => parts.includes(name));
  const leaves =
    // In an open menu it only closes the menu.
    (has("escape") && menuMode !== true) ||
    (os === "windows"
      ? (has("alt") && has("f4")) || (has("ctrl") && has("w", "q", "f4"))
      : has("cmd") && has("w", "q", ".", "period"));
  return leaves && !asksToLeave(request);
};
