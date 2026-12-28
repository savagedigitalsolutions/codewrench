import { describe, expect, it } from "vite-plus/test";

import {
  base64ToBytes,
  bytesToBase64,
  classifyClipboardShortcut,
  extractClipboardDataTransfer,
  sendRemoteClipboardShortcut,
} from "./computerClipboard";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

describe("classifyClipboardShortcut", () => {
  it("recognizes Cmd+C/X/V and Cmd+Shift+V on macOS", () => {
    const base = { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
    expect(classifyClipboardShortcut({ ...base, key: "c", code: "KeyC" }, "MacIntel")).toBe("copy");
    expect(classifyClipboardShortcut({ ...base, key: "x", code: "KeyX" }, "MacIntel")).toBe("cut");
    expect(classifyClipboardShortcut({ ...base, key: "v", code: "KeyV" }, "MacIntel")).toBe(
      "paste",
    );
    expect(
      classifyClipboardShortcut({ ...base, shiftKey: true, key: "V", code: "KeyV" }, "MacIntel"),
    ).toBe("paste-plain");
    // Ctrl+C on macOS should pass straight through (e.g. terminal SIGINT) rather than intercepting.
    expect(
      classifyClipboardShortcut(
        { metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, key: "c", code: "KeyC" },
        "MacIntel",
      ),
    ).toBeNull();
  });

  it("recognizes Ctrl+C/X/V and Ctrl+Shift+V on Windows and Linux", () => {
    const base = { metaKey: false, ctrlKey: true, altKey: false, shiftKey: false };
    expect(classifyClipboardShortcut({ ...base, key: "c", code: "KeyC" }, "Win32")).toBe("copy");
    expect(classifyClipboardShortcut({ ...base, key: "v", code: "KeyV" }, "Linux x86_64")).toBe(
      "paste",
    );
    expect(
      classifyClipboardShortcut({ ...base, shiftKey: true, key: "V", code: "KeyV" }, "Win32"),
    ).toBe("paste-plain");
  });
});

describe("sendRemoteClipboardShortcut", () => {
  it("presses and releases Control_L + key cleanly", () => {
    const sent: Array<[number, string | null, boolean | undefined]> = [];
    const rfb = {
      sendKey: (keysym: number, code: string | null, down?: boolean) => {
        sent.push([keysym, code, down]);
      },
    };
    sendRemoteClipboardShortcut(rfb, "paste");
    expect(sent).toEqual([
      [0xffe3, "ControlLeft", true],
      [0x0076, "KeyV", true],
      [0x0076, "KeyV", false],
      [0xffe3, "ControlLeft", false],
    ]);
  });

  it("includes Shift_L for paste-plain", () => {
    const sent: Array<[number, string | null, boolean | undefined]> = [];
    const rfb = {
      sendKey: (keysym: number, code: string | null, down?: boolean) => {
        sent.push([keysym, code, down]);
      },
    };
    sendRemoteClipboardShortcut(rfb, "paste-plain");
    expect(sent).toEqual([
      [0xffe3, "ControlLeft", true],
      [0xffe1, "ShiftLeft", true],
      [0x0076, "KeyV", true],
      [0x0076, "KeyV", false],
      [0xffe1, "ShiftLeft", false],
      [0xffe3, "ControlLeft", false],
    ]);
  });
});

describe("extractClipboardDataTransfer", () => {
  it("round-trips bytes and base64 cleanly", () => {
    const bytes = base64ToBytes(TINY_PNG_BASE64);
    expect(bytesToBase64(bytes)).toBe(TINY_PNG_BASE64);
  });

  it("prefers non-empty plain text over image previews", async () => {
    const pngBlob = new Blob([Uint8Array.from(base64ToBytes(TINY_PNG_BASE64))], {
      type: "image/png",
    });
    const dt = {
      getData: (type: string) => (type === "text/plain" ? "hello spreadsheet" : ""),
      items: [{ kind: "file", type: "image/png", getAsFile: () => pngBlob }],
      files: [],
    } as unknown as DataTransfer;
    expect(await extractClipboardDataTransfer(dt)).toEqual({
      kind: "text",
      text: "hello spreadsheet",
    });
  });

  it("extracts PNG images when text/plain is empty", async () => {
    const pngBlob = new Blob([Uint8Array.from(base64ToBytes(TINY_PNG_BASE64))], {
      type: "image/png",
    });
    const dt = {
      getData: () => "",
      items: [{ kind: "file", type: "image/png", getAsFile: () => pngBlob }],
      files: [],
    } as unknown as DataTransfer;
    expect(await extractClipboardDataTransfer(dt)).toEqual({
      kind: "image",
      mimeType: "image/png",
      imagePngBase64: TINY_PNG_BASE64,
    });
  });
});
