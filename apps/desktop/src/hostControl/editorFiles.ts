// @effect-diagnostics nodeBuiltinImport:off -- Native file handles, no-follow flags and exclusive hard links are required for note publication.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

// Match the native helper's UTF-16 limit. Each code unit needs at most three UTF-8 bytes.
const maxLength = 16_000;
const maxBytes = maxLength * 3;

export type SaveNoteResult = "saved" | "exists" | "failed";

export function validNoteName(name: string) {
  return (
    typeof name === "string" &&
    name.length <= 80 &&
    /^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/.test(name) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(name)
  );
}

function validText(text: string) {
  return (
    typeof text === "string" &&
    text.length <= maxLength &&
    !text.includes("\0") &&
    text.isWellFormed()
  );
}

async function readNote(file: NodeFSP.FileHandle) {
  const stat = await file.stat();
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) return null;
  // Probe one byte past the expected end, even if the file grows during the read.
  const bytes = Buffer.alloc(stat.size + 1);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  if (offset !== stat.size) return null;
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes.subarray(0, offset),
  );
  return validText(text) ? text : null;
}

async function writeAndVerify(file: NodeFSP.FileHandle, text: string) {
  try {
    await file.writeFile(text, "utf8");
    return (await readNote(file)) === text ? await file.stat({ bigint: true }) : null;
  } finally {
    await file.close();
  }
}

// The app owns this directory and its ancestors. Node cannot pin a directory
// across path operations against another process replacing it.
function noteStore(root: string) {
  const directory = NodePath.isAbsolute(root) ? NodePath.resolve(root) : null;
  let active = 0;

  async function run<T>(
    name: string,
    current: () => boolean,
    failure: T,
    operation: (path: string) => Promise<T>,
  ): Promise<T> {
    if (!directory || !validNoteName(name) || active >= 8) return failure;
    active++;
    try {
      if (!current()) return failure;
      return await operation(NodePath.join(directory, name.toLowerCase() + ".txt"));
    } catch {
      return failure;
    } finally {
      active--;
    }
  }

  return {
    save(
      name: string,
      text: string,
      current: () => boolean,
      verify?: () => Promise<void>,
    ): Promise<SaveNoteResult> {
      return run<SaveNoteResult>(name, current, "failed", async (path) => {
        if (!directory || !validText(text)) return "failed";
        await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
        if (!(await NodeFSP.lstat(directory)).isDirectory() || !current()) return "failed";
        const temp = NodePath.join(directory, "." + NodeCrypto.randomUUID() + ".tmp");
        const file = await NodeFSP.open(temp, "wx+", 0o600);
        let published: NodeFS.BigIntStats | null = null;
        let committed = false;
        try {
          let exists = false;
          try {
            const verified = await writeAndVerify(file, text);
            if (!verified || !current()) return "failed";
            // Recheck the pinned document after staging and again after publication.
            await verify?.();
            if (!current()) return "failed";
            // NodeFSP.link is atomic and fails if any entry already owns the name.
            try {
              await NodeFSP.link(temp, path);
              published = verified;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
              exists = true;
            }
          } finally {
            await NodeFSP.unlink(temp);
          }
          if (exists) {
            if (!current()) return "failed";
            const existing = await NodeFSP.lstat(path, { bigint: true });
            if (!existing.isFile() || existing.nlink !== 1n) return "failed";
            await verify?.();
            return current() ? "exists" : "failed";
          }
          if (current()) await verify?.();
          committed = current();
          return committed ? "saved" : "failed";
        } finally {
          if (published && !committed) {
            const entry = await NodeFSP.lstat(path, { bigint: true });
            if (entry.dev === published.dev && entry.ino === published.ino) {
              await NodeFSP.unlink(path);
            }
          }
        }
      });
    },

    load(name: string, current: () => boolean): Promise<string | null> {
      return run<string | null>(name, current, null, async (path) => {
        if (!directory || !(await NodeFSP.lstat(directory)).isDirectory()) return null;
        const entry = await NodeFSP.lstat(path, { bigint: true });
        if (!entry.isFile() || entry.nlink !== 1n || !current()) return null;
        const file = await NodeFSP.open(
          path,
          NodeFS.constants.O_RDONLY |
            (NodeFS.constants.O_NOFOLLOW ?? 0) |
            (NodeFS.constants.O_NONBLOCK ?? 0),
        );
        let text;
        try {
          const opened = await file.stat({ bigint: true });
          if (opened.dev !== entry.dev || opened.ino !== entry.ino) return null;
          text = await readNote(file);
        } finally {
          await file.close();
        }
        return current() ? text : null;
      });
    },
  };
}

export function createEditorFiles(root: string) {
  const source = noteStore(root);
  const review = noteStore(NodePath.join(root, "Review"));
  return {
    ...source,
    async copyForReview(
      name: string,
      expected: string,
      current: () => boolean,
      verify: () => Promise<void>,
    ): Promise<SaveNoteResult> {
      // The saved receipt supplies the entire destination. Never interpret document
      // contents or allow speech to choose a folder. Reverify around publication.
      const check = async () => {
        await verify();
        if (!current() || (await source.load(name, current)) !== expected || !current())
          throw Error("Saved note changed");
      };
      try {
        await check();
        const result = await review.save(name, expected, current, check);
        if (result !== "exists") return result;
        // Retrying the same copy is harmless. A different file is a conflict.
        if ((await review.load(name, current)) !== expected) return "failed";
        await check();
        return "exists";
      } catch {
        return "failed";
      }
    },
  };
}
