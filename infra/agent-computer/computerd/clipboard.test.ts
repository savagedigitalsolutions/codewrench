// @effect-diagnostics nodeBuiltinImport:off - computerd runs alone in the container image with only Node built-ins, no Effect.
import { describe, expect, it } from "vite-plus/test";

import {
  createClipboard,
  hashClipboardImage,
  hashClipboardText,
  parseClipboardWriteInput,
} from "./clipboard.ts";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64",
);

describe("computerd clipboard", () => {
  it("returns empty when the X11 clipboard has no owner", async () => {
    const clipboard = createClipboard({
      runner: {
        run: async () => {
          throw new Error("Error: target TARGETS not available");
        },
      },
      writer: { write: async () => {} },
    });
    expect(await clipboard.read()).toEqual({ kind: "empty", hash: "" });
  });

  it("reads UTF-8 text from CLIPBOARD", async () => {
    const clipboard = createClipboard({
      runner: {
        run: async (_cmd, args) => {
          const target = args[args.length - 1];
          if (target === "TARGETS") return Buffer.from("TARGETS\nUTF8_STRING\ntext/plain\n");
          if (target === "UTF8_STRING") return Buffer.from("hello 👋", "utf8");
          throw new Error(`unexpected target ${target}`);
        },
      },
      writer: { write: async () => {} },
    });
    expect(await clipboard.read()).toEqual({
      kind: "text",
      text: "hello 👋",
      hash: hashClipboardText("hello 👋"),
    });
  });

  it("reads PNG images when Chromium copies an image (image/png + text/html, no text/plain)", async () => {
    const clipboard = createClipboard({
      runner: {
        run: async (_cmd, args) => {
          const target = args[args.length - 1];
          if (target === "TARGETS") return Buffer.from("TARGETS\ntext/html\nimage/png\n");
          if (target === "image/png") return TINY_PNG;
          throw new Error(`unexpected target ${target}`);
        },
      },
      writer: { write: async () => {} },
    });
    expect(await clipboard.read()).toEqual({
      kind: "image",
      mimeType: "image/png",
      imagePngBase64: TINY_PNG.toString("base64"),
      hash: hashClipboardImage(TINY_PNG),
    });
  });

  it("prefers non-empty text when both text and image preview targets are advertised", async () => {
    const clipboard = createClipboard({
      runner: {
        run: async (_cmd, args) => {
          const target = args[args.length - 1];
          if (target === "TARGETS") return Buffer.from("TARGETS\nUTF8_STRING\nimage/png\n");
          if (target === "UTF8_STRING") return Buffer.from("A1\tB1", "utf8");
          if (target === "image/png") return TINY_PNG;
          throw new Error(`unexpected target ${target}`);
        },
      },
      writer: { write: async () => {} },
    });
    expect(await clipboard.read()).toEqual({
      kind: "text",
      text: "A1\tB1",
      hash: hashClipboardText("A1\tB1"),
    });
  });

  it("writes UTF-8 text and PNG images via xclip -i", async () => {
    const writes: Array<{ command: string; args: ReadonlyArray<string>; stdin: Buffer }> = [];
    const clipboard = createClipboard({
      runner: { run: async () => Buffer.alloc(0) },
      writer: {
        write: async (command, args, stdin) => {
          writes.push({ command, args, stdin });
        },
      },
    });

    const textResult = await clipboard.write({ kind: "text", text: "copied text" });
    expect(textResult).toEqual({ hash: hashClipboardText("copied text") });
    expect(writes[0]).toEqual({
      command: "xclip",
      args: ["-selection", "clipboard", "-i", "-t", "UTF8_STRING"],
      stdin: Buffer.from("copied text", "utf8"),
    });

    const imageResult = await clipboard.write({
      kind: "image",
      imagePngBase64: TINY_PNG.toString("base64"),
    });
    expect(imageResult).toEqual({ hash: hashClipboardImage(TINY_PNG) });
    expect(writes[1]).toEqual({
      command: "xclip",
      args: ["-selection", "clipboard", "-i", "-t", "image/png"],
      stdin: TINY_PNG,
    });
  });

  it("rejects non-PNG image payloads and invalid kinds", () => {
    expect(
      parseClipboardWriteInput({
        kind: "image",
        imagePngBase64: Buffer.from("not a png").toString("base64"),
      }),
    ).toMatchObject({ ok: false, status: 400 });
    expect(parseClipboardWriteInput({ kind: "html", html: "<b>hi</b>" })).toMatchObject({
      ok: false,
      status: 400,
    });
  });
});
