/**
 * Client questions come from a source outside CodeWrench, which says what to call itself. A title
 * is "<label>: <client>", so a phone that only has the title can still say it properly.
 */
const DEFAULT_CLIENT_QUESTION_LABEL = "Client Questions";
const MAX_LABEL = 40;

/** The source's own name. One that is empty, too long or could not stand in a title is not used. */
export function clientQuestionLabel(raw: string | null | undefined): string {
  const label = (raw ?? "").replace(/\s+/g, " ").trim();
  return label && label.length <= MAX_LABEL && /^[\p{L}\p{N}][\p{L}\p{N} .&'’-]*$/u.test(label)
    ? label
    : DEFAULT_CLIENT_QUESTION_LABEL;
}

export function clientQuestionTitle(question: {
  readonly sourceLabel?: string | null | undefined;
  readonly clientName: string | null;
}): string {
  const label = clientQuestionLabel(question.sourceLabel);
  const client = question.clientName?.trim();
  if (client) return `${label}: ${client}`;
  return label === DEFAULT_CLIENT_QUESTION_LABEL ? "Client question" : `${label} client question`;
}

const TITLE = /^([^:]{1,40}): (?=\S)/;
/** Who the question is about, without the label. */
export const clientQuestionSubject = (title: string): string => title.replace(TITLE, "");
/** The title as it is said: "Sam’s question about the Lee wedding". */
export const spokenClientQuestion = (title: string): string =>
  title.replace(TITLE, (_, label: string) =>
    label === DEFAULT_CLIENT_QUESTION_LABEL
      ? "Client question about "
      : `${label}’s question about `,
  );
