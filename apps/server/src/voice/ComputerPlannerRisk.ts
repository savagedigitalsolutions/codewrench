import {
  ANSWERS,
  EXPLAINS,
  isSendToMenu,
  isUnreadableName,
  nameReadings,
  NEUTRAL,
  plainName,
  riskOfReading,
  riskOfWarning,
} from "@t3tools/shared/riskyNames";
import { pressedByLetters } from "@t3tools/shared/waysToBlockedApps";

import type { PlannerElement, PlannerScreen } from "./ComputerPlannerActions.ts";
import {
  isCommitment,
  isCommittingMenu,
  isSearchField,
  isSignInField,
} from "./ComputerPlannerCommits.ts";

/**
 * Which controls, menu items and shortcuts wait for the owner's yes: those that send, pay, delete
 * or publish, and those that commit the owner. The names of the first are the desktop's own, which
 * judges every step again before it acts. The second are asked about here only.
 */

/** Opens the dialog for one. "Finish Mail Merge" and "Mail Merge to Printer" carry it out. */
const MAIL_MERGE = /^mail merge(?: (?:wizard|manager|options?|settings))?$/u;
/** Whether a name says it sends, pays, deletes or publishes, however long it is. */
const isRiskyName = (name: string): boolean =>
  nameReadings(name).some(
    (reading) => !MAIL_MERGE.test(reading) && riskOfReading(reading) !== null,
  );

/** Every item counts: a risky one can sit above the last, as in Delete > All Messages. */
export const isRiskyMenu = (path: ReadonlyArray<string>): boolean =>
  path.some((name) => isRiskyName(name) || isUnreadableName(name)) || isCommittingMenu(path);

const TYPED_INTO = /^(?:text_field|text_area|search_field)$/u;
const PRESSABLE = /^(?:(?:\w+_)?button|link|menu|menu_item|tab|checkbox|radio|switch)$/u;
/** Rows of people and pictures in a gallery: what alphabet they are in, or no name, says nothing. */
const HOLDS_NAMES = /^(?:row|cell|list_item|image|group|text|heading)$/u;
/** Parts of a window that hold others. The keyboard being there says little about where. */
const BACKGROUND = /^(?:group|list|toolbar|window|web_area|menu|other)$/u;
/** A dialog is small. A whole page is not, and its text is not about one button. */
const DIALOG_MAX_ELEMENTS = 60;

/** The text of the largest container around an element that is still the size of a dialog. */
const textAround = (element: PlannerElement, screen: PlannerScreen): ReadonlyArray<string> => {
  const byRef = new Map(screen.elements.map((entry) => [entry.ref, entry]));
  const holdersOf = (entry: PlannerElement) => {
    const found: Array<string> = [];
    let at = entry.parent;
    while (at !== undefined && byRef.has(at) && !found.includes(at)) {
      found.push(at);
      at = byRef.get(at)?.parent;
    }
    return found;
  };
  const inside = Map.groupBy(
    screen.elements.flatMap((entry) => holdersOf(entry).map((holder) => ({ holder, entry }))),
    (pair) => pair.holder,
  );
  const holders = holdersOf(element);
  const dialog = holders.findLast((ref) => (inside.get(ref)?.length ?? 0) <= DIALOG_MAX_ELEMENTS);
  const isWholeWindow = dialog === holders.at(-1) && screen.elements.length <= DIALOG_MAX_ELEMENTS;
  const around = isWholeWindow
    ? screen.elements
    : screen.elements.filter(
        (entry) =>
          entry.parent === element.parent ||
          (dialog !== undefined && (entry.ref === dialog || holdersOf(entry).includes(dialog))),
      );
  return around.flatMap((entry) =>
    entry.ref === element.ref || PRESSABLE.test(entry.role)
      ? []
      : [entry.name, TYPED_INTO.test(entry.role) ? "" : (entry.value ?? "")].filter(Boolean),
  );
};

const commits = (element: PlannerElement, screen: PlannerScreen): boolean =>
  isCommitment(element, screen, () => textAround(element, screen));

/** Whether this sends, pays, deletes or publishes. */
const isHarmful = (element: PlannerElement, screen: PlannerScreen): boolean => {
  if (TYPED_INTO.test(element.role) || isSendToMenu(element)) return false;
  const explains = element.role === "link" && EXPLAINS.test(plainName(element.name));
  if (!explains && isRiskyName(element.name)) return true;
  const saysNothing = !HOLDS_NAMES.test(element.role);
  if (isUnreadableName(element.name)) return saysNothing;
  const name = plainName(element.name);
  // A paper plane or a bin often has no name at all.
  if (name === "") return saysNothing && element.actions.includes("press");
  if (!NEUTRAL.test(name)) return false;
  // A dialog's own title asks its question. A web page's is only the page's name.
  const isPage = (screen.address ?? "").trim() !== "";
  const says = [...textAround(element, screen), ...(isPage ? [] : [screen.title])];
  if (
    says.some((text) => riskOfWarning(text) !== null || isRiskyName(text) || isUnreadableName(text))
  ) {
    return true;
  }
  const isUnread = screen.truncated || (!isPage && screen.elements.length > DIALOG_MAX_ELEMENTS);
  return isUnread && ANSWERS.test(name);
};

/**
 * Whether pressing this element needs the owner's yes. Every role counts, rows and checkboxes too.
 * Only a field to type in is free, because pressing one just puts the cursor there.
 */
export const isRiskyControl = (element: PlannerElement, screen: PlannerScreen): boolean =>
  isHarmful(element, screen) || commits(element, screen);

/** What has the keyboard and takes text: a field, or a box with suggestions that can be typed into. */
const fieldsWithKeyboard = (screen: PlannerScreen): ReadonlyArray<PlannerElement> =>
  screen.elements.filter(
    ({ focused, role, actions }) =>
      focused && (TYPED_INTO.test(role) || (role === "combo_box" && actions.includes("set_text"))),
  );

/** The screen in the shape the rules shared with the desktop read. */
export const wayScreenOf = (screen: PlannerScreen) => ({
  ...screen,
  isWindows: screen.os === "windows",
});

/** What one letter could press on Windows, with Alt or without, and whether nobody can tell. */
export const pressedByKeys = (
  keys: string,
  screen: PlannerScreen,
): { readonly elements: ReadonlyArray<PlannerElement>; readonly isUnclear: boolean } => {
  const [, held = "", letter] =
    /^((?:(?:alt|option|opt|shift)\+)*)(\S)$/iu.exec(keys.replace(/\s/gu, "")) ?? [];
  const { pressed, possible, isUnclear } = pressedByLetters(
    { letters: letter === undefined ? [] : [letter], alt: /alt|opt/iu.test(held) },
    wayScreenOf(screen),
    fieldsWithKeyboard(screen).length > 0,
  );
  return { elements: [...pressed, ...possible], isUnclear };
};

const COMMAND_KEYS = /^(?:cmd|command|meta|super|win|windows|ctrl|control|ctl)$/u;

/**
 * Whether these keys could send, pay, delete, publish or commit the owner, given what has the keyboard. The whole
 * string is read, not only its last key. `isKnownKeys` has already refused names nobody knows.
 */
export const isRiskyKeys = (keys: string, screen: PlannerScreen): boolean => {
  const pressed = keys.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  const has = (key: RegExp) => pressed.some((part) => key.test(part));
  const isPage = (screen.address ?? "").trim() !== "";
  const focused = screen.elements.filter((element) => element.focused);
  const fields = fieldsWithKeyboard(screen);

  const { elements, isUnclear } = pressedByKeys(keys, screen);
  if (isUnclear || elements.some((element) => isRiskyControl(element, screen))) return true;

  // Either of these takes the keyboard out of the field before the next key.
  const moves = has(/^(?:tab|esc|escape)$/u);
  const enter = has(/enter$|^return$/u);
  // The send shortcut of most apps.
  if (enter && has(COMMAND_KEYS)) return true;

  const deletes = has(/delete$|^delete|backspace$|^(?:del|bksp)$/u);
  // Windows deletes a selected file with Ctrl+D too. A browser and a spreadsheet use it for others.
  const deletesFile =
    screen.os === "windows" &&
    has(/^(?:ctrl|control)$/u) &&
    has(/^d$/u) &&
    !isPage &&
    !focused.some((element) => element.role === "cell");
  // What is selected can sit anywhere on the screen, so only a field that has the keyboard is free.
  if ((deletes || deletesFile) && (fields.length === 0 || moves)) return true;

  if (!enter && !has(/^space(?:bar)?$/u)) return false;
  if (focused.some((element) => isRiskyControl(element, screen))) return true;
  if (fields.length > 0 && !moves) {
    // Enter in a field presses its form's button. In a search box it searches.
    if (!enter || fields.some(isSearchField)) return false;
  } else if (!moves) {
    // The keyboard is on something harmless, and the key stays there. On a page that settles it. A
    // window also has a main button, which Enter presses from any other one.
    const settled = focused.some(
      (element) =>
        !BACKGROUND.test(element.role) && (isPage || !enter || !PRESSABLE.test(element.role)),
    );
    if (settled) return false;
  }
  // The list was cut, so what the key would press may be missing from it.
  if (screen.truncated) return true;
  // Nothing here says which form a field belongs to, so every such button on the screen counts.
  // Only a sign-in's field, and one of several lines, never sends a sign-up.
  const signsNobodyUp =
    fields.length > 0 &&
    !moves &&
    fields.every((field) => field.role === "text_area" || isSignInField(field, screen));
  return screen.elements.some(
    (element) =>
      element.enabled &&
      PRESSABLE.test(element.role) &&
      (isHarmful(element, screen) || (!signsNobodyUp && commits(element, screen))),
  );
};
