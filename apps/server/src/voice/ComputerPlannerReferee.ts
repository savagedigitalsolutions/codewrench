import type { PlannerAction } from "./ComputerPlannerActions.ts";
import { isReadable, type TokenChance } from "./ComputerPlannerChances.ts";
import {
  buildPlannerPrompt,
  describeControls,
  type PlannerInput,
} from "./ComputerPlannerPrompt.ts";

/**
 * Settles two quick answers that differ, or that agree without being sure. Choosing between a few
 * steps is easier for the model than finding one, and it answers with a single letter, so the
 * chance of that letter says how clear the choice was.
 */

export type RefereePick = {
  readonly pick: PlannerAction | "ask" | "none";
  readonly chance: number;
};

/** Everything the model or the screen wrote goes in quoted, so a line break cannot add an option. */
const quote = (text: string) => JSON.stringify(text);

/** What an action does, in words a person would use. */
const inWords = (action: PlannerAction, lineOf: (ref: string) => string | null): string => {
  const control = (ref: string) => lineOf(ref) ?? quote(ref);
  switch (action.action) {
    case "press_element":
      return `press ${control(action.ref)}`;
    case "set_element_text":
      return `make ${control(action.ref)} say ${quote(action.text)}`;
    case "press_keys":
      return `press the shortcut ${quote(action.keys)}`;
    case "choose_menu":
      return `choose the menu item ${action.path.map(quote).join(" > ")}`;
    case "launch_app":
      return `open the app ${quote(action.app)}`;
    case "open_target":
      return `open ${quote(action.target)}`;
    case "focus_window":
      return `switch to the window ${quote(action.windowId)}`;
    case "confirm":
      return `ask for a yes first, because this sends, pays, deletes or publishes: ${action.ref === null ? quote(action.say) : control(action.ref)}`;
    case "done":
      return "do nothing, because it is already the way the owner wants it";
    case "ask":
      return "ask the owner, because more than one thing fits the words equally well, or it is not clear what is meant";
    default:
      return "look for something that is not in the list";
  }
};

const LETTERS = "ABCDEFGH";
const NONE = "none of these is right";
/** How many alternatives to its letter the server is asked for. Fewer than that cannot be read. */
const ALTERNATIVES = 10;

export interface Referee {
  readonly options: ReadonlyArray<PlannerAction | "none">;
  readonly body: object;
}

/**
 * The question comes behind the planner's own prompt, which the server has read already. The order
 * matters: with asking before the actions, the model picks one of two things that fit equally well.
 */
export const buildRefereeRequest = (
  input: PlannerInput,
  candidates: ReadonlyArray<PlannerAction>,
): Referee => {
  const lineOf = describeControls(input.screen);
  const isAsk = ({ action }: PlannerAction) => action === "ask";
  const options = [
    ...candidates.filter((action) => !isAsk(action)),
    candidates.find(isAsk) ?? ({ action: "ask", say: "" } as const),
    "none" as const,
  ];
  if (options.length > LETTERS.length) {
    throw new RangeError(`${options.length} options, but only ${LETTERS.length} letters`);
  }
  const { system, user } = buildPlannerPrompt(input);
  const question = [
    user,
    "",
    "This time do not write JSON. Which of these is the right next step?",
    ...options.map(
      (option, nth) => `${LETTERS[nth]}. ${option === "none" ? NONE : inWords(option, lineOf)}`,
    ),
    "Answer with one letter.",
  ].join("\n");
  return {
    options,
    body: {
      model: "qwen4-35b-a3b",
      stream: false,
      cache_prompt: true,
      temperature: 0,
      max_tokens: 1,
      chat_template_kwargs: { enable_thinking: false },
      logprobs: true,
      top_logprobs: ALTERNATIVES,
      messages: [
        { role: "system", content: system },
        { role: "user", content: question },
      ],
    },
  };
};

/**
 * The option the model wrote and the chance of its letter, or null when it wrote something else or
 * the chances cannot be read. It is the letter's own chance: what the model would rather have
 * written than any letter counts against the choice.
 */
export const readReferee = (
  options: Referee["options"],
  chances: ReadonlyArray<TokenChance>,
): RefereePick | null => {
  const written = chances[0]?.token.trim();
  const tops = chances[0]?.top_logprobs ?? [];
  if (tops.length < ALTERNATIVES || !tops.every(isReadable)) return null;
  const chanceOf = (letter: string | undefined) =>
    tops
      .filter(({ token }) => token.trim() === letter)
      .reduce((sum, { logprob }) => sum + Math.exp(logprob), 0);
  const nth = options.findIndex((_, index) => LETTERS[index] === written);
  const option = options[nth];
  const chance = chanceOf(LETTERS[nth]);
  // The likeliest letter has to be the one it wrote.
  if (option === undefined || options.some((_, index) => chanceOf(LETTERS[index]) > chance)) {
    return null;
  }
  return {
    pick: option === "none" ? option : option.action === "ask" ? "ask" : option,
    chance,
  };
};
