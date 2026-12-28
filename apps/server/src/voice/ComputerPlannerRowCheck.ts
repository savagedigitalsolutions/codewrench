import type { PlannerElement } from "./ComputerPlannerActions.ts";
import { isClose, soundOf, wordsIn } from "./ComputerPlannerNameMatch.ts";
import { isControl, type PlannerInput } from "./ComputerPlannerPrompt.ts";
import { findRows, readRows } from "./ComputerPlannerRows.ts";

/**
 * Checks a press on one of several controls with the same name, or without one, against the rows
 * they stand in. When the owner's words fit the row of another one better, or just as well, the
 * press is most likely one row off or a guess. This only ever asks. It never picks another control,
 * because what the owner said may well be spelled in a way that fits the wrong row.
 */

/**
 * The owner went by order or meant several, which the texts of the rows do not show. Everyday words
 * such as "right now" or "that is all" are no order, so most of these count only after "the" or
 * right before "one" or the name of the control.
 */
const BY_ORDER = new RegExp(
  [
    String.raw`\b(?:newest|latest|oldest|earliest|nearest|closest|farthest|furthest|longest|shortest|largest|biggest|smallest|highest|lowest|cheapest|both)\b`,
    String.raw`\b(?:the|my|that|this) (?:very )?(?:first|second|third|fourth|fifth|last|next|previous|top|bottom|upper|lower|other)\b(?! (?:time|night|week|month|year|day)\b)`,
    String.raw`\b(?:on|to|at) the (?:left|right|top|bottom)\b`,
    String.raw`\b(?:one|ones) (?:above|below|before|after)\b`,
  ].join("|"),
  "iu",
);
const ORDER_WORD =
  /^(?:first|second|third|fourth|fifth|last|next|previous|top|bottom|upper|lower|other|left|right|new|newer|recent|old|older|all|any|every|each|same|selected)$/iu;
const isByOrder = (request: string, name: string): boolean => {
  if (BY_ORDER.test(request)) return true;
  const [words, called] = [request, name].map((text) => text.toLowerCase().match(/\p{L}+/gu) ?? []);
  return words!.some(
    (word, index) =>
      ORDER_WORD.test(word) &&
      (/^ones?$/u.test(words![index + 1] ?? "") ||
        (called!.length > 0 && called!.every((part, at) => words![index + 1 + at] === part))),
  );
};

/** What comes after this is what someone is to be told, not where to press. */
const MESSAGE = /\b(?:tell|say|saying|ask)\b|:\s/iu;

/** The same word, one spelled a little differently, or one that sounds like it: lake and lac. */
const isLike = (said: string, word: string) =>
  said === word ||
  isClose(said, word) ||
  (Math.min(said.length, word.length) >= 3 &&
    !/\d/u.test(said + word) &&
    said[0] === word[0] &&
    soundOf(said).length > 1 &&
    soundOf(said) === soundOf(word));

/** How many of the words come back in the text. Two words may be written as one, or one as two. */
const fitOf = (said: ReadonlyArray<string>, words: ReadonlyArray<string>): number => {
  const pairs = words.slice(1).map((word, index) => `${words[index]}${word}`);
  const found = new Set<number>();
  said.forEach((word, index) => {
    if ([...words, ...pairs].some((other) => isLike(word, other))) found.add(index);
    const next = said[index + 1];
    if (next !== undefined && words.some((other) => isClose(`${word}${next}`, other))) {
      found.add(index).add(index + 1);
    }
  });
  return found.size;
};

/** Where in the turn one of the texts, of so many words or more, was said word for word, or -1. */
const saidAt = (row: ReadonlyArray<string>, turn: string, least: number): number => {
  const places = row.flatMap((text) => {
    const words = wordsIn(text);
    const at = ` ${wordsIn(turn).join(" ")} `.indexOf(` ${words.join(" ")} `);
    return words.length < least || at === -1 ? [] : [at];
  });
  return places.length === 0 ? -1 : Math.min(...places);
};
/** Whether one of the texts, of two words or more, was said word for word. */
const isSaidWhole = (row: ReadonlyArray<string>, turns: ReadonlyArray<string>): boolean =>
  turns.some((turn) => saidAt(row, turn, 2) !== -1);

const nameOf = (element: PlannerElement) => element.name.replace(/\s+/gu, " ").trim();
/**
 * What a control is called and what it is for the owner, who sees no difference between "Save" and
 * "save…" or between a button and a link.
 */
const looksOf = (element: PlannerElement) => {
  const name = nameOf(element);
  const bare = name
    .toLowerCase()
    .replace(/\p{P}+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return `${element.role === "link" ? "button" : element.role}:${bare === "" ? name : bare}`;
};
/** A text of the page as part of a question. Quotes in it could pass for the end of the text. */
const cut = (page: string) => {
  const text = page.replace(/["“”„‟«»＂]/gu, "'");
  return text.length > 60 ? `${text.slice(0, 59).trimEnd()}…` : text;
};

const askBetween = (one: string | undefined, other: string | undefined): string => {
  const titles = [one, other].flatMap((title) => (title === undefined ? [] : [`"${cut(title)}"`]));
  return new Set(titles).size === 2
    ? `Do you mean the one at ${titles.join(" or the one at ")}?`
    : "Which one do you mean?";
};

/** The question before a press on one of several of a name, or null when it cannot say which. */
export const askForOne = (control: PlannerElement, screen: PlannerInput["screen"]) => {
  const row = findRows(screen.elements, isControl).get(control.ref)?.[0];
  const name = nameOf(control);
  if (name === "" && row === undefined) return null;
  const called = name === "" ? "the one" : `"${cut(name)}"`;
  return `Should I go ahead with ${called}${row === undefined ? "" : ` at "${cut(row)}"`}?`;
};

/** The question when two answers name two controls with one name. */
export const askWhichTwin = (
  one: PlannerElement,
  other: PlannerElement,
  screen: PlannerInput["screen"],
): string => {
  const rows = findRows(screen.elements, isControl);
  return askBetween(rows.get(one.ref)?.[0], rows.get(other.ref)?.[0]);
};

/**
 * Whether the owner's words go with the row of this control: "clear" when it has no twin or they
 * fit its row best, "open" when nothing in them tells the twins apart or part of the rows could not be
 * read, and a question when they fit
 * another row better or as well. Words that are to be typed into it say nothing about the row.
 */
export const checkRow = (
  chosen: PlannerElement,
  { request, history, screen }: PlannerInput,
  typed = "",
): "clear" | "open" | { readonly question: string } => {
  const twins = screen.elements.filter(
    (entry) => entry.ref !== chosen.ref && looksOf(entry) === looksOf(chosen) && isControl(entry),
  );
  if (twins.length === 0) return "clear";
  const { rows, inPart } = readRows(screen.elements, isControl);
  // The owner may go by a text that was not read, so then a row that fits best is not yet the one.
  const isAllRead = [chosen, ...twins].every(({ ref }) => rows.has(ref) && !inPart.has(ref));
  const clear = isAllRead ? "clear" : "open";
  const rowOf = (element: PlannerElement) => rows.get(element.ref) ?? [];
  const own = new Set([...wordsIn(chosen.name), ...wordsIn(typed)]);
  const wordsOf = (text: string) => [...new Set(wordsIn(text))].filter((word) => !own.has(word));
  const namesARow = (text: string) =>
    [chosen, ...twins].some(
      (element) => fitOf(wordsOf(text), wordsIn(rowOf(element).join(" "))) > 0,
    );
  // A "yes" names no row, so then it is still about the last thing the owner said that did.
  const earlierTurns = history.map((turn) => turn.text);
  const last = history.findLastIndex((turn) => turn.who === "owner" && namesARow(turn.text));
  const isAnswer = !namesARow(request) && !isByOrder(request, chosen.name) && last !== -1;
  const turn = isAnswer ? earlierTurns[last]! : request;
  const turnsBefore = isAnswer ? earlierTurns.slice(0, last) : earlierTurns;
  const [place = ""] = turn.split(MESSAGE);
  const isMessage = place !== turn;
  const asked = isMessage && namesARow(place) ? place : turn;
  const said = wordsOf(asked);
  const earlier = wordsOf(turnsBefore.join(" "));
  const read = (element: PlannerElement) => {
    const row = rowOf(element);
    const words = wordsIn(row.join(" "));
    const at = saidAt(row, asked, 1);
    return {
      row,
      // "Tell Bob the order is fine" is about Bob, who comes first, and not about a row that has
      // more of the words. The further from the start, the lower.
      told: isMessage && at !== -1 ? -at : -Infinity,
      now: fitOf(said, words),
      before: fitOf(earlier, words),
    };
  };
  const mine = read(chosen);
  const [best] = twins
    .map(read)
    .toSorted(
      (a, b) =>
        Number(b.told > a.told) - Number(a.told > b.told) || b.now - a.now || b.before - a.before,
    );
  if (best === undefined || best.told < mine.told) return clear;
  if (best.told === mine.told && best.now < mine.now) return clear;
  if (best.now === 0) return "open";
  if (best.told === mine.told && best.now === mine.now) {
    if (isByOrder(asked, chosen.name) || mine.before > best.before) return "open";
    // "Lake Tour", said in full, is not "Tour du Lac", though each of the words may fit both.
    const turns = [[asked], turnsBefore].find(
      (texts) => isSaidWhole(mine.row, texts) || isSaidWhole(best.row, texts),
    );
    if (turns !== undefined && !isSaidWhole(best.row, turns)) return clear;
  }
  /** The part of a row that the owner's words are about. */
  const titleOf = (row: ReadonlyArray<string>) =>
    row.toSorted((a, b) => fitOf(said, wordsIn(b)) - fitOf(said, wordsIn(a)))[0];
  return { question: askBetween(titleOf(mine.row), titleOf(best.row)) };
};

/** What to ask when the owner's words fit another row better than the row of this control. */
export const askWhichRow = (
  chosen: PlannerElement,
  input: PlannerInput,
  typed = "",
): string | null => {
  const row = checkRow(chosen, input, typed);
  return typeof row === "string" ? null : row.question;
};
