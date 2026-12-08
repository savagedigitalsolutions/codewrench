// @vitest-environment jsdom
import { afterEach, expect, it } from "vite-plus/test";
import { pasteToFocusComposer, shouldTypeToFocusComposer } from "./composerInputFocus";
import { shouldHandleComposerAttachmentPaste } from "./composerAttachmentFiles";

afterEach(() => document.body.replaceChildren());

function paste(target: HTMLElement, files: File[], text = "", prevented = false) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  const data = { files, getData: (type: string) => (type === "text/plain" ? text : "") };
  Object.defineProperty(event, "clipboardData", { value: data });
  let redirected: DataTransfer | null = null;
  target.addEventListener(
    "paste",
    (event) => {
      if (prevented) event.preventDefault();
      redirected = pasteToFocusComposer(event as ClipboardEvent);
    },
    { once: true },
  );
  target.dispatchEvent(event);
  return redirected as DataTransfer | null;
}

it.each(["image/png", "", "application/octet-stream"])(
  "redirects a screenshot (%s) pasted onto the timeline into attachment handling",
  (type) => {
    const timeline = document.createElement("div");
    document.body.append(timeline);
    const image = new File(["image bytes"], "Screenshot.png", { type });
    const data = paste(timeline, [image], "C:\\Pictures\\Screenshot.png");
    expect(data).not.toBeNull();
    expect(
      shouldHandleComposerAttachmentPaste({
        files: Array.from(data!.files),
        plainText: data!.getData("text/plain"),
      }),
    ).toBe(true);
  },
);

it.each(["input", "textarea", "button", "select", "a", "div"])(
  "leaves paste inside %s controls with that control",
  (tag) => {
    const control = document.createElement(tag);
    if (tag === "a") control.setAttribute("href", "#");
    if (tag === "div") control.setAttribute("contenteditable", "true");
    document.body.append(control);
    expect(paste(control, [new File(["image"], "shot.png", { type: "image/png" })])).toBeNull();
  },
);

it("does not redirect pastes consumed elsewhere or while a modal is open", () => {
  expect(paste(document.body, [], "text", true)).toBeNull();
  const modal = document.createElement("div");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  document.body.append(modal);
  expect(paste(document.body, [new File(["image"], "shot.png")])).toBeNull();
});

it("preserves text redirection and ignores empty clipboard data", () => {
  expect(paste(document.body, [], "pasted text")?.getData("text/plain")).toBe("pasted text");
  expect(paste(document.body, [])).toBeNull();
});

function typeInto(target: HTMLElement, key: string) {
  let redirected: boolean | null = null;
  target.addEventListener(
    "keydown",
    (event) => {
      redirected = shouldTypeToFocusComposer(event);
    },
    { once: true },
  );
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  return redirected as boolean | null;
}

it("leaves keys typed on a controlled computer screen with that screen", () => {
  const screen = document.createElement("div");
  screen.setAttribute("role", "application");
  const canvas = document.createElement("canvas");
  screen.append(canvas);
  document.body.append(screen);
  expect(typeInto(canvas, "a")).toBe(false);
});

it("still sends keys typed on a watch-only screen to the composer", () => {
  const screen = document.createElement("div");
  screen.setAttribute("role", "img");
  const canvas = document.createElement("canvas");
  screen.append(canvas);
  document.body.append(screen);
  expect(typeInto(canvas, "a")).toBe(true);
});
