/**
 * Biases whisper toward the words people say to a coding agent and toward
 * normal punctuation and capitalisation. Passed as `--prompt`.
 */
export const DICTATION_PROMPT =
  "CodeWrench, Claude, Codex, GitHub, pull request, TypeScript, repo, worktree, deploy, thread.";

// Words whisper puts in parentheses or asterisks to describe sound rather than speech.
const SOUND_WORDS =
  /^(?:(?:soft|upbeat|background|loud|audience)\s+)?(?:silence|silent|blank[ _]audio|music|applause|laughter|laughs?|laughing|noise|noises|inaudible|unintelligible|sighs?|coughs?|coughing|static|wind|typing|clicking|beeps?|speaking|foreign speech|crosstalk|singing|whistling|breathing|pause|buzzing|ringing|chatter|door)\.?$/i;
// Whole transcripts whisper invents from silence or a bumped microphone.
const SILENCE_HALLUCINATIONS = new Set([
  "you",
  "thank you for watching",
  "thanks for watching",
  "subtitles by the amara.org community",
]);

/**
 * Turns whisper's text output into plain sentences: drops non-speech tags such as
 * `[BLANK_AUDIO]` or `(silence)`, speaker-change `>>` markers and a repeated prompt,
 * and joins the per-segment lines. Returns an empty string when no speech remains.
 */
export function cleanTranscript(raw: string): string {
  const text = raw
    .replace(
      /(^|\s)(?:\[([^\]\n]{1,60})\]|\(([^)\n]{1,60})\)|\*([^*\n]{1,60})\*)(?=\s|$|[,.!?;:])/g,
      (tag, _space, bracket, paren, stars) =>
        SOUND_WORDS.test((bracket ?? paren ?? stars).trim()) ? " " : tag,
    )
    .replace(/[♪♫]+/g, " ")
    .replaceAll(DICTATION_PROMPT, " ")
    .replace(/(^|\s)>>+(?=\s|$)/g, " ")
    .replace(/(^|\n)\s*-\s+/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.!?;:])/g, "$1")
    .trim();
  const letters = text.toLowerCase().replace(/[^\p{L}\p{N} .]/gu, "");
  if (!/[\p{L}\p{N}]/u.test(text)) return "";
  return SILENCE_HALLUCINATIONS.has(letters.replace(/[.\s]+$/, "")) ? "" : text;
}
