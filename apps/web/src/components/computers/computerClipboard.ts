import type RFB from "@novnc/novnc";
import {
  COMPUTER_CLIPBOARD_MAX_IMAGE_BYTES,
  COMPUTER_CLIPBOARD_MAX_TEXT_BYTES,
  type DesktopClipboardContent,
  type DesktopClipboardWriteInput,
} from "@t3tools/contracts";

import { CONTROL_LEFT } from "./computers.logic";

const SHIFT_LEFT = { keysym: 0xffe1, code: "ShiftLeft" } as const;
const KEY_C = { keysym: 0x0063, code: "KeyC" } as const;
const KEY_X = { keysym: 0x0078, code: "KeyX" } as const;
const KEY_V = { keysym: 0x0076, code: "KeyV" } as const;

export type ClipboardShortcutAction = "copy" | "cut" | "paste" | "paste-plain";

const MAC_PLATFORM = /Mac|iPhone|iPad|iPod/i;

function isMacPlatform(platform: string): boolean {
  return MAC_PLATFORM.test(platform);
}

/**
 * Classifies a local copy/cut/paste keyboard shortcut for the focused computer screen.
 * Uses Command on Apple platforms and Control everywhere else.
 */
export function classifyClipboardShortcut(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  platform: string,
): ClipboardShortcutAction | null {
  if (event.altKey) return null;
  const isMac = isMacPlatform(platform);
  const primary = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!primary) return null;

  const key = event.key.toLowerCase();
  if ((key === "c" || event.code === "KeyC") && !event.shiftKey) return "copy";
  if ((key === "x" || event.code === "KeyX") && !event.shiftKey) return "cut";
  if (key === "v" || event.code === "KeyV") {
    return event.shiftKey ? "paste-plain" : "paste";
  }
  return null;
}

/**
 * Sends the matching Linux Ctrl+C / Ctrl+X / Ctrl+V / Ctrl+Shift+V sequence to the remote desktop.
 */
export function sendRemoteClipboardShortcut(
  rfb: Pick<RFB, "sendKey">,
  action: ClipboardShortcutAction,
): void {
  const key = action === "copy" ? KEY_C : action === "cut" ? KEY_X : KEY_V;
  const shift = action === "paste-plain";
  rfb.sendKey(CONTROL_LEFT.keysym, CONTROL_LEFT.code, true);
  if (shift) rfb.sendKey(SHIFT_LEFT.keysym, SHIFT_LEFT.code, true);
  rfb.sendKey(key.keysym, key.code, true);
  rfb.sendKey(key.keysym, key.code, false);
  if (shift) rfb.sendKey(SHIFT_LEFT.keysym, SHIFT_LEFT.code, false);
  rfb.sendKey(CONTROL_LEFT.keysym, CONTROL_LEFT.code, false);
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

const textByteLength = (text: string): number => new TextEncoder().encode(text).byteLength;

async function blobToPngBase64(blob: Blob): Promise<string | null> {
  if (blob.size === 0) return null;
  if (blob.type === "image/png") {
    if (blob.size > COMPUTER_CLIPBOARD_MAX_IMAGE_BYTES) return null;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return bytes.byteLength > 0 ? bytesToBase64(bytes) : null;
  }
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") {
    return null;
  }
  try {
    const bitmap = await createImageBitmap(blob);
    try {
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext("2d");
      if (ctx === null) return null;
      ctx.drawImage(bitmap, 0, 0);
      const pngBlob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/png"),
      );
      if (
        pngBlob === null ||
        pngBlob.size === 0 ||
        pngBlob.size > COMPUTER_CLIPBOARD_MAX_IMAGE_BYTES
      ) {
        return null;
      }
      return bytesToBase64(new Uint8Array(await pngBlob.arrayBuffer()));
    } finally {
      bitmap.close();
    }
  } catch {
    return null;
  }
}

/**
 * Extracts text or a PNG image from a synchronous DOM `paste` event's `DataTransfer`.
 * Text is preferred when non-empty (e.g. rich text / spreadsheet copies that also include an image
 * preview); pure image/screenshot copies yield PNG.
 */
export async function extractClipboardDataTransfer(
  dataTransfer: DataTransfer | null | undefined,
): Promise<DesktopClipboardContent> {
  if (!dataTransfer) return { kind: "empty" };
  const text = dataTransfer.getData("text/plain");
  if (text.length > 0 && textByteLength(text) <= COMPUTER_CLIPBOARD_MAX_TEXT_BYTES) {
    return { kind: "text", text };
  }

  let imageFile: Blob | null = null;
  if (dataTransfer.items) {
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind !== "file") continue;
      if (item.type === "image/png") {
        imageFile = item.getAsFile();
        if (imageFile !== null) break;
      }
      if (imageFile === null && item.type.startsWith("image/")) {
        imageFile = item.getAsFile();
      }
    }
  }
  if (imageFile === null && dataTransfer.files) {
    for (const file of Array.from(dataTransfer.files)) {
      if (file.type === "image/png") {
        imageFile = file;
        break;
      }
      if (imageFile === null && file.type.startsWith("image/")) {
        imageFile = file;
      }
    }
  }

  if (imageFile !== null) {
    const imagePngBase64 = await blobToPngBase64(imageFile);
    if (imagePngBase64 !== null) {
      return { kind: "image", mimeType: "image/png", imagePngBase64 };
    }
  }

  return { kind: "empty" };
}

/**
 * Reads the local system clipboard (UTF-8 text or PNG image).
 * Uses the native Electron bridge when available (no permission prompt, works on macOS/Windows),
 * falling back to the Web Async Clipboard API in browsers.
 */
export async function readLocalClipboard(): Promise<DesktopClipboardContent> {
  const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
  if (typeof bridge?.readClipboard === "function") {
    try {
      return await bridge.readClipboard();
    } catch {
      // Fall through to navigator.clipboard.
    }
  }

  const navClipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  if (!navClipboard) return { kind: "empty" };

  if (typeof navClipboard.read === "function") {
    try {
      const items = await navClipboard.read();
      for (const item of items) {
        if (item.types.includes("text/plain")) {
          const text = await (await item.getType("text/plain")).text();
          if (text.length > 0 && textByteLength(text) <= COMPUTER_CLIPBOARD_MAX_TEXT_BYTES) {
            return { kind: "text", text };
          }
        }
      }
      for (const item of items) {
        const imageType = item.types.includes("image/png")
          ? "image/png"
          : item.types.find((type) => type.startsWith("image/"));
        if (!imageType) continue;
        const blob = await item.getType(imageType);
        const imagePngBase64 = await blobToPngBase64(blob);
        if (imagePngBase64 !== null) {
          return { kind: "image", mimeType: "image/png", imagePngBase64 };
        }
      }
      return { kind: "empty" };
    } catch {
      // Fall through to readText.
    }
  }

  if (typeof navClipboard.readText === "function") {
    try {
      const text = await navClipboard.readText();
      if (text.length > 0 && textByteLength(text) <= COMPUTER_CLIPBOARD_MAX_TEXT_BYTES) {
        return { kind: "text", text };
      }
    } catch {
      // Clipboard read permission denied or unavailable.
    }
  }

  return { kind: "empty" };
}

/**
 * Writes UTF-8 text or a PNG image to the local system clipboard.
 * Returns true if the write succeeded.
 */
export async function writeLocalClipboard(input: DesktopClipboardWriteInput): Promise<boolean> {
  const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
  if (typeof bridge?.writeClipboard === "function") {
    try {
      await bridge.writeClipboard(input);
      return true;
    } catch {
      // Fall through to navigator.clipboard.
    }
  }

  const navClipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  if (!navClipboard) return false;

  if (input.kind === "text") {
    if (typeof navClipboard.writeText !== "function") return false;
    try {
      await navClipboard.writeText(input.text);
      return true;
    } catch {
      return false;
    }
  }

  if (typeof navClipboard.write !== "function" || typeof ClipboardItem === "undefined") {
    return false;
  }
  try {
    const bytes = base64ToBytes(input.imagePngBase64);
    const blob = new Blob([Uint8Array.from(bytes)], { type: "image/png" });
    await navClipboard.write([new ClipboardItem({ "image/png": blob })]);
    return true;
  } catch {
    return false;
  }
}
