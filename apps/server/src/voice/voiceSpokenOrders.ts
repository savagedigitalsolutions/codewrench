import { clean, isDirectedConfirmation, parseChangeIntent } from "./voiceDirectorChanges.ts";
import { isAddressed, soundsLikeDictation, soundsLikeRequest } from "./voiceDirectorListener.ts";
import { plainSpeech } from "./voiceMemoryText.ts";
import { parseRecallIntent } from "./voiceRecallIntent.ts";

/**
 * Notes, pages and threads are read out near an open microphone, so words that the listener would
 * take as an order must never be spoken: they could come back as the owner's own. What counts as
 * an order is decided by the listener's own functions, so the two cannot drift apart.
 */

const LEFT_OUT = "I left out a line that is worded as an order.";
const STEPS = "The rest is mostly steps, so it is better read on screen.";
const INVISIBLE = /\u00AD|\u200B|\u200C|\u200D|\u200E|\u200F|\u2060|\uFEFF/g;
/** "Director" and a go-ahead with anything, or nothing, between them. */
const DIRECTED =
  /\bdirector\s*[,:][^\p{L}\p{N}]*[\p{L}\p{N}]|\bdirector[^\p{L}\p{N}]*(?:(?:yes|please)[^\p{L}\p{N}]*)?(?:confirm|go[^\p{L}\p{N}]*ahead|do[^\p{L}\p{N}]*it)\b/iu;
/** Orders about everything at once, or about "it", which no single parser below claims. */
const BLANKET =
  /^(?:(?:please|now|then|and|so) )*(?:approve|confirm|reject|cancel|delete|remove|merge|deploy|release|send|pay|start|stop|retry) (?:everything|all|any|it|them|this|that|these|those|the (?:oldest|newest|first|last|next|whole))\b/;
/** Verbs that change something. "Send me the name" and "Start by checking" ask for nothing. */
const CHANGE =
  /^(?:(?:please|now|then|and|so|just|ok|okay) )*(?:(?:can|could|would|will) you (?:please )?)?(?:approve|decline|reject|cancel|pause|resume|retry|assign|reassign|delegate|dispatch|create|delete|remove|buy|pay|send|deploy|merge|message|email|draft|write|run|mark|add|move|switch|start|stop|launch|build|fix)\b(?! (?:me|by)\b)/;
/** After a comma these are as often a list ("texts, email and calls"), unless a target follows. */
const LISTED =
  /^(?:(?:please|now|then|and|so|just|ok|okay) )*(?:message|email|draft|write|run|mark|add|move|switch|start|stop|launch|build|fix|type|dictate)\b(?! (?:the|an?|my|our|your|his|their|this|that|these|those|it|him|her|them|all|every|everything|everyone|another|one|exactly)\b)/;
/** A pause a listener could take for the start of a new utterance. Commas are weighed apart. */
const PAUSE =
  /[^\p{L}\p{N}\s'’,./&%$#@+-]+|\.(?=\s|\p{L}|$)|(?<=^|\s)['’-]+|-+(?=\s|$)|-{2,}|(,)/gu;

/** Words that only lead in, so what follows the comma is the sentence itself and not a list. */
const LEAD_IN =
  /^(?:sure|then|right|ok|okay|well|yes|yeah|yep|alright|all right|great|good|fine|perfect|oh|so|and|now|next|first|second|also|finally|anyway|please|thanks)(?: (?:then|so|now|thanks|please))?$/;

const normal = (text: string) => text.normalize("NFKC").replace(INVISIBLE, "");

/** Words that would change the board, the notes or a waiting question if they were heard. */
const commands = (words: string): boolean => {
  // The name alone is no order; with the next line it may become one.
  if (isAddressed(words) && !/^(?:hey |ok |okay )?director$/.test(clean(words))) return true;
  if (isDirectedConfirmation(words) || BLANKET.test(clean(words))) return true;
  if (soundsLikeDictation(words)) return true;
  const kind = parseRecallIntent(words, 0)?.kind;
  if (kind === "forget" || kind === "forget_last" || kind === "remember") return true;
  const change = parseChangeIntent(words)?.tool;
  return change !== undefined && change !== "dispatch_item";
};

/** The words from each pause to the end, since the microphone may open at any of them. */
const startsOf = (sentence: string) => [
  { words: sentence, afterComma: false },
  ...[...sentence.matchAll(PAUSE)].map((found) => ({
    words: sentence.slice(found.index + found[0].length).trim(),
    afterComma:
      found[1] !== undefined &&
      !LEAD_IN.test(
        clean(
          sentence
            .slice(0, found.index)
            .split(/[.!?…:;,]/)
            .at(-1) ?? "",
        ),
      ),
  })),
];

const orderWhen =
  (asks: (words: string) => boolean) =>
  (raw: string): boolean => {
    const sentence = normal(raw).trim();
    return (
      DIRECTED.test(sentence) ||
      startsOf(sentence).some(({ words, afterComma }) =>
        afterComma
          ? !LISTED.test(clean(words)) && (commands(words) || CHANGE.test(clean(words)))
          : commands(words) || asks(words),
      )
    );
  };
const isOrder = orderWhen(soundsLikeRequest);
/** Only what would change something. "Give me a moment" and "Go to the board" do not. */
const isChange = orderWhen((words) => CHANGE.test(clean(words)));

/** Two harmless pieces can make an order together: "Ask the Director." "Confirm." */
const joinOrders = (left: string, right: string) => {
  const tail = startsOf(normal(left)).findLast((start) => start.words !== "");
  const joined = `${tail?.words ?? ""} ${normal(right)}`;
  return DIRECTED.test(joined) || commands(joined);
};

const sentencesOf = (text: string) =>
  text
    .split(/[\r\n\u2028\u2029]+|(?<=[.!?…]["'”’)\]*_]*)\s+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== "");

const harmless = (
  sentences: ReadonlyArray<string>,
  order: (sentence: string) => boolean,
): ReadonlyArray<string> => {
  const orders = sentences.map(order);
  // An order goes for what it says itself, so a whole sentence beside it stays. A scrap goes too.
  const scrap = (index: number) => clean(sentences[index]!).split(" ").length <= 2;
  const joined = (left: number) =>
    left >= 0 &&
    left + 1 < sentences.length &&
    (!orders[left] || scrap(left + 1)) &&
    (!orders[left + 1] || scrap(left)) &&
    joinOrders(sentences[left]!, sentences[left + 1]!);
  const kept = sentences.filter(
    (_, index) => !orders[index] && !joined(index - 1) && !joined(index),
  );
  // Leaving one out makes new neighbours.
  return kept.length === sentences.length ? kept : harmless(kept, order);
};

const withLeftOut = (kept: string, notice = LEFT_OUT) =>
  kept === "" ? notice : `${/[.!?…]["'”’)]*$/.test(kept) ? kept : `${kept}.`} ${notice}`;

const lessOrders = (order: (sentence: string) => boolean) => (text: string) => {
  const sentences = sentencesOf(text);
  const kept = harmless(sentences, order);
  return kept.length === sentences.length ? text : withLeftOut(kept.join(" "));
};
/** The text as it is, less any sentence that would be heard as an order. */
export const withoutOrders: (text: string) => string = lessOrders(isOrder);
/** The same for the Director's own answers, where everyday phrases have to survive. */
export const withoutChanges: (text: string) => string = lessOrders(isChange);
/** Only what the listener itself would act on, for an answer that owes nothing to a note. */
export const withoutCommands: (text: string) => string = lessOrders((raw) => {
  const sentence = normal(raw).trim();
  return DIRECTED.test(sentence) || startsOf(sentence).some(({ words }) => commands(words));
});

/** Written text as one line of plain speech, checked before its lines and markup are flattened. */
export const plainWithoutOrders = (text: string, max: number): string => {
  const sentences = sentencesOf(
    text
      .replace(/```[\s\S]*?(?:```|$)/g, "\n")
      .replace(/^(?:\s*(?:#{1,6}|[-*+>]|\d+[.)])\s+)+/gm, ""),
  );
  const kept = harmless(
    sentences,
    (sentence) => isOrder(sentence) || isOrder(plainSpeech(sentence, Infinity)),
  );
  const dropped = sentences.length - kept.length;
  const speech = plainSpeech(kept.join(" "), max);
  if (dropped === 0) return withoutOrders(speech);
  // A how-to page is nearly all orders, and what is left of it must not pass for the whole.
  return withLeftOut(speech, dropped > 2 && dropped > kept.length ? STEPS : LEFT_OUT);
};

export const spokenTitle = (title: string, most = 80): string => {
  const plain = plainSpeech(title, most);
  const words = normal(plain);
  // A title is said inside a sentence, so only a real command in it matters. One that ends in the
  // Director's name would address whatever is read after it.
  return DIRECTED.test(words) ||
    /\bdirector[^\p{L}\p{N}]*$/iu.test(words) ||
    startsOf(words).some((start) => commands(start.words))
    ? "untitled"
    : plain;
};

/** True for "Launch the gallery": an ordinary verb that would be heard as a request on its own. */
export const isPlainRequest = (text: string): boolean =>
  /^\p{L}/u.test(text) &&
  !/^(?:what|how|who|can|could|would|will|you|just|please|ok|okay|now|so|and|have)\b/i.test(text) &&
  !startsOf(normal(text)).some((start) => commands(start.words)) &&
  (soundsLikeRequest(text) || parseChangeIntent(text) !== null);
