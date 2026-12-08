import { closeHistory } from "@tiptap/pm/history";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { collapseExpandedComposerCursor } from "~/composer-logic";
import {
  buildDocJson,
  collapsedToFlat,
  flatToPm,
  serializeEditorDoc,
  type SkillMeta,
} from "~/composer-rich-text-doc";

export const DICTATION_EDIT_META = "codewrench:dictation-edit";

/** Replace only the changed hypothesis range. ProseMirror maps the existing selection
 * and history through the replacement; chips and manual text outside it keep their nodes. */
export function dictationEdit(
  state: EditorState,
  previous: string,
  next: string,
  skillLabelFor: (name: string) => SkillMeta,
  styling: boolean,
): Transaction | null {
  const before = serializeEditorDoc(state.doc);
  if (before.value !== previous || previous === next) return null;
  const nextDoc = state.schema.nodeFromJSON(buildDocJson(next, skillLabelFor, { styling }));
  const after = serializeEditorDoc(nextDoc);
  let start = 0;
  while (start < previous.length && start < next.length && previous[start] === next[start]) start++;
  let oldEnd = previous.length;
  let newEnd = next.length;
  while (oldEnd > start && newEnd > start && previous[oldEnd - 1] === next[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const position = (map: typeof before, offset: number) =>
    flatToPm(map, collapsedToFlat(map, collapseExpandedComposerCursor(map.value, offset)));
  const replace = (from: number, to: number, nextTo: number) => {
    const slice = nextDoc.slice(position(after, from), position(after, nextTo));
    const tr = state.tr.replaceRange(position(before, from), position(before, to), slice);
    // Formatting markers can change the containing paragraph. Never partially apply
    // a malformed edit or replace a chip that was outside the intended change.
    return serializeEditorDoc(tr.doc).value === next
      ? closeHistory(tr).setMeta(DICTATION_EDIT_META, true)
      : null;
  };
  const precise = replace(start, oldEnd, newEnd);
  if (precise) return precise;
  // A newly closed markdown mark changes nodes before the textual difference.
  // Widen only to the affected lines, retaining the rest of the document.
  start = previous.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  const oldLineEnd = previous.indexOf("\n", oldEnd);
  const newLineEnd = next.indexOf("\n", newEnd);
  return replace(
    start,
    oldLineEnd === -1 ? previous.length : oldLineEnd,
    newLineEnd === -1 ? next.length : newLineEnd,
  );
}
