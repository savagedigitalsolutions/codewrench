// @effect-diagnostics nodeBuiltinImport:off -- Exclusive hard links and link-aware checks are required so a move never replaces a file.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  checkFileMove,
  checkOpenTarget,
  checkOwnFile,
  type FilePlatform,
  type FileScope,
  isWholeThing,
  refusedInsideFolder,
  sameSpelling,
} from "./handsPolicy.ts";
import type { PlaceCheck, PlaceUse } from "./handsPlaces.ts";

/**
 * Moving, renaming and trashing the owner's files for an agent. Nothing is ever overwritten or
 * deleted for good, every path is checked again where its links really lead, and each move is
 * remembered until the app closes so it can be put back.
 */
export type FileOutcome =
  | { readonly ok: true; readonly note?: string }
  | {
      readonly ok: false;
      /** `uncertain`: it was done in part. */
      readonly code: "blocked" | "not_found" | "failed" | "uncertain";
      readonly reason: string;
    };

interface Identity {
  readonly dev: bigint;
  readonly ino: bigint;
}
interface Moved extends Identity {
  readonly from: string;
  readonly to: string;
}
/** One item the owner is asked about, tied to the file itself and not only to its path. */
export interface TrashItem extends Identity {
  readonly path: string;
}
type Refusal = Extract<FileOutcome, { ok: false }>;

const failed = <Code extends Refusal["code"]>(code: Code, reason: string) =>
  ({ ok: false, code, reason }) as const;
/** One file under both names, as neither would go. */
class LeftInBoth extends Error {}
/** The disk copied instead of renaming and then stopped, and the copy could not be taken away. */
class CopyLeft extends Error {}
const codeOf = (cause: unknown) =>
  cause instanceof Error && "code" in cause ? String(cause.code) : "";
const look = (path: string) => NodeFSP.lstat(path, { bigint: true }).catch(() => null);
const isSame = (a: Identity | null, b: Identity | null) =>
  a !== null && b !== null && a.dev === b.dev && a.ino === b.ino;
const alreadyThere = () => Object.assign(new Error("exists"), { code: "EEXIST" });

/** The same place with every folder link on the way followed. The last name is left as it is. */
async function realPlace(path: string): Promise<string | null> {
  const folder = await NodeFSP.realpath(NodePath.dirname(path)).catch(() => null);
  return folder === null ? null : NodePath.join(folder, NodePath.basename(path));
}

/** A larger copy takes too long to compare, so it is left and reported. */
const COMPARE_MAX_BYTES = 64n * 1024n * 1024n;
const isSameText = async (a: string, b: string) => {
  const [one, two] = await Promise.all([NodeFSP.readFile(a), NodeFSP.readFile(b)]);
  return one.equals(two);
};

/** Takes the new name with an empty file, so nothing else can, then moves over that. */
async function moveOverPlaceholder(from: string, to: string): Promise<void> {
  const handle = await NodeFSP.open(to, "wx");
  const mine = await handle.stat({ bigint: true }).finally(() => handle.close());
  const placeholder = await look(to);
  if (!isSame(placeholder, mine) || placeholder?.size !== 0n) throw alreadyThere();
  try {
    await NodeFSP.rename(from, to);
  } catch (cause) {
    await removeCopy(from, to, mine);
    throw cause;
  }
}

/**
 * After a move that failed, takes away what it left at the new place: the empty file, or a whole
 * copy written into it. Anything else there stays. The original is never touched.
 */
async function removeCopy(from: string, to: string, mine: Identity): Promise<void> {
  const [original, left] = await Promise.all([look(from), look(to)]);
  // Without the original, what is there may be the only one.
  if (left === null || original === null) return;
  const isWhole = async () =>
    left.size === original.size &&
    left.size <= COMPARE_MAX_BYTES &&
    (await isSameText(from, to).catch(() => false));
  const isOurs = isSame(left, mine) && !isSame(left, original);
  if (!isOurs || !(left.size === 0n || (await isWhole()))) throw new CopyLeft();
  const now = await look(to);
  if (!isSame(now, left) || now?.mtimeNs !== left.mtimeNs) throw new CopyLeft();
  await NodeFSP.unlink(to).catch(() => {
    throw new CopyLeft();
  });
}

/** Moves without replacing what is there, even something that appears at the last moment. */
async function moveWithoutReplacing(
  from: string,
  to: string,
  source: Identity & { isFile(): boolean },
  platform: FilePlatform,
): Promise<void> {
  if (sameSpelling(from) === sameSpelling(to)) {
    // One file under another spelling, or two files on a disk that tells the spellings apart.
    const there = await look(to);
    if (there !== null && !isSame(there, source)) throw alreadyThere();
    await NodeFSP.rename(from, to);
    return;
  }
  if (source.isFile()) {
    try {
      await NodeFSP.link(from, to);
    } catch (cause) {
      if (["EEXIST", "ENOENT", "EXDEV", "EACCES"].includes(codeOf(cause))) throw cause;
      // Some disks, such as exFAT cards, have no hard links.
      await moveOverPlaceholder(from, to);
      return;
    }
    try {
      await NodeFSP.unlink(from);
    } catch (cause) {
      // The old name would not go, so the new one must not stay.
      if ((await look(from)) !== null && isSame(await look(to), source)) {
        await NodeFSP.unlink(to).catch(() => {
          throw new LeftInBoth();
        });
      }
      throw cause;
    }
    return;
  }
  if ((await look(to)) !== null) throw alreadyThere();
  if (platform === "win32") {
    // Windows never renames a folder over something else.
    await NodeFSP.rename(from, to);
    return;
  }
  // Elsewhere a folder may replace an empty one, so that one is ours.
  await NodeFSP.mkdir(to);
  try {
    await NodeFSP.rename(from, to);
  } catch (cause) {
    // Without the first, what is there may be the only one.
    if ((await look(from)) === null) throw cause;
    await NodeFSP.rmdir(to).catch(() => undefined);
    // Only an empty folder goes, so one that is still there holds part of a copy.
    if ((await look(to)) !== null) throw new CopyLeft();
    throw cause;
  }
}

/** A folder takes everything in it along, so what it holds is held to the same limits. */
const FOLDER_MAX_ENTRIES = 50_000;
async function checkInside(
  folder: string,
  platform: FilePlatform,
  use: "move" | "trash",
): Promise<Refusal | null> {
  const next = [folder];
  let seen = 0;
  while (next.length > 0) {
    const at = next.pop()!;
    const entries = await NodeFSP.readdir(at, { withFileTypes: true }).catch(() => null);
    if (entries === null) return failed("failed", "That folder could not be read all the way.");
    seen += entries.length;
    if (seen > FOLDER_MAX_ENTRIES) {
      return failed("blocked", "That folder holds too many files to check.");
    }
    for (const entry of entries) {
      const reason = refusedInsideFolder(entry.name, platform, use, entry.isDirectory());
      if (reason !== null) return failed("blocked", reason);
      if (entry.isDirectory() && !isWholeThing(entry.name)) {
        next.push(NodePath.join(at, entry.name));
      }
    }
  }
  return null;
}

/** What a failed move tells the agent, by the error and by what is on the disk after it. */
const explain = async (cause: unknown, from: string, to: string) => {
  const [first, second] = await Promise.all([look(from), look(to)]);
  if (first === null) {
    return failed(
      "uncertain",
      second === null
        ? `The move gave an error, and nothing is at ${from} or ${to} now. Tell the owner, and do not repeat the move.`
        : `The move gave an error, and only what is at ${to} is left, which may not be whole. Nothing is at ${from} any more. Tell the owner, and do not repeat the move.`,
    );
  }
  if (cause instanceof LeftInBoth) {
    return failed(
      "uncertain",
      `The move stopped half way: the file is now at both ${from} and ${to}. They are one file, so a change to one changes the other. Tell the owner, and do not repeat the move.`,
    );
  }
  if (cause instanceof CopyLeft) {
    return failed(
      "uncertain",
      `The move failed and left a copy at ${to}, which may not be whole. The original is still at ${from}. Tell the owner, and do not repeat the move.`,
    );
  }
  switch (codeOf(cause)) {
    case "EEXIST":
    case "ENOTEMPTY":
      return failed("blocked", "Something with that name is already there. Nothing was replaced.");
    case "EXDEV":
      return failed("blocked", "That is on another disk. Files are only moved within one disk.");
    case "ENOENT":
      return failed("not_found", "That file is no longer there.");
    case "EACCES":
    case "EPERM":
    case "EBUSY":
      return failed("failed", "The system did not allow it, or the file is in use.");
    default:
      return failed("failed", "The file could not be moved.");
  }
};

export interface HandsFilesOptions {
  readonly scope: () => FileScope;
  /** Puts one item in the Trash or Recycle Bin. */
  readonly trash: (path: string) => Promise<void>;
  /** What the path alone cannot show, such as a network drive. */
  readonly checkPlace?: PlaceCheck;
}

const HISTORY_MAX = 1_000;

export class HandsFiles {
  private readonly options: HandsFilesOptions;
  private history: Moved[] = [];

  constructor(options: HandsFilesOptions) {
    this.options = options;
  }

  get canUndo(): boolean {
    return this.history.length > 0;
  }

  /** Forgets the moves of a session that ended. */
  clear(): void {
    this.history = [];
  }

  async move(from: string, to: string): Promise<FileOutcome> {
    const place = await this.checkedMove(from, to);
    if (!place.ok) return place;
    const before = await look(place.from);
    if (before === null) return failed("not_found", "There is no file at that path.");
    if (before.isSymbolicLink()) return failed("blocked", "Links and shortcuts are not moved.");
    const { platform } = this.options.scope();
    if (before.isDirectory() && !isWholeThing(place.from)) {
      const refusal = await checkInside(place.from, platform, "move");
      if (refusal !== null) return refusal;
    }
    try {
      await moveWithoutReplacing(place.from, place.to, before, platform);
    } catch (cause) {
      return await explain(cause, place.from, place.to);
    }
    this.history.push({ from: place.from, to: place.to, dev: before.dev, ino: before.ino });
    if (this.history.length > HISTORY_MAX) this.history.shift();
    return { ok: true };
  }

  /**
   * Checks what `trash` would take, before the owner is asked about it. The answer is the real
   * place, which is what the question should name.
   */
  async checkTrash(path: string): Promise<({ readonly ok: true } & TrashItem) | Refusal> {
    const scope = this.options.scope();
    const given = checkOwnFile(path, scope);
    if (!given.ok) return failed("blocked", given.reason);
    const real = await realPlace(given.path);
    if (real === null) return failed("not_found", "There is no file at that path.");
    const checked = checkOwnFile(real, scope);
    if (!checked.ok) return failed("blocked", checked.reason);
    const now = await look(real);
    if (now === null) return failed("not_found", "There is no file at that path.");
    const place = await this.refusePlace(real, "trash");
    if (place !== null) return place;
    if (now.isDirectory() && !isWholeThing(real)) {
      const refusal = await checkInside(real, scope.platform, "trash");
      if (refusal !== null) return refusal;
    }
    return { ok: true, path: real, dev: now.dev, ino: now.ino };
  }

  /** Checks a document or folder before it is opened. The answer is where it really is. */
  async checkOpen(target: string): Promise<
    | {
        readonly ok: true;
        readonly kind: "path";
        readonly path: string;
        /** The owner is asked first, as opening one can do more than show it. */
        readonly asks?: true;
      }
    | Refusal
  > {
    const { platform } = this.options.scope();
    const allowed = async (path: string) => {
      // The path itself is judged first: only asking Windows about a network path signs in to it.
      const named = checkOpenTarget(path, { platform, folder: true });
      if (!named.ok) return named;
      const there = await NodeFSP.stat(path).catch(() => null);
      return checkOpenTarget(path, { platform, folder: there?.isDirectory() === true });
    };
    const given = await allowed(target);
    if (!given.ok) return failed("blocked", given.reason);
    if (given.kind !== "path") return failed("blocked", "That is not a file on this computer.");
    const path = await NodeFSP.realpath(given.path).catch(() => null);
    if (path === null) return failed("not_found", "There is nothing at that path.");
    const real = await allowed(path);
    if (!real.ok) return failed("blocked", real.reason);
    const asks = real.kind === "path" && (given.asks === true || real.asks === true);
    return (
      (await this.refusePlace(path, "open")) ?? {
        ok: true,
        kind: "path",
        path,
        ...(asks ? { asks } : {}),
      }
    );
  }

  /** Call only with what `checkTrash` gave and the owner said yes to. */
  async trash(item: TrashItem): Promise<FileOutcome> {
    const checked = await this.checkTrash(item.path);
    if (!checked.ok) return checked;
    if (!isSame(checked, item) || checked.path !== item.path) {
      return failed(
        "blocked",
        "Something else is at that path now, so nothing was put in the Trash.",
      );
    }
    try {
      await this.options.trash(checked.path);
    } catch {
      return isSame(await look(checked.path), item)
        ? failed("failed", "The file could not be put in the Trash.")
        : failed("uncertain", "The file is gone, but the Trash did not confirm that it has it.");
    }
    return isSame(await look(checked.path), item)
      ? failed("failed", "The file is still there.")
      : { ok: true, note: "It is in the Trash or Recycle Bin and can be put back from there." };
  }

  /**
   * Puts the last moved file back, unless it or its old place changed since. A move that cannot
   * be undone is left as it is, and the next undo goes on to the one before it.
   */
  async undo(): Promise<FileOutcome> {
    const last = this.history.at(-1);
    if (last === undefined) return failed("not_found", "There is no file move to undo.");
    const now = await look(last.to);
    if (now === null || !isSame(now, last)) {
      this.history.pop();
      return failed("not_found", "The moved file is no longer where it was put, or was replaced.");
    }
    const place = await this.checkedMove(last.to, last.from);
    if (!place.ok) {
      this.history.pop();
      return place;
    }
    try {
      await moveWithoutReplacing(last.to, last.from, now, this.options.scope().platform);
    } catch (cause) {
      const outcome = await explain(cause, last.to, last.from);
      // A file that is only in use can be tried again.
      if (outcome.code !== "failed") this.history.pop();
      return outcome;
    }
    this.history.pop();
    return { ok: true };
  }

  private async checkedMove(
    from: string,
    to: string,
  ): Promise<
    | { readonly ok: true; readonly from: string; readonly to: string }
    | Extract<FileOutcome, { ok: false }>
  > {
    const scope = this.options.scope();
    const given = checkFileMove(from, to, scope);
    if (!given.ok) {
      const target = checkOwnFile(to, scope);
      const isFolder = target.ok && (await look(target.path))?.isDirectory() === true;
      return failed(
        "blocked",
        isFolder && target.path !== from
          ? "That is a folder. Give the whole new path, with the file name in it."
          : given.reason,
      );
    }
    const realFrom = await realPlace(given.from);
    if (realFrom === null) return failed("not_found", "There is no file at that path.");
    const realTo = await realPlace(given.to);
    if (realTo === null) return failed("not_found", "The folder to move it to does not exist.");
    const real = checkFileMove(realFrom, realTo, scope);
    if (!real.ok) return failed("blocked", real.reason);
    if ((await look(realFrom)) === null) {
      return failed("not_found", "There is no file at that path.");
    }
    return (
      (await this.refusePlace(realFrom, "move")) ??
      (await this.refusePlace(NodePath.dirname(realTo), "into")) ??
      real
    );
  }

  private async refusePlace(path: string, use: PlaceUse): Promise<Refusal | null> {
    const reason = (await this.options.checkPlace?.(path, use)) ?? null;
    return reason === null ? null : failed("blocked", reason);
  }
}
