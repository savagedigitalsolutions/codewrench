import { correctedByFacts } from "./ComputerPlannerFacts.ts";
import {
  type PlannerAction,
  type PlannerElement,
  type PlannerScreen,
  parsePlannerAction,
  pressMethod,
} from "./ComputerPlannerActions.ts";
import { isReadable, type TokenChance } from "./ComputerPlannerChances.ts";
import { type DoubleCheck, doubleCheck } from "./ComputerPlannerDoubleCheck.ts";
import { isNamedToo, namedInstead } from "./ComputerPlannerNameMatch.ts";
import type { RefereePick } from "./ComputerPlannerReferee.ts";
import { isRiskyControl, isRiskyKeys, isRiskyMenu } from "./ComputerPlannerRisk.ts";
import { type PlannerInput, TOP_CHANCES } from "./ComputerPlannerPrompt.ts";
import { askWhichRow, askForOne, askWhichTwin, checkRow } from "./ComputerPlannerRowCheck.ts";

/**
 * What a quick answer misses and the screen itself shows: a second control that fits the owner's
 * words, a control that is off, a password, a thing that is chosen already. It takes no model
 * time, and it can only turn an action into a question or into nothing at all, never into another
 * action.
 */

/** Above this chance that it should have asked, stopped or looked first, the owner is asked. */
const MOST_DOUBT = 0.1;
/** Below this chance for the control it named, the owner is asked. */
const LEAST_SURE = 0.85;
/** Actions that change nothing on the computer. */
const HOLDS = new Set(["ask", "confirm", "done", "list_elements", "list_windows", "list_displays"]);
/**
 * An answer is held to JSON, but the chance of its first token still shows whether the model would
 * rather have started with words. Below an even chance it wanted to reason, so it gets to.
 */
const EVEN = 0.5;
/** The first token of an action that holds back. A server may cut the word in pieces. */
const holdsBack = (token: string) => {
  const piece = token.trim();
  return (
    piece.length > 1 &&
    ["ask", "confirm", "done", "list"].some(
      (word) => word.startsWith(piece) || piece.startsWith(word),
    )
  );
};
/**
 * How far the model leaned towards not acting, and how sure it was of the control it named. An
 * answer with a chance that is missing or cannot be read is all doubt: silence from the server is
 * no certainty. An action without a control, such as a shortcut, only has the first of the two.
 */
export const certaintyOf = (chances: ReadonlyArray<TokenChance>) => {
  let text = "";
  let doubt = 1;
  let control = 0;
  let where: "before" | "action" | "ref" | "after" = "before";
  for (const chance of chances) {
    const { token, top_logprobs = [] } = chance;
    if (!isReadable(chance) || !top_logprobs.every(isReadable)) return { doubt: 1, control: 0 };
    if (where === "before" && /"action":\s*"$/u.test(text)) {
      where = "action";
      if (top_logprobs.length >= TOP_CHANCES) {
        doubt = top_logprobs
          .filter((other) => holdsBack(other.token))
          .reduce((sum, other) => sum + Math.exp(other.logprob), 0);
      }
    } else if (where === "action" && /"ref":\s*"$/u.test(text)) {
      where = "ref";
    }
    if (where === "ref") {
      control += chance.logprob;
      if (token.includes('"')) where = "after";
    }
    text += token;
  }
  // It named a control, but not where the chance of it could be read.
  if (where === "action" && text.includes('"ref"')) control = -Infinity;
  return { doubt, control: Math.exp(control) };
};
/** Chances that spell another action, or stop halfway, say nothing about this one. */
const belongTo = (chances: ReadonlyArray<TokenChance>, action: PlannerAction | null) =>
  JSON.stringify(parsePlannerAction(chances.map(({ token }) => token).join(""))) ===
  JSON.stringify(action);
/**
 * `unreadable` when a chance it takes is missing, is no number or belongs to another answer. Then
 * nothing is known about the answer, which is worse than knowing that it was close.
 */
const surenessOf = ({
  action,
  chances,
  written = action,
}: QuickAnswer): "sure" | "unsure" | "unreadable" => {
  const { doubt, control } = certaintyOf(chances);
  // An answer that holds back is all doubt by nature, however sure the model was of it.
  const isKnown = control > 0 && (doubt < 1 || (action !== null && HOLDS.has(action.action)));
  if (!isKnown || !belongTo(chances, written)) return "unreadable";
  return doubt <= MOST_DOUBT && control >= LEAST_SURE ? "sure" : "unsure";
};

const wantedToReason = ({ action, chances, written = action }: QuickAnswer) => {
  const [first] = chances;
  return (
    first !== undefined &&
    isReadable(first) &&
    Math.exp(first.logprob) < EVEN &&
    belongTo(chances, written)
  );
};

const NUMBERS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const DATE_WORD =
  /^(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|march|april|june|july|august|september|october|november|december)$/u;
/** One spelling for what people say and what a screen shows: Friday and Fri, 61 and 061, 12th and 12. */
const spelled = (word: string) => {
  if (/^\d/u.test(word)) return word.replace(/^0+(?=\d)/u, "").replace(/(?:st|nd|rd|th)$/u, "");
  if (DATE_WORD.test(word)) return word.slice(0, 3);
  const number = NUMBERS.indexOf(word);
  if (number !== -1) return String(number);
  return word.length > 3 ? word.replace(/(?<!s)s$/u, "") : word;
};
/** Words in their order, without case, and without the s that only makes a plural. */
const wordsOf = (text: string): ReadonlyArray<string> =>
  text
    .toLowerCase()
    .replace(/(?<=\p{L})['’]s\b/gu, "")
    // A version such as v2 is a letter and a number.
    .replace(/(?<=\b\p{L})(?=\d)/gu, " ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 1 || /\d/u.test(word))
    .map(spelled);
const LITTLE =
  /^(?:the|this|that|to|in|on|of|for|and|or|my|me|it|is|at|by|with|from|up|an|be|as|open|show|go|press|click|please|can|you)$/u;
/** The owner picked one by place, by comparing or by ruling out, which names alone do not show. */
const PICKS =
  /\b(?:first|second|third|fourth|fifth|last|next|previous|other|top|bottom|left|right|new|newer|newest|latest|old|older|oldest|(?:big|small|larg|short|long|high|low|cheap|earli|near|clos|fast)\w?est|cheaper|bigger|smaller|selected|same|all|any|every|both|one|only|without|not|except)\b/iu;

const FILE_ENDING = /\.[a-z0-9]{2,5}$/iu;

/**
 * Another control of the same kind that fits the very same words the owner said. Its name has to
 * be built like the chosen one, as in "Sam Reyes" and "Sam Okafor": not many more words, and a
 * single matching word in the same place. A long title that mentions the word is no second choice.
 */
const twinOf = (
  chosen: PlannerElement,
  { request, history, screen }: PlannerInput,
): PlannerElement | null => {
  if (PICKS.test(request)) return null;
  const said = new Set(wordsOf(request).filter((word) => !LITTLE.test(word)));
  const earlier = new Set(wordsOf(history.map((turn) => turn.text).join(" ")));
  const readName = (name: string) => {
    const words = wordsOf(name.replace(FILE_ENDING, ""));
    const matched = words.filter((word) => said.has(word));
    return {
      words,
      matched: matched.toSorted().join(" "),
      several: new Set(matched).size > 1,
      place: words.findIndex((word) => said.has(word)),
    };
  };
  type Read = ReturnType<typeof readName>;
  // Every word of its name was said, now or before, so it is the one that was named.
  const isSettled = ({ place, words }: Read) =>
    place === -1 || words.every((word) => said.has(word) || earlier.has(word) || LITTLE.test(word));
  const isLike = (own: Read, { words, matched, place }: Read) => {
    return (
      matched === own.matched &&
      (own.several || place === own.place) &&
      Math.max(words.length, own.words.length) <= 2 * Math.min(words.length, own.words.length)
    );
  };
  const others = screen.elements.filter(
    (entry) => entry.ref !== chosen.ref && entry.role === chosen.role && entry.enabled,
  );
  const nameOf = (element: PlannerElement) => element.name.trim().toLowerCase();
  const own = readName(chosen.name);
  if (isSettled(own)) return null;
  return (
    others.find((entry) => nameOf(entry) !== nameOf(chosen) && isLike(own, readName(entry.name))) ??
    null
  );
};

const ask = (say: string): PlannerAction => ({ action: "ask", say });
const cut = (name: string) => {
  const line = name.replace(/\s+/gu, " ").trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

/**
 * A plain press here would change nothing: the radio button is on, or the tab or the row is the
 * selected one. A row only counts when a press does no more than select it. What the screen leaves
 * out or says two ways is not known, and then this is false.
 */
const isChosenAlready = (element: PlannerElement, how: string | undefined) => {
  if ((how !== undefined && how !== "press") || element.expanded !== undefined) return false;
  const { role, checked, selected } = element;
  if (role === "radio") {
    return (checked === true || selected === true) && checked !== false && selected !== false;
  }
  const isRow = role === "row" || role === "list_item";
  return (
    selected === true && (role === "tab" || (isRow && pressMethod(element, undefined) === "select"))
  );
};

/** Another control of the same kind with everything the owner said that this one has, and more. */
const betterThan = (
  chosen: PlannerElement,
  { request, screen }: PlannerInput,
): PlannerElement | null => {
  const said = new Set(wordsOf(request).filter((word) => !LITTLE.test(word)));
  const matched = (element: PlannerElement) =>
    new Set(wordsOf(element.name || (element.value ?? "")).filter((word) => said.has(word)));
  const own = matched(chosen);
  if (own.size === 0) return null;
  const better = screen.elements.filter((entry) => {
    if (entry.ref === chosen.ref || entry.role !== chosen.role || !entry.enabled) return false;
    const other = matched(entry);
    return other.size > own.size && own.isSubsetOf(other);
  });
  // Several of them, such as every row with one more common word, say nothing.
  return better.length === 1 ? better[0]! : null;
};

const SAYS_ON =
  /^(?:following|followed|subscribed|saved|muted|pinned|liked|starred|bookmarked|favou?rited|joined|added|enabled|connected|on)$/iu;
const TURNS_OFF =
  /\b(?:un\w+|off|stop|close|collapse|hide|fold|remove|disable|clear|deselect|leave|toggle|switch|no longer|not|don['’]?t)\b/iu;
/**
 * The control shows that it is on or open, and nothing the owner said is about turning it off. A
 * press on a radio button never turns it off, so `isChosenAlready` settles those alone.
 */
const isOnAlready = (action: PlannerAction, { request, screen }: PlannerInput): boolean => {
  if (action.action !== "press_element" || TURNS_OFF.test(request)) return false;
  const element = screen.elements.find((entry) => entry.ref === action.ref);
  return (
    element !== undefined &&
    element.role !== "radio" &&
    (element.checked === true ||
      element.expanded === true ||
      SAYS_ON.test(element.name.trim()) ||
      (element.value === "1" && /disclosure/iu.test(`${element.role} ${element.name}`)))
  );
};

/** The other control that fits, for an action that names one. */
const twinFor = (action: PlannerAction, input: PlannerInput): PlannerElement | null => {
  if (action.action !== "press_element") return null;
  const element = input.screen.elements.find((entry) => entry.ref === action.ref);
  if (element === undefined) return null;
  return pressMethod(element, action.how) === "scroll_into_view"
    ? null
    : (twinOf(element, input) ?? betterThan(element, input));
};

/**
 * The question to put to the owner instead of the action, `done` when it would change nothing, or
 * null when nothing stands out.
 */
export const secondLook = (action: PlannerAction, input: PlannerInput): PlannerAction | null => {
  if (action.action !== "press_element" && action.action !== "set_element_text") return null;
  const element = input.screen.elements.find((entry) => entry.ref === action.ref);
  if (element === undefined) return null;
  const name = cut(element.name);
  if (action.action === "set_element_text" && element.secure === true) {
    return ask("I don't type passwords. Please type it yourself, then tell me to go on.");
  }
  if (!element.enabled) return ask(`"${name}" is switched off right now. What should I do?`);
  // Typing what the field says already changes nothing, so it cannot be what was meant.
  if (action.action === "set_element_text") {
    if (element.value !== undefined && element.value === action.text) {
      return ask(`"${name}" says that already. What should I do next?`);
    }
    const which = askWhichRow(element, input, action.text);
    return which === null ? null : ask(which);
  }
  const method = pressMethod(element, action.how);
  if (method === "scroll_into_view") return null;
  const already = isChosenAlready(element, action.how);
  if (!already && element.selected === true && (method === "select" || element.role === "tab")) {
    return ask(`"${name}" is selected already. What should I do with it?`);
  }
  if (already) return { action: "done" };
  const which = askWhichRow(element, input);
  return which === null ? null : ask(which);
};

/**
 * A question about the wrong row is as good as a press on it once the owner says yes, so before a
 * `confirm` goes out it must be clear which row it is about.
 */
const confirmRow = (action: PlannerAction, input: PlannerInput): PlannerAction | null => {
  const element =
    action.action === "confirm"
      ? input.screen.elements.find((entry) => entry.ref === action.ref)
      : undefined;
  const which = element === undefined ? null : askWhichRow(element, input);
  return which === null ? null : ask(which);
};

/**
 * Whether the screen has other controls of this very name and nothing the owner said tells them
 * apart, so that one answer is only a guess between them.
 */
const isOneOfSeveral = (action: PlannerAction, input: PlannerInput): boolean => {
  const element = controlOf(action, input.screen);
  if (element === undefined) return false;
  if (
    action.action === "press_element" &&
    pressMethod(element, action.how) === "scroll_into_view"
  ) {
    return false;
  }
  const typed = action.action === "set_element_text" ? action.text : "";
  return checkRow(element, input, typed) === "open";
};

export interface QuickAnswer {
  readonly action: PlannerAction | null;
  readonly chances: ReadonlyArray<TokenChance>;
  /** What the model wrote, which the chances belong to, when a name in it was put right since. */
  readonly written?: PlannerAction | null;
}

/** What to do, or why to ask. `held` is the action both answers wanted when it does not go ahead. */
export type Decision = (
  | DoubleCheck
  | { readonly agreed: false; readonly reason: "unsure" }
  | {
      readonly agreed: false;
      readonly reason: "needs_referee";
      readonly candidates: ReadonlyArray<PlannerAction>;
    }
) & {
  readonly held?: PlannerAction;
};

/**
 * What the referee chose. "Not asked yet" and "asked, and none came" are two different words, so a
 * timeout can never read as a reason to ask once more.
 */
export type RefereeAnswer = RefereePick | "not_asked" | "no_answer";

/** Below this chance the referee's choice is no choice, and the owner is asked. */
const CLEAR_CHOICE = 0.8;

/** The control an action is about, a question about pressing one included. */
const controlOf = (action: PlannerAction, screen: PlannerScreen) =>
  action.action === "press_element" ||
  action.action === "set_element_text" ||
  action.action === "confirm"
    ? screen.elements.find((entry) => entry.ref === action.ref)
    : undefined;

/** The question for the owner when only they can say which control it is. */
const whichOne = (candidates: ReadonlyArray<PlannerAction>, screen: PlannerScreen) => {
  const names = new Set(
    candidates.flatMap((action) => {
      const name = cut(controlOf(action, screen)?.name ?? "");
      return name === "" ? [] : [`"${name}"`];
    }),
  );
  return ask(names.size > 1 ? `Do you mean ${[...names].join(" or ")}?` : "Which one do you mean?");
};

/**
 * What comes of two different answers when at least one wants a yes from the owner first. Something
 * dangerous may be going on, so the step ends in that question and never in an action. When the
 * other answer is about another control, the owner says which one.
 */
const confirmFirst = (
  actions: ReadonlyArray<PlannerAction>,
  screen: PlannerScreen,
): PlannerAction | null => {
  const confirms = actions.filter((action) => action.action === "confirm");
  if (confirms.length === 0) return null;
  const refs = new Set(actions.flatMap((action) => controlOf(action, screen)?.ref ?? []));
  return refs.size > 1
    ? whichOne(actions, screen)
    : (confirms.find((action) => action.ref !== null) ?? confirms[0]!);
};

/** A press on the one control the owner named, when none of the answers is about it. */
const namedFor = (
  actions: ReadonlyArray<PlannerAction>,
  { request, screen }: PlannerInput,
): PlannerAction | null => {
  const found = actions.map((action) => namedInstead(action, request, screen));
  const [element] = found;
  return element && found.every((other) => other === element)
    ? { action: "press_element", ref: element.ref }
    : null;
};

/**
 * The actions to choose from: what the two answers want, every control that fits as well, and
 * nothing at all when it is on already.
 */
const candidatesOf = (
  wanted: ReadonlyArray<PlannerAction>,
  input: PlannerInput,
): ReadonlyArray<PlannerAction> => {
  const twins = wanted.flatMap((action) => {
    const twin = twinFor(action, input);
    return twin === null ? [] : [{ ...action, ref: twin.ref } as PlannerAction];
  });
  const done = wanted.some((action) => isOnAlready(action, input))
    ? [{ action: "done" } as const]
    : [];
  return [...wanted, ...twins, ...done].filter(
    (action, index, all) =>
      all.findIndex((other) => doubleCheck(action, other, input.screen).agreed) === index,
  );
};

/** The answer with names that are not on this computer put right, before the two are compared. */
const withFacts = (answer: QuickAnswer, input: PlannerInput): QuickAnswer =>
  answer.action === null
    ? answer
    : { written: answer.action, ...answer, action: correctedByFacts(answer.action, input) };

/**
 * Decides on a step from two quick answers to one request. When they agree, the screen shows no
 * second control that fits and both are sure, the step goes ahead. Otherwise a referee chooses
 * between the few actions in question: send `buildRefereeRequest` with the `candidates` and decide
 * again with what it chose. Only a clear choice goes ahead, and what comes out still has to pass
 * `checkPlannerAction`.
 *
 * When the owner's words name one control and both answers want another, that control is a candidate
 * too. It is never pressed without the referee, and only asked about when the words fit what the
 * answers want as well.
 *
 * A pair that agrees on holding back, or that cannot be read, never gets to the referee. Neither
 * does one with a `confirm` on either side, or one that holds back on one side while the other
 * wants a risky control. A one-sided `ask` may be outvoted: it is about unclear words, not danger.
 */
export const decideStep = (
  one: QuickAnswer,
  other: QuickAnswer,
  input: PlannerInput & { readonly screen: PlannerScreen },
  referee: RefereeAnswer,
): Decision => {
  const [first, second] = [withFacts(one, input), withFacts(other, input)];
  const both = doubleCheck(first.action, second.action, input.screen);
  const wanted = both.agreed ? [both.action] : [first.action, second.action];
  if (!both.agreed && both.reason === "no_answer") return both;
  const actions = wanted.filter((action) => action !== null);
  if (both.agreed && HOLDS.has(both.action.action)) {
    const instead = confirmRow(both.action, input);
    return instead === null ? both : { agreed: true, action: instead, held: both.action };
  }
  // Before anything about chances: asking for a yes is safe, however sure either answer was.
  const confirm = confirmFirst(actions, input.screen);
  if (confirm !== null) {
    const instead = confirmRow(confirm, input);
    return instead === null
      ? { agreed: true, action: confirm }
      : { agreed: true, action: instead, held: confirm };
  }
  const held = both.agreed ? { held: both.action } : {};
  const no = both.agreed ? ({ agreed: false, reason: "unsure", ...held } as const) : both;

  if (both.agreed) {
    const instead = secondLook(both.action, input);
    if (instead?.action === "ask") return { agreed: true, action: instead, ...held };
  }
  const sureness = new Set([surenessOf(first), surenessOf(second)]);
  if (sureness.has("unreadable")) return no;
  const holdsBack = actions.some((action) => HOLDS.has(action.action));
  const isRisky = actions.some((action) => {
    const control = controlOf(action, input.screen);
    return action.action === "press_keys"
      ? isRiskyKeys(action.keys, input.screen)
      : action.action === "choose_menu"
        ? isRiskyMenu(action.path)
        : control !== undefined && isRiskyControl(control, input.screen);
  });
  if (holdsBack && isRisky) return no;

  const named = namedFor(actions, input);
  const candidates = candidatesOf(named === null ? actions : [...actions, named], input);
  const isClear =
    both.agreed &&
    candidates.length === 1 &&
    !sureness.has("unsure") &&
    !wantedToReason(first) &&
    !wantedToReason(second);
  if (!isClear) {
    if (referee === "not_asked") {
      return { agreed: false, reason: "needs_referee", candidates, ...held };
    }
    if (referee === "no_answer" || referee.chance < CLEAR_CHOICE) return no;
    if (referee.pick === "ask") {
      const asked = candidates.find((action) => action.action === "ask");
      return { agreed: true, action: asked ?? whichOne(candidates, input.screen), ...held };
    }
    if (referee.pick === "none") return no;
    const { pick } = referee;
    const isPick = (action: PlannerAction) => JSON.stringify(action) === JSON.stringify(pick);
    if (!candidates.some(isPick)) return no;
    // A control that neither answer wanted. One letter is too little to press it on, also when it
    // has the owner's words for a name: a page can write those on anything. Only when what the
    // answers want has none of those words is the name enough.
    const isNamed =
      named !== null &&
      isPick(named) &&
      !actions.some((action) => isNamedToo(action, input.request, input.screen));
    if (!HOLDS.has(pick.action) && !actions.some(isPick) && !isNamed) {
      return { agreed: true, action: whichOne(candidates, input.screen), ...held };
    }
  }
  const chosen =
    isClear || typeof referee === "string" || typeof referee.pick === "string"
      ? actions[0]!
      : referee.pick;
  // Only now, because being unsure of the control is no ground to say that nothing is left to do.
  const instead = secondLook(chosen, input);
  return instead === null
    ? { agreed: true, action: chosen }
    : { agreed: true, action: instead, held: chosen };
};

/**
 * Decides on a step from one quick answer, for a model that is right often enough alone. It goes
 * through all of `decideStep`. Only where that wants a referee, because another control could be
 * meant, it may be on already or the answer was not sure, the second answer breaks the tie: call
 * this with "not_in" first, and wait for the second when it "needs_second", as it always does for
 * one of several controls with one name that the owner's words do not tell apart. The step goes ahead
 * when both want the same, and otherwise the owner says which one. No referee is asked.
 *
 * Two agreeing answers stay the rule. Nothing calls this yet.
 */
export const decideStepOnOne = (
  first: QuickAnswer,
  second: QuickAnswer | "not_in",
  input: PlannerInput & { readonly screen: PlannerScreen },
): Decision | { readonly agreed: false; readonly reason: "needs_second" } => {
  const decision = decideStep(first, first, input, "not_asked");
  const { action } = withFacts(first, input);
  if (decision.agreed && isOneOfSeveral(decision.action, input)) {
    if (second === "not_in") return { agreed: false, reason: "needs_second" };
    const other = withFacts(second, input).action;
    const [mine, theirs] = [decision.action, other].map(
      (wanted) => wanted && controlOf(wanted, input.screen),
    );
    if (mine && theirs && mine !== theirs) {
      const question = ask(askWhichTwin(mine, theirs, input.screen));
      return { agreed: true, action: question, held: decision.action };
    }
    if (other === null || !theirs) {
      return { agreed: true, action: ask("Which one do you mean?"), held: decision.action };
    }
    if (other.action !== "confirm" && decision.action.action !== "confirm") return decision;
    // What a model wrote may name another row than the control it points at.
    const say = askForOne(theirs, input.screen);
    if (say === null) {
      return { agreed: true, action: ask("Which one do you mean?"), held: decision.action };
    }
    const question: PlannerAction = { action: "confirm", ref: theirs.ref, say };
    return { agreed: true, action: confirmRow(question, input) ?? question };
  }
  if (decision.agreed || decision.reason !== "needs_referee" || action === null) return decision;
  if (second === "not_in") return { agreed: false, reason: "needs_second" };
  const other = withFacts(second, input).action;
  if (!doubleCheck(action, other, input.screen).agreed) {
    const wanted = [...decision.candidates, ...(other === null ? [] : [other])];
    return { agreed: true, action: whichOne(wanted, input.screen), held: action };
  }
  const instead = secondLook(action, input);
  return instead === null
    ? { agreed: true, action }
    : { agreed: true, action: instead, held: action };
};
