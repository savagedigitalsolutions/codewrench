import { clean, neverByVoice } from "./voiceDirectorChanges.ts";
import { contentWords } from "./voiceMemoryText.ts";

/** Words that ask politely, point or fill, and so never add to what a shortcut already does. */
const FILLER = new Set(
  (
    "ok okay yes yeah sure so and now hey hi please just also then well actually um uh director the a an " +
    "can could would will may you i we me us to for up again too thanks thank real quick right here there " +
    "go ahead able are is it possible like want wanna need let let's lets"
  ).split(" "),
);

/** What a sentence says beyond `known`. Empty only when a shortcut accounts for all of it. */
export const leftover = (text: string, known: RegExp): ReadonlyArray<string> =>
  clean(text)
    .split(" ")
    .filter((word) => word !== "" && !FILLER.has(word) && !known.test(word));

const ORDER =
  "(?:add|approve|ask|assign|book|bring|build|buy|call|cancel|change|check|close|create|decline|delete|draft|email|find|fix|forget|get|give|go|have(?! (?:you|we|i|they)\\b)|launch|let|look|make|mark|message|move|open|pause|play|post|publish|pull|put|read|reject|remember|remind|remove|rename|reply|reschedule|resume|retry|review|run|save|schedule|send|set|show|start|stop|switch|take|tell|text|turn|update|write)";
const LATER_STEP = new RegExp(
  `^(.+?)[,.;]?\\s+(?:and|then|after that)[,]?\\s+(?:(?:then|also|please|just|after that)[,]?\\s+)*(${ORDER}\\b.*?)[\\s.!?]*$`,
  "is",
);
/** What people say on the way to an order. "Okay then, open it" and "Go and check it" are one thing to do. */
const LEAD_IN_WORD =
  "(?:ok|okay|so|and|then|now|right|alright|all right|well|yes|yeah|yep|sure|great|good|perfect|cool|fine|thanks|hey|hi|hello|oh|um|uh|hmm|first|next|also|anyway|please|director|can|could|will|would|you|just|after that)";
const NOT_A_STEP = new RegExp(
  `^(?:${LEAD_IN_WORD}(?: |$))*(?:go|go ahead|come|come on|try|wait)?$`,
);

/** "Open the gallery and then tell Sam": the first thing asked for, and the order joined to it. */
export const laterStep = (
  text: string,
): { readonly first: string; readonly rest: string } | null => {
  const found = LATER_STEP.exec(text.trim());
  if (!found) return null;
  // "Okay then, open the gallery and tell Sam" has its second order further on.
  return NOT_A_STEP.test(clean(found[1]!))
    ? laterStep(found[2]!)
    : { first: found[1]!, rest: found[2]! };
};

/** "Cancel it and move on" asks for one thing. The rest only says that the talk can continue. */
const MOVES_ON =
  /^(?:(?:let's|let us|we can|just) )*(?:(?:move|go|carry|keep|get) (?:on|going|moving)|continue|call it (?:a day|done|good)|forget (?:it|about it|that|about that)|leave it (?:there|at that)|stop there)(?: (?:to|with) (?:the )?(?:next(?: one| item| thing)?|rest))?(?: (?:now|then|please|for now))*$/;

const SPOKEN_STEP_CHARS = 80;
/** Said when only the first of two orders was handled. A password is never read back. */
export const notDoneYet = (rest: string): string =>
  neverByVoice(rest) === "secrets" || rest.length > SPOKEN_STEP_CHARS
    ? "I haven't done the rest of what you asked yet."
    : `I haven't done the other part yet: ${rest}.`;

/** The later order when what was decided and said holds less than half of its words. */
export const stepNotDone = (text: string, done: string): string | null => {
  const rest = laterStep(text)?.rest;
  if (rest === undefined || MOVES_ON.test(clean(rest))) return null;
  const wanted = contentWords(rest);
  const had = new Set(contentWords(done));
  return wanted.filter((word) => had.has(word)).length * 2 < wanted.length ? rest : null;
};
