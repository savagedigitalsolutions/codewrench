const ABBREVIATION_END = /\b(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|e\.g|i\.e|no|fig|approx)\.$/i;
const INITIAL_END = /\b[A-Z]\.$/;

export interface SpokenSentences {
  readonly sentences: ReadonlyArray<string>;
  /** Text after the last certain sentence end. */
  readonly rest: string;
}

/**
 * Takes the complete sentences from text that may still be arriving. An ending at the very edge
 * of the text is left in `rest`, because "4." may still become "4.20".
 */
export function takeSentences(text: string): SpokenSentences {
  const normalized = text.replace(/\s+/g, " ").trimStart();
  const sentences: string[] = [];
  let start = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch !== "." && ch !== "!" && ch !== "?") continue;
    let end = i + 1;
    while (end < normalized.length && /[.!?'"”’)\]]/.test(normalized[end]!)) end += 1;
    // Also skips decimals, versions and web addresses.
    if (normalized[end] !== " ") continue;
    const candidate = normalized.slice(start, end);
    if (ch === "." && (ABBREVIATION_END.test(candidate) || INITIAL_END.test(candidate))) continue;
    sentences.push(candidate);
    start = end + 1;
    i = end;
  }
  return { sentences, rest: normalized.slice(start) };
}

/** Splits complete text at sentence ends, and nowhere else. */
export function splitSentences(text: string): ReadonlyArray<string> {
  const { sentences, rest } = takeSentences(text);
  const last = rest.trim();
  return last ? [...sentences, last] : sentences;
}

/**
 * Splits text only where it is longer than a voice service takes: at sentence ends first, inside a
 * sentence at a clause, and between words when it has no clause.
 */
export function speakablePieces(text: string, limit: number): ReadonlyArray<string> {
  const pieces: string[] = [];
  const add = (sentence: string) => {
    let rest = sentence;
    while (rest.length > limit) {
      const head = rest.slice(0, limit + 1);
      const clause = Math.max(
        ...[", ", "; ", ": ", " – ", " — "].map((mark) => head.lastIndexOf(mark)),
      );
      const space = head.lastIndexOf(" ");
      const end = clause > 0 ? clause + 1 : space > 0 ? space : limit;
      pieces.push(rest.slice(0, end).trimEnd());
      rest = rest.slice(end).trimStart();
    }
    if (rest) pieces.push(rest);
  };
  for (const sentence of splitSentences(text)) {
    const last = pieces.at(-1);
    if (last !== undefined && last.length + 1 + sentence.length <= limit)
      pieces[pieces.length - 1] = `${last} ${sentence}`;
    else add(sentence);
  }
  return pieces;
}

const UNFINISHED_END =
  /(?:[,;:—-]|\.\.\.|…|\b(?:a|an|the|my|your|our|their|his|its|and|or|but|so|because|if|when|while|unless|until|which|who|whose|than|as|of|to|for|from|with|without|into|onto|between|could|would|should|let|let's|i|i'm|we|we're|um|uh|er|hmm|also|maybe))$/i;

/** True when speech stops where a person would normally go on, such as "and" or "send it to". */
export function soundsUnfinished(text: string): boolean {
  // A transcriber often adds a full stop at a pause, so it says nothing about being done.
  const words = text.trim().replace(/(?<!\.)[.]$/, "");
  return UNFINISHED_END.test(words);
}

/**
 * The words that approve a waiting question while Natural Conversation is off.
 * Keep in sync with isDirectedConfirmation in voiceDirectorChanges.ts.
 */
export const directedConfirmation =
  /^(?:hey[ ,]+)?director[ ,]+(?:yes[ ,]+)?(?:confirm(?: (?:it|that))?|go ahead|do it)[.!]?$/i;

const STOP_WORDS =
  "(?:stop(?: it| talking)?|pause|wait|hold on|hang on|never ?mind)(?:,? (?:a|one|just a) (?:second|sec|minute|moment))?";
const STOP_REQUEST = new RegExp(
  `^(?:(?:hey|okay|ok|no|please|director)[,.!]? )*${STOP_WORDS}(?:[,.!]? ${STOP_WORDS})*(?:,? (?:please|director))*[.!?…]*$`,
  "i",
);

/**
 * Nothing but a request to stop talking. It only ever brings silence, so it is harmless from
 * anyone, and it must work when nobody can tell whose voice it was.
 */
export const asksToStop = (text: string) => STOP_REQUEST.test(text.trim());

export interface PlayedSentence {
  readonly text: string;
  readonly playedMs: number;
  /** Length of the audio received so far. */
  readonly audioMs: number;
  /** False while more audio for this sentence may still come. */
  readonly complete: boolean;
}

const CHARACTER_MS = 60;

/** The words that were really played before a reply was cut off, never one more. */
export function heardText(sentences: ReadonlyArray<PlayedSentence>): string {
  const heard: string[] = [];
  for (const { text, playedMs, audioMs, complete } of sentences) {
    if (playedMs <= 0) break;
    if (complete && playedMs >= audioMs) {
      heard.push(text);
      continue;
    }
    const length = complete ? audioMs : Math.max(audioMs, text.length * CHARACTER_MS);
    const reached = text.slice(0, Math.floor(text.length * Math.min(1, playedMs / length)));
    const lastSpace = reached.lastIndexOf(" ");
    if (lastSpace > 0) heard.push(reached.slice(0, lastSpace));
    break;
  }
  return heard.join(" ");
}
