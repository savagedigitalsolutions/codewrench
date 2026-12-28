import type { PlannerAction, PlannerElement, PlannerScreen } from "./ComputerPlannerActions.ts";
import { normalizeKeys, pressMethod } from "./ComputerPlannerActions.ts";
import type { PlannerReply } from "./ComputerPlannerAsk.ts";
import { describeControls, TOP_CHANCES } from "./ComputerPlannerPrompt.ts";
import { isRiskyControl, isRiskyMenu, pressedByKeys } from "./ComputerPlannerRisk.ts";
import type { QuickAnswer } from "./ComputerPlannerSecondLook.ts";

/** What the step loop has to know about one action and two readings of a screen. Nothing is sent. */

/**
 * The model gives no chances with its answers. The planner's test had it count as sure of every one
 * it gave, and what `decideStepOnOne` does was measured that way, so it is the same here.
 */
export const asQuickAnswer = (reply: PlannerReply): QuickAnswer => {
  if (!reply.ok) return { action: null, chances: [] };
  const others = Array.from({ length: TOP_CHANCES - 1 }, (_, index) => ({
    token: String.fromCharCode(index + 1),
    logprob: -30,
  }));
  return {
    action: reply.action,
    chances: [...JSON.stringify(reply.action)].map((token) => ({
      token,
      logprob: 0,
      top_logprobs: [{ token, logprob: 0 }, ...others],
    })),
  };
};

const elementOf = (action: PlannerAction, screen: PlannerScreen): PlannerElement | undefined =>
  "ref" in action ? screen.elements.find(({ ref }) => ref === action.ref) : undefined;

/** The action without its ref, which is another one in every reading of the screen. */
const described = (action: PlannerAction, screen: PlannerScreen) =>
  "ref" in action && action.ref !== null
    ? { ...action, ref: describeControls(screen)(action.ref) }
    : action;

/** The same text only for the same action on a screen that looks the same. */
export const tryOf = (action: PlannerAction, screen: PlannerScreen): string =>
  JSON.stringify([described(action, screen), looksOf(screen)]);

const looksOf = (screen: PlannerScreen): string => {
  const line = describeControls(screen);
  const { app, title, address } = screen;
  return JSON.stringify([app, title, address, screen.elements.map(({ ref }) => line(ref))]);
};

const where = ({ x, y, width, height }: PlannerElement["bounds"]) =>
  [x, y, width, height].join(" ");

/**
 * All that is known of each control but its ref and its place. Unlike the planner's lines nothing is
 * cut, so an amount at the end of a long text counts too.
 */
const factsOf = (screen: PlannerScreen): ReadonlyArray<string> => {
  const line = describeControls(screen);
  return screen.elements.map((element) => {
    const { ref, bounds: _, parent: __, ...facts } = element;
    return JSON.stringify([line(ref), facts]);
  });
};

/**
 * What has the keyboard or is selected, which is what keys, menus and toolbar buttons work on. A
 * browser's own tab is left out: the address tells the page, and the tab may count messages.
 */
const inHand = (screen: PlannerScreen): string => {
  const facts = factsOf(screen);
  const isPageTab = ({ role, name, focused }: PlannerElement) =>
    role === "tab" &&
    !focused &&
    screen.address !== undefined &&
    name.trim() !== "" &&
    screen.title.startsWith(name.trim());
  return JSON.stringify(
    facts.filter((_, index) => {
      const element = screen.elements[index]!;
      return (element.focused || element.selected === true) && !isPageTab(element);
    }),
  );
};

/**
 * The action as it has to be for a newer reading of the screen, or null when what it is about is
 * not there any more in the same way. A page is told by its address, because its title may count
 * messages. Where the owner is asked, the whole screen has to say the same: a yes is for what it
 * said then, such as who is paid and how much.
 */
export const carryOver = (
  action: PlannerAction,
  from: PlannerScreen,
  to: PlannerScreen,
  isAsked: boolean,
): PlannerAction | null => {
  if (from.app !== to.app || from.address !== to.address) return null;
  if ((from.address === undefined || isAsked) && from.title !== to.title) return null;
  if (isAsked && JSON.stringify(factsOf(from)) !== JSON.stringify(factsOf(to))) return null;
  if (action.action === "focus_window") {
    const titleIn = ({ windows }: PlannerScreen) =>
      windows.find(({ windowId }) => windowId === action.windowId)?.title;
    return titleIn(to) !== undefined && titleIn(from) === titleIn(to) ? action : null;
  }
  const isPress = action.action === "press_element" || action.action === "confirm";
  const usesHand = isPress || action.action === "press_keys" || action.action === "choose_menu";
  if (usesHand && inHand(from) !== inHand(to)) return null;
  if (!("ref" in action) || action.ref === null) return action;
  const before = elementOf(action, from);
  if (before === undefined) return null;
  const line = describeControls(from);
  const newLine = describeControls(to);
  const twins = from.elements.filter(({ ref }) => line(ref) === line(before.ref));
  const now = to.elements.filter(({ ref }) => newLine(ref) === line(before.ref));
  const isAlone = twins.length === 1 && now.length === 1;
  const same = isAlone ? now : now.filter(({ bounds }) => where(bounds) === where(before.bounds));
  return same.length === 1 ? { ...action, ref: same[0]!.ref } : null;
};

/** One thing an action may set off. Without words nobody can say what it is. */
interface StepEffect {
  /** The id of the app it happens in, or where apps and files are opened. */
  readonly place: string;
  readonly words: ReadonlyArray<string> | null;
}

/** Stands for sending, paying, deleting and publishing, which go by many names. */
const RISKY = ["\u0000"];
/** Keys that only move around. Any other may be the shortcut of anything. */
const MOVES =
  /^(?:shift\+)?(?:tab|escape|up|down|left|right|(?:arrow_?)(?:up|down|left|right)|home|end|page_?up|page_?down)$/u;

const wordsOf = (name: string) =>
  name
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{M}\p{N}]+/gu);

/**
 * Everything this action may set off in the app with that id. A button, the menu item of the same
 * name and the letter that presses it come out alike, so none of them passes for something new.
 */
export const effectsOf = (
  action: PlannerAction,
  screen: PlannerScreen,
  appId: string,
): ReadonlyArray<StepEffect> => {
  const effect = (words: ReadonlyArray<string> | null): StepEffect => ({ place: appId, words });
  const opens = (what: string): ReadonlyArray<StepEffect> => [
    {
      place: "open",
      words: [
        what
          .trim()
          .toLowerCase()
          .replace(/[\\/]+$/u, ""),
      ],
    },
  ];
  const ofControl = (element: PlannerElement | undefined) => [
    effect(wordsOf(element?.name ?? "")),
    ...(element !== undefined && isRiskyControl(element, screen) ? [effect(RISKY)] : []),
  ];
  switch (action.action) {
    case "press_element":
    case "set_element_text":
      return ofControl(elementOf(action, screen));
    case "choose_menu":
      return [
        effect(wordsOf(action.path.at(-1) ?? "")),
        ...(isRiskyMenu(action.path) ? [effect(RISKY)] : []),
      ];
    case "press_keys": {
      const keys = normalizeKeys(action.keys);
      const { elements } = pressedByKeys(action.keys, screen);
      return [
        effect([`keys ${keys}`]),
        ...elements.flatMap(ofControl),
        ...(MOVES.test(keys) ? [] : [effect(null)]),
      ];
    }
    case "focus_window":
      return [effect([`window ${action.windowId}`])];
    case "launch_app":
      return opens(action.app);
    case "open_target":
      return opens(action.target);
    default:
      return [];
  }
};

/**
 * Whether an action could do again what an earlier one may have done. "Send" and "Send Now" are
 * taken for the same thing.
 */
export const mayRepeat = (
  effects: ReadonlyArray<StepEffect>,
  earlier: ReadonlyArray<StepEffect>,
): boolean => {
  const holds = (all: ReadonlyArray<string>, some: ReadonlyArray<string>) =>
    some.every((word) => all.includes(word));
  return effects.some((one) =>
    earlier.some(
      (other) =>
        one.place === other.place &&
        (one.words === null ||
          other.words === null ||
          holds(one.words, other.words) ||
          holds(other.words, one.words)),
    ),
  );
};

const VERBS = {
  press: "pressed",
  focus: "focused",
  select: "selected",
  expand: "expanded",
  show_menu: "opened the menu of",
  scroll_into_view: "scrolled to",
} as const;

/** One finished step as the planner reads it later, in the words it was tested with. */
export const historyOf = (action: PlannerAction, screen: PlannerScreen): string => {
  const element = elementOf(action, screen);
  switch (action.action) {
    case "press_element": {
      if (element === undefined) return "pressed a control, ok";
      const how = pressMethod(element, action.how) ?? "press";
      return `${VERBS[how]} ${element.role} "${element.name}", ok`;
    }
    case "set_element_text":
      return `set text of "${element?.name ?? ""}", ok`;
    case "choose_menu":
      return `chose ${action.path.join(" > ")}, ok`;
    case "press_keys":
      return `pressed keys ${action.keys}, ok`;
    case "launch_app":
      return `launched ${action.app}, ok`;
    case "open_target":
      return /^https?:/iu.test(action.target)
        ? `opened ${action.target.replace(/^https?:\/\//iu, "")}, ok`
        : `opened ${
            action.target.split(/[\\/]/u).findLast((part) => part !== "") ?? action.target
          }, ok`;
    case "focus_window":
      return `focused window "${
        screen.windows.find(({ windowId }) => windowId === action.windowId)?.title ?? ""
      }", ok`;
    case "list_elements":
      return action.query === undefined ? "listed the controls" : `looked for "${action.query}"`;
    case "list_windows":
      return "listed the windows";
    case "list_displays":
      return "listed the displays";
    case "confirm": {
      return element === undefined
        ? `asked: ${action.say}`
        : `asked to confirm ${element.role} "${element.name}"`;
    }
    case "ask":
      return `asked: ${action.say}`;
    case "done":
      return "done";
  }
};

/**
 * A name from the screen inside our own question. Without its quotes and the ends of its sentences
 * it can't close the quote and go on as if we were speaking.
 */
const quoted = (name: string): string => {
  const words = name
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/(?<!\p{L})['’]|['’](?!\p{L})/gu, "")
    .replace(/["“”„‟«»‹›‘‚‛`´「」『』＂?!。！？…]/gu, " ")
    .replace(/[.:;,]+(?=\s|$)/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return `"${words.length > 60 ? `${words.slice(0, 60)}…` : words}"`;
};
const NO_NAME = '""';
const aOrAn = (word: string) => `${/^[aeiou]/u.test(word) ? "an" : "a"} ${word}`;

/** What `open_target` opens, in words. An address without what follows the question mark. */
const targetIn = (target: string): string => {
  const url = /^https?:/iu.test(target) ? URL.parse(target) : null;
  if (url !== null) return `the address ${quoted(url.host + url.pathname.replace(/\/$/u, ""))}`;
  const [name = target, folder] = target.split(/[\\/]/u).filter(Boolean).toReversed();
  return folder === undefined || folder === "~"
    ? quoted(name)
    : `${quoted(name)} from the folder ${quoted(folder)}`;
};

/** The question for an action the check wants a yes to: what kind of step, and on what. */
export const questionFor = (action: PlannerAction, screen: PlannerScreen): string => {
  const element = elementOf(action, screen);
  const role = element === undefined || element.role === "other" ? "control" : element.role;
  const kind = role.replaceAll("_", " ");
  const name = quoted(element?.name ?? "");
  const what = name === NO_NAME ? `${aOrAn(kind)} without a name` : `the ${kind} ${name}`;
  switch (action.action) {
    case "press_element":
    case "confirm":
      return `Shall I press ${what}?`;
    case "set_element_text":
      return `Shall I write in ${what}?`;
    case "choose_menu":
      return `Shall I choose ${quoted(action.path.at(-1) ?? "")} in the menu?`;
    case "press_keys":
      return `Shall I press the keys ${normalizeKeys(action.keys)}?`;
    case "launch_app":
      return `Shall I open the app ${quoted(action.app)}?`;
    case "open_target":
      return `Shall I open ${targetIn(action.target)}?`;
    case "focus_window": {
      const window = screen.windows.find(({ windowId }) => windowId === action.windowId);
      return `Shall I go to the window ${quoted(window?.title ?? "")}?`;
    }
    default:
      return "Shall I go ahead with this?";
  }
};
