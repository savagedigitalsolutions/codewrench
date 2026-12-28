/**
 * Sums a person says out loud, worked out here because a small model gets them wrong. Only a whole
 * sentence that is one sum is taken. Everything else is left to whoever answers next.
 */
const SMALL =
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
    " ",
  );
const TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const SCALES: Readonly<Record<string, number>> = { hundred: 100, thousand: 1_000, million: 1e6 };

/** "4,200", "$4.2 thousand", "forty two" or "two hundred and fifty". Null for anything else. */
const readNumber = (words: string): number | null => {
  const text = words
    .trim()
    .replace(/^\$\s*/, "")
    .replace(/\s+(?:dollars|bucks)$/, "");
  const digits =
    /^(\d{1,3}(?:,\d{3})+|\d{1,12})(\.\d{1,6})?(?:\s*(hundred|thousand|million|k))?$/.exec(text);
  if (digits) {
    const [, whole = "", part = "", scale] = digits;
    const value = Number(whole.replaceAll(",", "") + part);
    const all = value * (scale === "k" ? 1_000 : scale ? SCALES[scale]! : 1);
    // Beyond this a number is rounded before it is counted with, so the answer would be wrong.
    return all <= Number.MAX_SAFE_INTEGER ? all : null;
  }
  let total = 0;
  let group = 0;
  /** What the word before was worth, so "two three" and "twenty fifty" are no numbers. */
  let last = Number.POSITIVE_INFINITY;
  /** Millions come before thousands, and each of them once. */
  let above = Number.POSITIVE_INFINITY;
  const parts = text.split(/[\s-]+/);
  for (const [index, word] of parts.entries()) {
    if (word === "and" && last === 100 && index < parts.length - 1) continue;
    if (word === "a" && index === 0 && parts.length > 1 && SCALES[parts[1]!]) {
      group = 1;
      last = 1;
      continue;
    }
    const small = SMALL.indexOf(word);
    const ten = TENS.indexOf(word);
    const scale = SCALES[word];
    if (small >= 0) {
      if (last <= 19 || (last < 100 && small > 9) || (small === 0 && parts.length > 1)) return null;
      group += small;
      last = small;
    } else if (ten >= 0) {
      if (last < 100) return null;
      group += (ten + 2) * 10;
      last = (ten + 2) * 10;
    } else if (scale === 100) {
      if (group < 1 || group > 99) return null;
      group *= 100;
      last = 100;
    } else if (scale !== undefined) {
      if (group === 0 || scale >= above) return null;
      total += group * scale;
      group = 0;
      above = scale;
      last = Number.POSITIVE_INFINITY;
    } else return null;
  }
  return total + group;
};

const ASKS =
  /^(?:(?:hey|hi|ok|okay|so|and|well|please|director|um|uh)[,\s]+)*(?:(?:can|could) you (?:tell me |work out |calculate )?|tell me |calculate |work out )?(what(?:['’]s| is| are)|how much(?:['’]s| is| are)|calculate|work out)?\s*(.+?)(?:[,\s]+(?:please|equal|equals))?[\s?.!]*$/i;
/** Signs alone also write a score, a size, a date or a phone number: "9 - 5", "2 x 4", "12 / 25". */
const IS_ASKED = /\b(?:calculate|work out|equals?)\b/i;
const PERCENT = /^(.+?)\s*(?:%|per ?cent)\s+(?:of|off(?: of)?)\s+(.+)$/;
const OFF = /(?:%|per ?cent)\s+off\b/;
// Without spaces, "555-1234" and "24/7" are no sums.
const SUM =
  /^(.+?)(?:\s+(plus|minus|times|multiplied by|divided by|over|[-/÷x×*+])\s+|\s*([+×*÷])\s*)(.+)$/;

const spoken = (value: number): string | null => {
  if (!Number.isFinite(value) || Math.abs(value) >= 1e15) return null;
  const rounded = Number(value.toFixed(2));
  const words = Math.abs(rounded).toLocaleString("en-US", { maximumFractionDigits: 2 });
  const about = Math.abs(rounded - value) > 1e-9 * Math.max(1, Math.abs(value));
  return `${about ? "about " : ""}${rounded < 0 ? "minus " : ""}${words}`;
};

/** The answer to a sum, as it is said, or null when the words are not one whole sum. */
export const answerSum = (sentence: string): string | null => {
  const [, lead, words] = ASKS.exec(sentence.trim()) ?? [];
  const asked = words?.toLowerCase();
  if (asked === undefined) return null;
  const money = /\$|\b(?:dollars|bucks)\b/.test(asked);
  const say = (value: number) => {
    const words = spoken(value);
    if (words === null) return null;
    return `That's ${words}${money ? " dollars" : ""}.`;
  };
  const percent = PERCENT.exec(asked);
  if (percent) {
    const part = readNumber(percent[1]!);
    const whole = readNumber(percent[2]!);
    if (part === null || whole === null) return null;
    const share = (whole * part) / 100;
    return say(OFF.test(asked) ? whole - share : share);
  }
  const sum = SUM.exec(asked);
  if (!sum) return null;
  const inWords = /^[a-z]{2}/.test(sum[2] ?? "");
  if (!inWords && lead === undefined && !IS_ASKED.test(sentence)) return null;
  const left = readNumber(sum[1]!);
  const right = readNumber(sum[4]!);
  if (left === null || right === null) return null;
  switch (sum[2] ?? sum[3]) {
    case "plus":
    case "+":
      return say(left + right);
    case "minus":
    case "-":
      return say(left - right);
    case "divided by":
    case "over":
    case "/":
    case "÷":
      return right === 0 ? "Nothing can be divided by zero." : say(left / right);
    default:
      return say(left * right);
  }
};
