type FocusSample = {
  at: number;
  editor: number;
  event: string;
  focused: boolean;
  documentFocused: boolean;
  connected: boolean;
  editable: boolean;
  target: "editor" | "body" | "control" | "other";
};

declare global {
  interface Window {
    __codewrenchComposerFocusDiagnostics?: FocusSample[];
  }
}

let nextEditor = 0;

/** Opt-in, bounded local diagnostics. Never includes draft contents or key events. */
export function observeComposerFocus(element: HTMLElement): () => void {
  const document = element.ownerDocument;
  const window = document.defaultView;
  if (!window) return () => {};
  try {
    if (window.sessionStorage.getItem("codewrench:debug-composer-focus") !== "1") return () => {};
  } catch {
    return () => {};
  }
  const editor = ++nextEditor;
  const record = (event: string) => {
    const active = document.activeElement;
    const samples = (window.__codewrenchComposerFocusDiagnostics ??= []);
    samples.push({
      at: Date.now(),
      editor,
      event,
      focused: active === element,
      documentFocused: document.hasFocus(),
      connected: element.isConnected,
      editable: element.getAttribute("contenteditable") === "true",
      target:
        active === element
          ? "editor"
          : active === document.body
            ? "body"
            : active?.matches("button,input,textarea,select,a[href],[role=dialog]")
              ? "control"
              : "other",
    });
    if (samples.length > 128) samples.splice(0, samples.length - 128);
  };
  const onFocus = (event: Event) => record(event.type);
  const observer = new MutationObserver(() => record("editable"));
  observer.observe(element, { attributes: true, attributeFilter: ["contenteditable"] });
  document.addEventListener("focusin", onFocus);
  document.addEventListener("focusout", onFocus);
  window.addEventListener("focus", onFocus);
  window.addEventListener("blur", onFocus);
  record("mount");
  return () => {
    record("unmount");
    observer.disconnect();
    document.removeEventListener("focusin", onFocus);
    document.removeEventListener("focusout", onFocus);
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("blur", onFocus);
  };
}
