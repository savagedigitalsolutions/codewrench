// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - computerd runs alone in the container image with only Node built-ins, no Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

import type { Runner } from "./actions.ts";

/**
 * Reads and writes the X11 CLIPBOARD selection on :1 using xclip.
 *
 * Supports UTF-8 text and PNG images so the user can copy and paste both text and screenshots
 * between their local machine and the agent computer.
 *
 * Important xclip quirk: `xclip -i` forks a background child to serve X11 SelectionRequest
 * events until another client takes ownership of CLIPBOARD. That child inherits stdout/stderr
 * unless they are `"ignore"`, so writes MUST spawn with `stdio: ["pipe", "ignore", "ignore"]`
 * and wait for the parent process exit rather than waiting for output pipes to close.
 */

export const MAX_CLIPBOARD_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_CLIPBOARD_IMAGE_BYTES = 16 * 1024 * 1024;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const READ_TIMEOUT_MS = 3_000;
const WRITE_TIMEOUT_MS = 5_000;

export type ClipboardContent =
  | { readonly kind: "empty"; readonly hash: "" }
  | { readonly kind: "text"; readonly text: string; readonly hash: string }
  | {
      readonly kind: "image";
      readonly mimeType: "image/png";
      readonly imagePngBase64: string;
      readonly hash: string;
    };

export type ClipboardWriteInput =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "image"; readonly imagePngBase64: string };

export interface ClipboardWriteResult {
  readonly hash: string;
}

export interface ClipboardWriter {
  readonly write: (
    command: string,
    args: ReadonlyArray<string>,
    stdin: Buffer,
    timeoutMs: number,
  ) => Promise<void>;
}

export interface Clipboard {
  readonly read: () => Promise<ClipboardContent>;
  readonly write: (input: ClipboardWriteInput) => Promise<ClipboardWriteResult>;
}

export interface ClipboardDeps {
  readonly runner: Runner;
  readonly writer: ClipboardWriter;
}

export const hashClipboardText = (text: string): string =>
  `text:${NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex")}`;

export const hashClipboardImage = (pngBytes: Buffer): string =>
  `image:${NodeCrypto.createHash("sha256").update(pngBytes).digest("hex")}`;

export const isValidPngBuffer = (buffer: Buffer): boolean =>
  buffer.length >= PNG_MAGIC.length && buffer.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);

export const createSpawnClipboardWriter = (
  env: NodeJS.ProcessEnv,
  spawn: typeof NodeChildProcess.spawn = NodeChildProcess.spawn,
): ClipboardWriter => ({
  write: (command, args, stdin, timeoutMs) =>
    new Promise((resolve, reject) => {
      const child = spawn(command, [...args], {
        env,
        stdio: ["pipe", "ignore", "ignore"],
      });
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(new Error(`${command} timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      child.once("error", (error) => finish(error));
      child.once("exit", (code, signal) => {
        if (code === 0) finish();
        else finish(new Error(`${command} exited with ${code ?? signal ?? "unknown"}.`));
      });
      child.stdin?.once("error", (error) => {
        // EPIPE can happen if xclip exits early with an error; the exit listener will also fire.
        finish(error);
      });
      child.stdin?.end(stdin);
    }),
});

export const parseClipboardWriteInput = (
  value: unknown,
):
  | { readonly ok: true; readonly input: ClipboardWriteInput; readonly bytes: Buffer }
  | { readonly ok: false; readonly status: number; readonly message: string } => {
  if (typeof value !== "object" || value === null) {
    return { ok: false, status: 400, message: "Clipboard body must be a JSON object." };
  }
  const record = value as Record<string, unknown>;
  if (record.kind === "text") {
    if (typeof record.text !== "string") {
      return { ok: false, status: 400, message: "Text clipboard payload must include a string." };
    }
    const bytes = Buffer.from(record.text, "utf8");
    if (bytes.length > MAX_CLIPBOARD_TEXT_BYTES) {
      return {
        ok: false,
        status: 413,
        message: "Clipboard text exceeds the 2 MB limit.",
      };
    }
    return { ok: true, input: { kind: "text", text: record.text }, bytes };
  }
  if (record.kind === "image") {
    if (typeof record.imagePngBase64 !== "string" || record.imagePngBase64.length === 0) {
      return {
        ok: false,
        status: 400,
        message: "Image clipboard payload must include imagePngBase64.",
      };
    }
    // Reject obvious oversize base64 before decoding.
    if (record.imagePngBase64.length > Math.ceil((MAX_CLIPBOARD_IMAGE_BYTES * 4) / 3) + 16) {
      return {
        ok: false,
        status: 413,
        message: "Clipboard image exceeds the 16 MB limit.",
      };
    }
    const bytes = Buffer.from(record.imagePngBase64, "base64");
    if (bytes.length > MAX_CLIPBOARD_IMAGE_BYTES) {
      return {
        ok: false,
        status: 413,
        message: "Clipboard image exceeds the 16 MB limit.",
      };
    }
    if (!isValidPngBuffer(bytes)) {
      return {
        ok: false,
        status: 400,
        message: "Clipboard image must be a valid PNG.",
      };
    }
    return {
      ok: true,
      input: { kind: "image", imagePngBase64: record.imagePngBase64 },
      bytes,
    };
  }
  return { ok: false, status: 400, message: 'Clipboard kind must be "text" or "image".' };
};

export const createClipboard = (deps: ClipboardDeps): Clipboard => {
  const readTarget = (target: string): Promise<Buffer | null> =>
    deps.runner
      .run("xclip", ["-selection", "clipboard", "-o", "-t", target], READ_TIMEOUT_MS)
      .catch(() => null);

  return {
    read: async () => {
      const targetsRaw = await readTarget("TARGETS");
      if (targetsRaw === null) {
        return { kind: "empty", hash: "" };
      }
      const targets = new Set(
        targetsRaw
          .toString("utf8")
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .filter((line) => line.length > 0),
      );

      const hasPng = targets.has("image/png");
      const textTarget = targets.has("UTF8_STRING")
        ? "UTF8_STRING"
        : targets.has("text/plain;charset=utf-8")
          ? "text/plain;charset=utf-8"
          : targets.has("text/plain")
            ? "text/plain"
            : targets.has("STRING")
              ? "STRING"
              : null;

      // Prefer non-empty text when both text and image preview targets exist (e.g. spreadsheets).
      // When copying an image from Chromium or an image viewer, text targets are absent or empty.
      if (textTarget !== null) {
        const textRaw = await readTarget(textTarget);
        if (textRaw !== null && textRaw.length > 0 && textRaw.length <= MAX_CLIPBOARD_TEXT_BYTES) {
          const text = textRaw.toString("utf8");
          if (text.length > 0) {
            return { kind: "text", text, hash: hashClipboardText(text) };
          }
        }
      }

      if (hasPng) {
        const pngRaw = await readTarget("image/png");
        if (
          pngRaw !== null &&
          pngRaw.length > 0 &&
          pngRaw.length <= MAX_CLIPBOARD_IMAGE_BYTES &&
          isValidPngBuffer(pngRaw)
        ) {
          return {
            kind: "image",
            mimeType: "image/png",
            imagePngBase64: pngRaw.toString("base64"),
            hash: hashClipboardImage(pngRaw),
          };
        }
      }

      return { kind: "empty", hash: "" };
    },

    write: async (input) => {
      if (input.kind === "text") {
        const bytes = Buffer.from(input.text, "utf8");
        if (bytes.length > MAX_CLIPBOARD_TEXT_BYTES) {
          throw new Error("Clipboard text exceeds the 2 MB limit.");
        }
        await deps.writer.write(
          "xclip",
          ["-selection", "clipboard", "-i", "-t", "UTF8_STRING"],
          bytes,
          WRITE_TIMEOUT_MS,
        );
        return { hash: hashClipboardText(input.text) };
      }
      const bytes = Buffer.from(input.imagePngBase64, "base64");
      if (bytes.length > MAX_CLIPBOARD_IMAGE_BYTES) {
        throw new Error("Clipboard image exceeds the 16 MB limit.");
      }
      if (!isValidPngBuffer(bytes)) {
        throw new Error("Clipboard image must be a valid PNG.");
      }
      await deps.writer.write(
        "xclip",
        ["-selection", "clipboard", "-i", "-t", "image/png"],
        bytes,
        WRITE_TIMEOUT_MS,
      );
      return { hash: hashClipboardImage(bytes) };
    },
  };
};
