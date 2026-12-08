import { getSchemaByResolvedExtensions, resolveExtensions } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { closeHistory, history, redo, undo } from "@tiptap/pm/history";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { expect, it } from "vite-plus/test";
import { buildDocJson, serializeEditorDoc } from "~/composer-rich-text-doc";
import { dictationEdit } from "./dictationEditor";

const schema = getSchemaByResolvedExtensions(resolveExtensions([StarterKit]));
const label = (name: string) => ({ label: name, description: null });
const create = (text: string) =>
  EditorState.create({
    schema,
    doc: schema.nodeFromJSON(buildDocJson(text, label)),
    plugins: [history()],
  });

it("keeps a selected manual range and untouched paragraph nodes while speech changes", () => {
  let state = create("Manual draft\nfirst words");
  state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 2, 7)));
  const manual = state.doc.child(0);
  const tr = dictationEdit(
    state,
    "Manual draft\nfirst words",
    "Manual draft\nfirst words and more",
    label,
    true,
  )!;
  state = state.apply(tr);
  expect(serializeEditorDoc(state.doc).value).toBe("Manual draft\nfirst words and more");
  expect(state.doc.child(0)).toBe(manual);
  expect([state.selection.from, state.selection.to]).toEqual([2, 7]);
});

it("maps a caret at the dictated end and supports undo/redo without losing manual history", () => {
  let state = create("manual");
  state = state.apply(state.tr.insertText(" edit", 7));
  state = state.apply(state.tr.setSelection(TextSelection.atEnd(state.doc)));
  state = state.apply(dictationEdit(state, "manual edit", "manual edit\nhello", label, true)!);
  expect(state.selection.from).toBe(state.doc.content.size - 1);
  state = state.apply(
    dictationEdit(state, "manual edit\nhello", "manual edit\nhello world", label, true)!,
  );
  expect(
    undo(state, (tr) => {
      state = state.apply(tr);
    }),
  ).toBe(true);
  expect(serializeEditorDoc(state.doc).value).toBe("manual edit\nhello");
  expect(
    undo(state, (tr) => {
      state = state.apply(tr);
    }),
  ).toBe(true);
  expect(serializeEditorDoc(state.doc).value).toBe("manual edit");
  expect(
    undo(state, (tr) => {
      state = state.apply(tr);
    }),
  ).toBe(true);
  expect(serializeEditorDoc(state.doc).value).toBe("manual");
  expect(
    redo(state, (tr) => {
      state = state.apply(tr);
    }),
  ).toBe(true);
  expect(serializeEditorDoc(state.doc).value).toBe("manual edit");
});

it("rejects stale hypotheses after an intervening manual edit", () => {
  const state = create("I corrected this");
  expect(dictationEdit(state, "I dictated this", "I dictated this today", label, true)).toBeNull();
});

it.each([
  ["", "hello"],
  ["manual", "manual\nhello"],
  ["hello wor", "hello world"],
  ["hello world", "hello"],
  ["manual\nhello", "manual"],
  ["manual\nhello", ""],
  ["manual\n*hello", "manual\n*hello world*"],
  ["manual\nhello 🐈", "manual\nhello 🐕"],
])("roundtrips the changed range: %s -> %s", (before, after) => {
  const state = create(before);
  const tr = dictationEdit(state, before, after, label, true);
  expect(tr).not.toBeNull();
  expect(serializeEditorDoc(state.apply(tr!).doc).value).toBe(after);
});

it("does not erase a manual correction when cancelling later dictated text", () => {
  let state = create("Corrected manually\nnew words");
  state = state.apply(closeHistory(state.tr).insertText("!", 3));
  const before = serializeEditorDoc(state.doc).value;
  const next = before.slice(0, before.indexOf("\n"));
  state = state.apply(dictationEdit(state, before, next, label, true)!);
  expect(serializeEditorDoc(state.doc).value).toBe("Co!rrected manually");
  expect(
    undo(state, (tr) => {
      state = state.apply(tr);
    }),
  ).toBe(true);
  expect(serializeEditorDoc(state.doc).value).toBe(before);
});
