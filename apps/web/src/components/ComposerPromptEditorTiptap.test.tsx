// @vitest-environment jsdom
import { act, Activity, createRef, Suspense, use, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditorTiptap";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("preserves the controlled draft when linked chat suspends before mounting", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const editorRef = createRef<ComposerPromptEditorHandle>();
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  function PendingChat() {
    use(ready);
    return null;
  }
  const render = (value: string) => (
    <Suspense fallback={<p>Loading linked chat</p>}>
      <ComposerPromptEditorTiptap
        value={value}
        cursor={value.length}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder="Draft"
        onChange={vi.fn()}
        onPaste={vi.fn()}
        editorRef={editorRef}
      />
      <PendingChat />
    </Suspense>
  );
  try {
    await act(async () => root.render(render("Saved storyboard request")));
    expect(container.textContent).toBe("Loading linked chat");
    // Tiptap disposes editors constructed during an abandoned render after one tick.
    await act(async () => vi.advanceTimersByTimeAsync(10));
    await act(async () => {
      release();
      await ready;
    });
    expect(container.querySelector('[data-testid="composer-editor"]')?.textContent).toBe(
      "Saved storyboard request",
    );
    expect(editorRef.current?.readSnapshot().value).toBe("Saved storyboard request");
    await act(async () =>
      root.render(<Activity mode="hidden">{render("Saved storyboard request")}</Activity>),
    );
    await act(async () => vi.advanceTimersByTimeAsync(10));
    await act(async () =>
      root.render(<Activity mode="visible">{render("Revised storyboard request")}</Activity>),
    );
    expect(editorRef.current?.readSnapshot().value).toBe("Revised storyboard request");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it.each([true, false])(
  "claims image paste before editor text insertion (rich text: %s)",
  async (richTextEnabled) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const editorRef = createRef<ComposerPromptEditorHandle>();
    // jsdom has no selection geometry; ProseMirror reads it on focus.
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: () => [],
    });
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(),
    });
    const attachments: File[] = [];
    const image = new File(["screenshot"], "image.png", { type: "image/png" });
    try {
      await act(async () =>
        root.render(
          <ComposerPromptEditorTiptap
            value="Existing draft"
            placeholder="Draft"
            cursor={14}
            contextRecords={new Map()}
            skills={[]}
            disabled={false}
            richTextEnabled={richTextEnabled}
            onChange={vi.fn()}
            onPaste={(event) => {
              attachments.push(...Array.from(event.clipboardData.files));
              event.preventDefault();
              event.stopPropagation();
            }}
            editorRef={editorRef}
          />,
        ),
      );
      const editor = container.querySelector<HTMLElement>('[contenteditable="true"]')!;
      await act(async () => editor.focus());
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: {
          files: [image],
          getData: (type: string) => (type === "text/plain" ? "Clipboard image caption" : ""),
        },
      });
      await act(async () => editor.dispatchEvent(event));
      expect(event.defaultPrevented).toBe(true);
      expect(attachments).toEqual([image]);
      expect(editorRef.current?.readSnapshot().value).toBe("Existing draft");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      Reflect.deleteProperty(Range.prototype, "getClientRects");
      Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
    }
  },
);

it("applies live dictation through controlled renders without moving the caret or losing undo", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const editorRef = createRef<ComposerPromptEditorHandle>();
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(),
  });
  function Controlled() {
    const [value, setValue] = useState("Manual draft");
    const [cursor, setCursor] = useState(3);
    return (
      <ComposerPromptEditorTiptap
        value={value}
        cursor={cursor}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder="Draft"
        onPaste={vi.fn()}
        editorRef={editorRef}
        onChange={(next, at) => {
          setValue(next);
          setCursor(at);
        }}
      />
    );
  }
  try {
    await act(async () => root.render(<Controlled />));
    await act(async () => editorRef.current?.focusAt(3));
    const editor = container.querySelector<HTMLElement>('[contenteditable="true"]')!;
    expect(document.activeElement).toBe(editor);
    await act(async () => {
      expect(editorRef.current?.applyDictationText("Manual draft", "Manual draft\nhello")).toBe(
        true,
      );
    });
    expect(editorRef.current?.readSnapshot()).toMatchObject({
      value: "Manual draft\nhello",
      cursor: 3,
    });
    await act(async () => {
      expect(
        editorRef.current?.applyDictationText("Manual draft\nhello", "Manual draft\nhello world"),
      ).toBe(true);
    });
    expect(editorRef.current?.readSelectionRange()).toEqual({ start: 3, end: 3 });
    expect(document.activeElement).toBe(editor);
    expect(container.querySelector('[contenteditable="true"]')).toBe(editor);
    await act(async () => {
      editor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(editorRef.current?.readSnapshot().value).toBe("Manual draft\nhello");
    await act(async () => {
      editor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(editorRef.current?.readSnapshot().value).toBe("Manual draft");
    expect(document.activeElement).toBe(editor);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    Reflect.deleteProperty(Range.prototype, "getClientRects");
    Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  }
});

it.each([false, true])(
  "keeps accepting input across background renders and respects intentional blur (dictation: %s)",
  async (dictation) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const editorRef = createRef<ComposerPromptEditorHandle>();
    Object.defineProperty(Range.prototype, "getClientRects", {
      configurable: true,
      value: () => [],
    });
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(),
    });
    function Controlled({ tick }: { tick: number }) {
      const [value, setValue] = useState("Draft");
      const [cursor, setCursor] = useState(5);
      return (
        <>
          <button type="button">Other control</button>
          <ComposerPromptEditorTiptap
            value={value}
            cursor={cursor}
            contextRecords={new Map()}
            skills={[]}
            disabled={false}
            placeholder={`Draft ${tick}`}
            onPaste={vi.fn()}
            editorRef={editorRef}
            onChange={(next, at) => {
              setValue(next);
              setCursor(at);
            }}
          />
        </>
      );
    }
    try {
      await act(async () => root.render(<Controlled tick={0} />));
      await act(async () => editorRef.current?.focusAtEnd());
      const editor = container.querySelector<HTMLElement>('[contenteditable="true"]')!;
      let expected = "Draft";
      if (dictation) {
        await act(async () => {
          expect(editorRef.current?.applyDictationText(expected, `${expected} spoken`)).toBe(true);
        });
        expected += " spoken";
        await act(async () => editorRef.current?.focusAtEnd());
      }
      for (const [tick, character] of [..."abc"].entries()) {
        await act(async () => root.render(<Controlled tick={tick + 1} />));
        await act(async () => editorRef.current?.setPendingTextFrom(null));
        expect(document.activeElement).toBe(editor);
        expect(container.querySelector('[contenteditable="true"]')).toBe(editor);
        // jsdom does not implement native text insertion. Apply the DOM mutation
        // a keystroke creates, then let ProseMirror's observer read it normally.
        await act(async () => {
          const selection = document.getSelection()!;
          const range = selection.getRangeAt(0);
          const text = document.createTextNode(character);
          range.insertNode(text);
          selection.collapse(text, character.length);
          editor.dispatchEvent(
            new InputEvent("input", { bubbles: true, inputType: "insertText", data: character }),
          );
        });
        expected += character;
        expect(editorRef.current?.readSnapshot().value).toBe(expected);
      }
      const other = container.querySelector("button")!;
      await act(async () => other.focus());
      await act(async () => {
        expect(editorRef.current?.applyDictationText(expected, `${expected}.`)).toBe(true);
      });
      await act(async () => root.render(<Controlled tick={10} />));
      expect(document.activeElement).toBe(other);
      expect(editorRef.current?.readSnapshot().value).toBe(`${expected}.`);
    } finally {
      await act(async () => root.unmount());
      container.remove();
      Reflect.deleteProperty(Range.prototype, "getClientRects");
      Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
    }
  },
);
