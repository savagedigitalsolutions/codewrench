import {
  normalizeKeys,
  type PlannerAction,
  type PlannerScreen,
  pressMethod,
} from "./ComputerPlannerActions.ts";

export type DoubleCheck =
  | { readonly agreed: true; readonly action: PlannerAction }
  | { readonly agreed: false; readonly reason: "no_answer" | "different" };

/**
 * Typed text has to be the same, letter for letter. Only the first letter's case, one closing full
 * stop and the space around it may differ, because models change those without meaning anything.
 */
const typedText = (text: string) => {
  const trimmed = text.trim().replace(/(?<!\.)\.$/u, "");
  return trimmed.slice(0, 1).toLowerCase() + trimmed.slice(1);
};
const plainName = (name: string) => name.trim().replace(/…$/u, "").toLowerCase();
/**
 * Case means nothing in a site's name and can mean everything after it. A plain and a secure
 * address are two places. One without either is taken as secure, which is how it is opened.
 */
const plainTarget = (target: string) => {
  const trimmed = target.trim();
  const site =
    /^(?:(https?):\/\/)?(?:www\.)?((?:[\w-]+\.)+[\w-]+(?::\d+)?)(?=[/?#]|$)(.*)$/isu.exec(trimmed);
  if (site === null) return trimmed.replace(/(?<=.)[/\\]+$/u, "");
  const [, scheme = "https", host = "", rest = ""] = site;
  return `${scheme.toLowerCase()}://${host.toLowerCase()}${rest.replace(/\/+$/u, "")}`;
};

/** What an answer would do, without the words it says to the owner. */
const effectOf = (action: PlannerAction, screen: PlannerScreen): ReadonlyArray<string> => {
  switch (action.action) {
    case "press_element": {
      const element = screen.elements.find((entry) => entry.ref === action.ref);
      const method = element === undefined ? null : pressMethod(element, action.how);
      return [action.ref, method ?? `unsupported ${action.how ?? "press"}`];
    }
    case "set_element_text":
      return [action.ref, typedText(action.text)];
    case "choose_menu":
      return action.path.map(plainName);
    case "press_keys":
      return [normalizeKeys(action.keys)];
    case "launch_app":
      return [plainName(action.app)];
    case "open_target":
      return [plainTarget(action.target)];
    case "focus_window":
      return [action.windowId];
    case "confirm":
      return [action.ref ?? "none"];
    // Asking, finishing and looking around change nothing, so what they say or search for is free.
    default:
      return [];
  }
};

/**
 * Compares the model's plain answer with its answer after thinking. An action goes ahead only when
 * both would do the same thing; otherwise the owner is asked. One side that only wants to look or
 * scroll while the other acts is a disagreement too. The plain answer is the one that is returned,
 * and it still has to pass `checkPlannerAction`.
 */
export const doubleCheck = (
  plain: PlannerAction | null,
  thinking: PlannerAction | null,
  screen: PlannerScreen,
): DoubleCheck => {
  if (plain === null || thinking === null) return { agreed: false, reason: "no_answer" };
  const same =
    plain.action === thinking.action &&
    JSON.stringify(effectOf(plain, screen)) === JSON.stringify(effectOf(thinking, screen));
  return same ? { agreed: true, action: plain } : { agreed: false, reason: "different" };
};
