import { clean, parseChangeIntent } from "./voiceDirectorChanges.ts";

/**
 * An open microphone can hear the Director reading a page aloud. Spelling cannot settle what it
 * hears: "Directer, confirm" and "Paws the board" sound like the real words. So while words that
 * are not the Director's own are being spoken, and shortly after, an order that sounds like part
 * of them is taken as the Director's own voice and not as the owner's.
 */
export interface Spoken {
  readonly everything: Sounds;
  /** Less what the model asked the owner: "Shall I pause the board?" invites the same words back. */
  readonly statements: Sounds;
  until: number;
  /** When its sound stopped, or will stop. */
  ends: number;
  /** Not yet stopped or taken over, so `until` can still be corrected to what was really played. */
  playing: boolean;
}
interface Sounds {
  /** The consonants as heard, run together, since a listener hears no spaces. */
  readonly run: string;
  /** Where each word starts in `run`, with the sound of that word. */
  readonly words: ReadonlyArray<{ readonly at: number; readonly sound: string }>;
}

/** Slower than any voice in use, so the guard outlasts speech whose real length is not known. */
const WORD_MS = 400;
/** The voice starting, then the last words being heard, transcribed and sent. */
const AFTER_MS = 8_000;
/** What the device adds before the last of the sound is in the room. */
const LAG_MS = 1_500;
/** Speech that was talked over has already stopped, and a read-back takes longer than this to say. */
const CUT_MS = 3_000;
const SHORT_RUN = 6;
/** A single short word matches a split one ("Dee cline") only when it has this many sounds. */
const SPLIT_WORD = 4;

export const OWN_VOICE =
  "That sounded like my own voice, so I did nothing. If it was you, say my name and ask again.";

/** Questions and navigation change nothing, so they are never held back. */
const LOOKS =
  /^(?:(?:ok|okay|please|now|so|and|can you|could you|would you|will you) )*(?:open|show|view|display|pull up|bring up|go (?:to|back)|take me to|what|what's|who|who's|which|where|when|why|how|is|are|does|did|do (?:we|i)|have (?:we|i)|any|anything|tell me|remind me|look up|find|search|read|next|previous|repeat|say that again|walk me|brief me|catch me up|give me|no|nope|stop|never ?mind|wait|hold on|thanks|thank you)\b/;

/** Withdrawing something can only leave it undone, so these get through like "no" and "stop". */
const TAKES_BACK =
  /^(?:(?:hey|ok|okay|please|now|so|and|no|director) )*cancel(?: that)?(?: please)?$/;

/** English spelling to rough sound: vowels go, and letters that are easily misheard are one. */
const soundOf = (word: string) =>
  word
    .replace(/^(?:kn|gn|pn)/, "n")
    .replace(/^wr/, "r")
    .replace(/^ps/, "s")
    .replace(/mb$/, "m")
    .replace(/tch|ch|sh|[ts]ion/g, "C")
    .replace(/ph/g, "f")
    .replace(/gh/g, "")
    .replace(/dge/g, "j")
    .replace(/c(?=[eiy])|z/g, "s")
    .replace(/x/g, "ks")
    .replace(/[cqg]/g, "k")
    .replace(/d/g, "t")
    .replace(/b/g, "p")
    .replace(/v/g, "f")
    .replace(/[^a-zC0-9]|[aeiouyhw]/g, "");

const soundsOf = (text: string): Sounds => {
  let run = "";
  const words: Array<{ at: number; sound: string }> = [];
  const plain = text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[’']/g, "");
  for (const word of plain.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []) {
    const sound = soundOf(word).replace(/(.)\1+/g, "$1");
    if (sound === "") continue;
    const joined = run.endsWith(sound[0]!);
    words.push({ at: joined ? run.length - 1 : run.length, sound });
    run += joined ? sound.slice(1) : sound;
  }
  return { run, words };
};

/** The fewest edits that turn `wanted` into the beginning of `heard`. */
const editsToStart = (wanted: string, heard: string) => {
  let row = Array.from({ length: heard.length + 1 }, (_, index) => index);
  for (let left = 1; left <= wanted.length; left += 1) {
    const next = [left];
    for (let right = 1; right <= heard.length; right += 1)
      next.push(
        Math.min(
          row[right]! + 1,
          next[right - 1]! + 1,
          row[right - 1]! + (wanted[left - 1] === heard[right - 1] ? 0 : 1),
        ),
      );
    row = next;
  }
  return Math.min(...row);
};

/** True when the whole of `text` sounds like one stretch of what was spoken. */
const soundsLikePartOf = (text: string, spoken: Sounds): boolean => {
  const said = soundsOf(text);
  const first = said.words[0]?.sound;
  if (first === undefined) return false;
  // A few sounds match by chance ("pause it" and "past"), so a short order must match by word, or
  // fill several words exactly: "Dee cline it" is "Decline it" split in another place.
  if (said.run.length < SHORT_RUN) {
    const splits = said.words.length > 1 || said.run.length >= SPLIT_WORD;
    return spoken.words.some(
      ({ at }, start) =>
        said.words.every((word, index) => spoken.words[start + index]?.sound === word.sound) ||
        (splits &&
          spoken.run.startsWith(said.run, at) &&
          spoken.words
            .slice(start + 1)
            .some((word) => word.at + word.sound.length === at + said.run.length)),
    );
  }
  const allowed = Math.floor(said.run.length / SHORT_RUN);
  return spoken.words.some(
    ({ at }) =>
      spoken.run.startsWith(first, at) &&
      editsToStart(said.run, spoken.run.slice(at, at + said.run.length + allowed)) <= allowed,
  );
};

/** Its own prompt is no echo to guard against: a "Director, confirm" after it is the answer. */
const everythingIn = (text: string) =>
  soundsOf(text.replace(/\bsay\s+["“']?director, confirm\b/gi, " "));

/** Notes words the Director is about to say that came from a page, a thread, a note or the model. */
export const speaks = (
  recent: Spoken[],
  text: string,
  now: number,
  worded: "read" | "model",
): void => {
  const words = text.split(/\s+/).length;
  recent.push({
    everything: everythingIn(text),
    statements: soundsOf(worded === "model" ? text.replace(/[^.!?…]*\?/g, " ") : text),
    until: now + words * WORD_MS + AFTER_MS,
    ends: now + words * WORD_MS,
    playing: true,
  });
};

/**
 * Sound made here lasts until `end`, which may be longer than the estimate. It never shortens the
 * guard, because the device may have read the words out itself, later and slower.
 */
export const played = (recent: ReadonlyArray<Spoken>, end: number): void => {
  for (const spoken of recent)
    if (spoken.playing) {
      spoken.until = Math.max(spoken.until, end + AFTER_MS);
      spoken.ends = end;
    }
};

/** The owner took over, so earlier speech stops and only its last words can still arrive. */
export const cutShort = (recent: Spoken[], now: number): void => {
  const live = recent.filter((spoken) => spoken.until > now);
  for (const spoken of live) {
    spoken.until = Math.min(spoken.until, now + CUT_MS);
    spoken.ends = Math.min(spoken.ends, now);
    spoken.playing = false;
  }
  recent.splice(0, recent.length, ...live);
};

/** Whether words that began at `from` can hold any of this. Later than that, a person said them. */
export const mayEcho = (recent: ReadonlyArray<Spoken>, from: number, lag = LAG_MS): boolean =>
  recent.some((spoken) => from <= spoken.ends + lag);

/**
 * Whether any of this can still be in the room, for words said until `to`. Without that time the
 * words may have waited to be sent, so they are only a person's once all of it is long over.
 */
export const maySound = (
  recent: ReadonlyArray<Spoken>,
  to: number | undefined,
  now: number,
): boolean =>
  to === undefined ? recent.some((spoken) => now < spoken.until) : mayEcho(recent, to);

/**
 * True when an order is more likely the Director's own voice than the owner's. The owner can
 * always get through by saying the Director's name, unless the name was in what was read out.
 */
export const isOwnVoice = (
  recent: ReadonlyArray<Spoken>,
  text: string,
  confirms: boolean,
  now: number,
): boolean => {
  if (!confirms && TAKES_BACK.test(clean(text))) return false;
  if (!confirms && LOOKS.test(clean(text)) && parseChangeIntent(text) === null) return false;
  return recent.some(
    (spoken) =>
      now < spoken.until &&
      soundsLikePartOf(text, confirms ? spoken.everything : spoken.statements),
  );
};

/** A transcript writes one short word in many ways, and sound cannot tell "yes" from "is". */
const spelled = (text: string) =>
  clean(text)
    .replaceAll("'", " ")
    .replace(/\ball right\b/g, "alright")
    .replace(/\bok\b/g, "okay")
    .replace(/\b(?:yeah|yea|yep|yup|yah|ya)\b/g, "yes");

/** "Yes" has one sound, which is somewhere in anything: such words are told apart by spelling. */
export const tooShortToTell = (heard: string): boolean => soundsOf(heard).run.length < SHORT_RUN;

/** The same words, however the transcript spelled them. */
export const sameWords = (one: string, other: string): boolean =>
  spelled(one) === spelled(other) ||
  (!tooShortToTell(one) && soundsOf(one).run === soundsOf(other).run);

const TAIL_WORDS = 6;
/** What of a reply can still be in the room once it has ended. */
export const lastWords = (reply: string): string =>
  reply.trim().split(/\s+/).slice(-TAIL_WORDS).join(" ");

/**
 * True when a question heard just after a reply is part of that reply. It is asked of everything
 * the Director said, so a few sounds are not enough here: "how so" sounds like many small words.
 */
export const isEchoOf = (spoken: string, heard: string): boolean => {
  const words = spelled(heard);
  const reply = ` ${spelled(spoken)} `;
  if (reply.includes(` ${words} `)) return true;
  const each = words.split(" ");
  if (each.length >= 4 && each.every((word) => reply.includes(` ${word} `))) return true;
  return soundsOf(heard).run.length >= SHORT_RUN && soundsLikePartOf(heard, soundsOf(spoken));
};

const GO_AHEADS = ["confirm", "confirm it", "confirm that", "go ahead", "do it"].flatMap(
  (words) => [`Director, ${words}`, `Director, yes, ${words}`],
);
/** Read out before a question, this text would make the owner's own go-ahead sound like an echo. */
export const soundsLikeGoAhead = (text: string): boolean => {
  const spoken = everythingIn(text);
  return GO_AHEADS.some((words) => soundsLikePartOf(words, spoken));
};
