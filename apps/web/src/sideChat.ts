/**
 * Pure slash-command parsers & prompt builders for:
 * - `/btw <question>` non-disruptive read-only side-panel chat
 * - `/grill-me [topic]` structured pre-task interview
 */

export interface ParsedBtwCommand {
  readonly kind: "btw";
  /** Empty string when user typed bare `/btw` to open/focus the side-chat drawer. */
  readonly question: string;
}

export interface ParsedGrillMeCommand {
  readonly kind: "grill-me";
  readonly topic: string;
}

/**
 * Matches `/btw` or `/btw <question>` (including multiline questions).
 */
export function parseBtwSlashCommand(text: string): ParsedBtwCommand | null {
  const trimmed = text.trim();
  const match = /^\/btw(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) return null;
  return {
    kind: "btw",
    question: (match[1] ?? "").trim(),
  };
}

/**
 * Matches `/grill-me` or `/grill-me <topic>` (including multiline topics).
 */
export function parseGrillMeSlashCommand(text: string): ParsedGrillMeCommand | null {
  const trimmed = text.trim();
  const match = /^\/grill-me(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) return null;
  return {
    kind: "grill-me",
    topic: (match[1] ?? "").trim(),
  };
}

/**
 * Wraps a `/btw` side question with explicit read-only instructions so the
 * side-panel thread answers cleanly without modifying files or running
 * destructive commands in the shared checkout.
 */
export function buildBtwSideQuestionPrompt(question: string): string {
  return [
    '<btw_side_question read_only="true">',
    "This is a quick read-only side question from the user while they work in the main thread.",
    "- Do NOT edit files, run mutating commands, commit, or change git state.",
    "- You MAY inspect files or run read-only lookups if needed to give an accurate answer.",
    "- Keep your answer concise, direct, and actionable.",
    "</btw_side_question>",
    "",
    question.trim(),
  ].join("\n");
}

/**
 * Builds the provider-agnostic `/grill-me` structured pre-task interview prompt.
 */
export function buildGrillMePrompt(topic: string): string {
  const subjectLine =
    topic.trim().length > 0
      ? `The user wants to be interviewed about:\n${topic.trim()}`
      : "The user wants to be interviewed about the current task or plan in this thread.";

  return [
    "<grill_me_interview>",
    "Interview the user relentlessly about every ambiguous detail, architectural trade-off, edge case, and scope boundary before writing any code.",
    "Rules:",
    "1. Walk down each branch of the decision tree systematically, resolving dependencies between choices one question (or small cohesive batch) at a time.",
    "2. Prefer CodeWrench's structured `ask_user` tool (multiple-choice options + recommended default) whenever it is available; otherwise ask crisp numbered questions.",
    "3. If a question can be answered directly by inspecting the codebase, inspect the codebase first instead of asking the user.",
    "4. Do NOT write or edit code until the interview reaches a clear shared understanding and the user confirms the final spec summary.",
    "5. Once all ambiguities are resolved, output a concise agreed specification with explicit scope, non-goals, edge cases, and verification plan.",
    "</grill_me_interview>",
    "",
    subjectLine,
  ].join("\n");
}

/**
 * Builds a concise title for a `/btw` side-chat companion thread.
 */
export function buildSideChatThreadTitle(parentTitle: string): string {
  const cleaned = parentTitle.trim() || "Thread";
  return `Side chat: ${cleaned}`;
}

/**
 * Strips the `<btw_side_question ...>...</btw_side_question>` wrapper when
 * displaying side-chat user messages in the Side Chat drawer.
 */
export function stripBtwPromptWrapper(text: string): string {
  const stripped = text.replace(/^<btw_side_question[^>]*>[\s\S]*?<\/btw_side_question>\s*/i, "");
  return stripped.trim();
}
