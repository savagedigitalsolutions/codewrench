/** The exact dictated range last written, independent of the recognizer's cumulative text. */
export interface PolishDraftRange {
  readonly scope: string;
  readonly written: string;
  readonly base: string;
  readonly text: string;
}
export function replacePolishDraft(
  range: PolishDraftRange | null,
  scope: string,
  current: string,
  text: string,
) {
  if (!range || range.scope !== scope || current !== range.written) return null;
  const piece = range.base.trim() ? `\n${text}` : text;
  return { ...range, text, written: range.base.trim() ? range.base + piece : piece };
}
