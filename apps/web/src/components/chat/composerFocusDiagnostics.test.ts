// @vitest-environment jsdom
import { afterEach, expect, it } from "vite-plus/test";
import { observeComposerFocus } from "./composerFocusDiagnostics";

afterEach(() => {
  sessionStorage.clear();
  delete window.__codewrenchComposerFocusDiagnostics;
  document.body.replaceChildren();
});

it("is opt-in and captures bounded focus/lifecycle evidence without draft or key contents", async () => {
  const editor = document.createElement("div");
  editor.setAttribute("contenteditable", "true");
  editor.tabIndex = 0;
  editor.textContent = "private draft must never be logged";
  document.body.append(editor);
  observeComposerFocus(editor)();
  expect(window.__codewrenchComposerFocusDiagnostics).toBeUndefined();
  sessionStorage.setItem("codewrench:debug-composer-focus", "1");
  const stop = observeComposerFocus(editor);
  editor.focus();
  expect(window.__codewrenchComposerFocusDiagnostics?.at(-1)).toMatchObject({
    focused: true,
    target: "editor",
  });
  for (let index = 0; index < 150; index++) window.dispatchEvent(new Event("blur"));
  editor.setAttribute("contenteditable", "false");
  await Promise.resolve();
  expect(window.__codewrenchComposerFocusDiagnostics?.at(-1)).toMatchObject({
    event: "editable",
    editable: false,
  });
  stop();
  const samples = window.__codewrenchComposerFocusDiagnostics!;
  expect(samples).toHaveLength(128);
  expect(samples.at(-1)?.event).toBe("unmount");
  expect(JSON.stringify(samples)).not.toContain("private draft");
  const before = JSON.stringify(samples);
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "SECRET" }));
  window.dispatchEvent(new Event("blur"));
  expect(JSON.stringify(samples)).toBe(before);
});
