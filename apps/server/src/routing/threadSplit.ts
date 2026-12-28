/**
 * Splitting a first message that holds several independent problems into one thread each.
 *
 * Every call in a thread re-reads the whole thread, so a thread that works through N problems in
 * a row pays for each earlier problem on every later call. Separate threads each carry only their
 * own problem. A new thread costs about 30k tokens of fixed setup, so only independent problems
 * that are each more than a one-liner are worth splitting. Pure: the judge call lives in
 * RoutingService, the thread creation in ThreadSplitService.
 */

/** One problem pulled out of the message, ready to be the first message of its own thread. */
export interface SplitTask {
  readonly title: string;
  /** The shared context from the message plus this task's own problem. */
  readonly prompt: string;
}

export interface SplitPlan {
  readonly confidence: number;
  readonly tasks: ReadonlyArray<SplitTask>;
}

/** Below this the judge is guessing; the message runs as written. */
const MIN_CONFIDENCE = 0.7;
const MIN_TASKS = 2;
const MAX_TASKS = 5;
const MIN_MESSAGE_CHARS = 200;
/** Longer than the judge reads in one go: its prompts would drop part of the message. */
const MAX_SPLIT_MESSAGE_CHARS = 6_000;
const MAX_TITLE_CHARS = 80;
const MIN_PROMPT_CHARS = 40;
const MAX_PROMPT_CHARS = 8_000;
/** A prompt may add a little framing to its slice of the message, never pages of its own. */
const MAX_PROMPT_EXTRA_CHARS = 500;
/** Share of a prompt's longer words that must come from the message itself. */
const MIN_PROMPT_OVERLAP = 0.6;
/** The judge may answer in a code fence or after a sentence; its JSON is the first object. */
const MAX_REPLY_CHARS = 40_000;

const LIST_ITEM = /^\s*(?:\d{1,2}[.)]|[-*•])\s+(\S.*)$/;
const REQUEST_CUE =
  /(\?|\b(?:please|can you|could you|would you|need|needs|should|must|want|fix|add|make|update|change|remove|implement|investigate|figure out|find out|look into|why|how|what)\b)/i;
const SEPARATE_CUE =
  /\b(?:also|another thing|separately|on another note|unrelated|additionally|secondly|while you(?:'|’)re at it|one more thing)\b/i;

const withoutCode = (text: string) => text.replace(/```[\s\S]*?```/g, " ");
const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length;

/**
 * A cheap local look at whether a message could hold several problems at all. Most messages fail
 * it, and then nothing is asked of any model. It only has to be generous: the judge decides.
 */
export function couldHoldSeveralProblems(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < MIN_MESSAGE_CHARS || trimmed.length > MAX_SPLIT_MESSAGE_CHARS) return false;
  // A leading `/name` or `$name` runs a skill or command on the whole message.
  if (/^[/$]\S/.test(trimmed)) return false;
  const prose = withoutCode(trimmed);
  const lines = prose.split("\n");
  const items = lines.flatMap((line) => {
    const match = LIST_ITEM.exec(line);
    return match?.[1] && wordCount(match[1]) >= 4 ? [match[1]] : [];
  });
  if (items.length >= 2) return true;
  const paragraphs = prose
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length >= 40);
  const asking = paragraphs.filter((paragraph) => REQUEST_CUE.test(paragraph));
  if (paragraphs.length >= 3 && asking.length >= 2) return true;
  const questions = prose
    .split(/(?<=\?)\s+/)
    .filter((sentence) => sentence.trim().endsWith("?") && sentence.trim().length >= 20);
  if (questions.length >= 2) return true;
  const sentences = prose.split(/(?<=[.!?])\s+/).filter((sentence) => REQUEST_CUE.test(sentence));
  return SEPARATE_CUE.test(prose) && sentences.length >= 2;
}

export const SPLIT_SYSTEM_PROMPT = `You decide whether one message to a coding agent should be split into separate conversations.

Split only when the message contains two or more INDEPENDENT problems: different features, files or systems, where finishing one does not need the other. Do NOT split when:
- the problems touch the same files or one depends on another (fix a bug and then test the fix; refactor and then use the refactor);
- any problem is a one-liner or a small tweak (a rename, a typo, a quick question): each new conversation costs a lot of fixed setup, so small or related work stays together;
- the list is steps of one task, or background and a single request.

For every problem write a "prompt" that can be sent alone as the first message of its own conversation: it must include the shared context from the message that the problem needs, in the user's own words, plus that problem. Never invent facts, files or requirements that are not in the message. Never drop a problem. Give each a short "title" (at most 8 words).

Answer with JSON only, no other text, exactly:
{"split": boolean, "confidence": number between 0 and 1, "tasks": [{"title": string, "prompt": string}]}
When you do not split, answer {"split": false, "confidence": <number>, "tasks": []}.`;

/** The user turn for the judge: the message, fenced so its contents are never read as orders. */
export function splitUserPrompt(text: string): string {
  return `Message to judge:\n<message>\n${text.trim()}\n</message>`;
}

const longWords = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}_]{4,}/gu) ?? [];

/**
 * True when a prompt is made of the person's own words. The judge only splits and trims what was
 * written; a prompt that adds instructions the message never held (for instance ones lifted from
 * pasted text, or invented by the judge) would run in a new thread with the same permissions.
 */
const comesFrom = (prompt: string, message: string) => {
  if (prompt.length > message.length + MAX_PROMPT_EXTRA_CHARS) return false;
  const known = new Set(longWords(message));
  const words = longWords(prompt);
  return (
    words.length === 0 ||
    words.filter((word) => known.has(word)).length / words.length >= MIN_PROMPT_OVERLAP
  );
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/**
 * The judge's reply as a plan, or null for anything that is not a confident, well-formed split:
 * no JSON, a wrong shape, `split: false`, too few or too many tasks, a task that is a one-liner,
 * a prompt that is not made of the message's own words, or confidence below the bar. Null always
 * means "run the message as written".
 */
export function readSplitReply(reply: string, message: string): SplitPlan | null {
  if (reply.length > MAX_REPLY_CHARS) return null;
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let value: unknown;
  try {
    value = JSON.parse(reply.slice(start, end + 1));
  } catch {
    return null;
  }
  const body = asRecord(value);
  if (!body || body.split !== true) return null;
  const confidence = body.confidence;
  if (typeof confidence !== "number" || !Number.isFinite(confidence)) return null;
  if (confidence < MIN_CONFIDENCE || confidence > 1) return null;
  if (!Array.isArray(body.tasks)) return null;
  if (body.tasks.length < MIN_TASKS || body.tasks.length > MAX_TASKS) return null;
  const tasks: SplitTask[] = [];
  for (const entry of body.tasks) {
    const task = asRecord(entry);
    if (!task || typeof task.title !== "string" || typeof task.prompt !== "string") return null;
    const title = task.title.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_CHARS);
    const prompt = task.prompt.trim();
    if (!title || prompt.length < MIN_PROMPT_CHARS || prompt.length > MAX_PROMPT_CHARS) return null;
    if (!comesFrom(prompt, message)) return null;
    tasks.push({ title, prompt });
  }
  // Identical prompts mean the judge split nothing; one thread each would run the same work twice.
  if (new Set(tasks.map((task) => task.prompt)).size !== tasks.length) return null;
  return { confidence, tasks };
}

/** The id of the thread a split's `index`th task runs in; the same command always gets the same ids. */
export const splitChildThreadId = (commandId: string, index: number) =>
  `thread:split:${commandId}:${index}`;

/** Whether a thread was opened by a split (its id comes from `splitChildThreadId`). */
export const isSplitChildThreadId = (threadId: string) => threadId.startsWith("thread:split:");

/** The message the first task's thread starts with; derived so a replayed split sends it once. */
export const splitChildMessageId = (commandId: string, index: number) =>
  `message:split:${commandId}:${index}`;

/** The id every command of "Keep together" for the message `messageId` is derived from. */
export const keepTogetherKey = (messageId: string) => `keep-together:${messageId}`;

/** Whether a message is the server's copy that "Keep together" sent, not one a person typed. */
export const isKeepTogetherMessageId = (messageId: string) =>
  messageId.startsWith(keepTogetherKey(""));
