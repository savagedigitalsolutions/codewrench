import type { VoiceDirectorTurn } from "@t3tools/contracts";
import { asOrder, isAddressed, sayBack, soundsAgreed } from "./voiceDirectorListener.ts";
import { isDirectedConfirmation, isYes, neverByVoice } from "./voiceDirectorChanges.ts";
import { isEchoOf, sameWords } from "./voiceOwnEcho.ts";

/** Said to an answer whose question this server no longer has. True whatever became of it. */
export const LOST_QUESTION =
  "We were cut off, and I don't have what you were answering any more. What would you like me to do?";
/**
 * Said once, before the first answer on a call opened again. A dictation, a run through the list or
 * an offer went with the old server, and the person may still be in the middle of it.
 */
export const CUT_OFF =
  "We were cut off for a moment, so tell me again if you were in the middle of something.";
/** The same, to a computer command that could have been part of a dictation. */
export const CUT_OFF_COMMAND = "We were cut off for a moment. Say that again if you want it done.";
/** A computer command that was sent again and may have been carried out the first time. */
export const MAYBE_DONE =
  "The connection dropped, so I may already have done that. Say it again if you still want it.";

/** Why the words being answered may lead to an answer, but not yet to anything being done. */
export interface Doubt {
  /** They were sent before, and may have been carried out then. */
  readonly sentBefore: boolean;
  /** They are the first on a call opened again, and could have been meant for what was lost. */
  readonly cutOff: boolean;
}

/** An order the Director asked about. A yes to `ask` runs `order`. */
export interface Offer {
  readonly ask: string;
  readonly order: string;
  /** The connection dropped, so the order may have been carried out already or been cut short. */
  readonly afterDropout?: boolean;
}

const ENDED_CALLS = 100;

/** Calls that hung up. A turn that comes in late must not open them again. */
export const endedCalls = () => {
  const ended = new Set<string>();
  return {
    has: (callId: string) => ended.has(callId),
    add: (callId: string) => {
      ended.add(callId);
      if (ended.size > ENDED_CALLS) ended.delete(ended.values().next().value!);
    },
  };
};

/** These words answer something said before, so on a call opened again they mean nothing. */
export const answersEarlier = ({ text = "", tapped, unheard }: VoiceDirectorTurn): boolean =>
  tapped !== undefined ||
  unheard === true ||
  isYes(text) ||
  isDirectedConfirmation(text) ||
  soundsAgreed(text);

/**
 * True when the words are the order that `offer` read back, without the question around it. Saying
 * it again is no yes to that question, but it does ask for an answer.
 */
export const saysOrderAgain = (offer: Offer, text: string): boolean => {
  const order = asOrder(text);
  return order !== null && offer.ask === sayBack(offer.order) && sameWords(offer.order, order);
};

const wordsOf = (text: string) => (asOrder(text) ?? "").split(/\s+/).slice(1);
/** True when the words are the question of `offer`, or its end with more than the order. */
export const asksOfferItself = (offer: Offer, text: string): boolean => {
  const heard = wordsOf(text);
  const order = wordsOf(offer.order);
  // "Look into it now" only adds to the order. The question has its own words in front.
  if (heard.length <= order.length || sameWords(heard[0]!, order[0]!)) return false;
  if (!isEchoOf(offer.ask, heard.join(" "))) return false;
  if (!isAddressed(text)) return true;
  // The name makes it an order, unless what follows the name is clearly how the question begins.
  const front = heard.slice(0, heard.length - order.length);
  return front.length > 1 && isEchoOf(offer.ask, front.join(" "));
};

/**
 * Reads back an order that is in doubt. A yes to `offer` runs it.
 * Without a live answer nothing can be offered, so the person says it again.
 */
export const readBackAgain = (text: string, live: boolean, { sentBefore, cutOff }: Doubt) => {
  const order = asOrder(text);
  const ask = !live || order === null || neverByVoice(order) === "secrets" ? null : sayBack(order);
  // On a call opened again CUT_OFF comes first, and says that the connection dropped.
  const why = !sentBefore
    ? ""
    : cutOff
      ? "I may already have done that. "
      : "The connection dropped, so I may already have done that. ";
  if (ask !== null && order !== null)
    return { speech: `${why}${ask}`, offer: { ask, order, afterDropout: true } };
  const again = sentBefore
    ? "Say it again if you still want it."
    : "Say that again if you want it done.";
  return { speech: `${why}${again}`, offer: null };
};
