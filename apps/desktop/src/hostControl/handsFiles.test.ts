// @effect-diagnostics nodeBuiltinImport:off -- Tests move real files in a temporary folder.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { HandsFiles } from "./handsFiles.ts";

let home: string;
let files: HandsFiles;
const trashed: string[] = [];
const at = (...names: string[]) => NodePath.join(home, ...names);
const read = (path: string) => NodeFSP.readFile(path, "utf8");

beforeEach(async () => {
  home = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "hands-files-")),
  );
  for (const folder of ["Documents", "Downloads", "Private"]) await NodeFSP.mkdir(at(folder));
  await NodeFSP.writeFile(at("Downloads", "a.txt"), "first");
  trashed.length = 0;
  files = new HandsFiles({
    scope: () => ({ platform: "darwin", roots: [at("Documents"), at("Downloads")] }),
    trash: async (path) => {
      trashed.push(path);
      await NodeFSP.rename(path, at("Private", "trashed"));
    },
  });
});
const promises = NodeModule.createRequire(import.meta.url)("node:fs/promises") as typeof NodeFSP;
const originals = { ...promises };
/** Makes the disk answer differently for one test. */
const onDisk = (changed: Partial<typeof NodeFSP>) => {
  Object.assign(promises, changed);
  NodeModule.syncBuiltinESMExports();
};
afterEach(async () => {
  onDisk(originals);
  await NodeFSP.rm(home, { recursive: true, force: true });
});
const refuseWith = (code: string) => async () => {
  throw Object.assign(new Error(code), { code });
};

describe("moving the owner's files", () => {
  it("moves a file and puts it back", async () => {
    expect(await files.move(at("Downloads", "a.txt"), at("Documents", "b.txt"))).toEqual({
      ok: true,
    });
    expect(await read(at("Documents", "b.txt"))).toBe("first");
    expect(await files.undo()).toEqual({ ok: true });
    expect(await read(at("Downloads", "a.txt"))).toBe("first");
    expect(files.canUndo).toBe(false);
    expect(await files.undo()).toMatchObject({ ok: false, code: "not_found" });
  });

  it("moves folders and undoes several moves, newest first", async () => {
    await NodeFSP.mkdir(at("Downloads", "Shoot"));
    await NodeFSP.writeFile(at("Downloads", "Shoot", "c.txt"), "clip");
    await files.move(at("Downloads", "a.txt"), at("Downloads", "Shoot", "a.txt"));
    await files.move(at("Downloads", "Shoot"), at("Documents", "Shoot"));
    expect(await read(at("Documents", "Shoot", "a.txt"))).toBe("first");
    await files.undo();
    await files.undo();
    expect(await read(at("Downloads", "a.txt"))).toBe("first");
    expect(await read(at("Downloads", "Shoot", "c.txt"))).toBe("clip");
  });

  it("never replaces a file or folder, on the way there or back", async () => {
    await NodeFSP.writeFile(at("Documents", "a.txt"), "keep");
    expect(await files.move(at("Downloads", "a.txt"), at("Documents", "a.txt"))).toMatchObject({
      ok: false,
      code: "blocked",
    });
    expect(await read(at("Documents", "a.txt"))).toBe("keep");
    expect(await read(at("Downloads", "a.txt"))).toBe("first");

    await NodeFSP.mkdir(at("Downloads", "Shoot"));
    await NodeFSP.mkdir(at("Documents", "Shoot"));
    expect((await files.move(at("Downloads", "Shoot"), at("Documents", "Shoot"))).ok).toBe(false);

    await files.move(at("Downloads", "a.txt"), at("Documents", "b.txt"));
    await NodeFSP.writeFile(at("Downloads", "a.txt"), "newer");
    expect((await files.undo()).ok).toBe(false);
    expect(await read(at("Downloads", "a.txt"))).toBe("newer");
    expect(await read(at("Documents", "b.txt"))).toBe("first");
  });

  it("does not undo onto a different file that took the moved one's place", async () => {
    await files.move(at("Downloads", "a.txt"), at("Documents", "b.txt"));
    await NodeFSP.rename(at("Documents", "b.txt"), at("Documents", "c.txt"));
    await NodeFSP.writeFile(at("Documents", "b.txt"), "other");
    expect(await files.undo()).toMatchObject({ ok: false, code: "not_found" });
    expect(await read(at("Documents", "b.txt"))).toBe("other");
  });

  it("follows links in the path before deciding, and does not move a link", async () => {
    await NodeFSP.symlink(at("Private"), at("Documents", "Shortcut"));
    expect(
      await files.move(at("Downloads", "a.txt"), at("Documents", "Shortcut", "a.txt")),
    ).toMatchObject({ ok: false, code: "blocked" });
    await NodeFSP.symlink(at("Private"), at("Downloads", "Linked"));
    expect((await files.move(at("Downloads", "Linked"), at("Documents", "Linked"))).ok).toBe(false);
    expect(await read(at("Downloads", "a.txt"))).toBe("first");
  });

  it("judges what a link leads to before it is opened, not what the link is called", async () => {
    const through = async (real: string, link: string, isFolder = false) => {
      if (isFolder) await NodeFSP.mkdir(at("Downloads", real));
      else await NodeFSP.writeFile(at("Downloads", real), "x");
      await NodeFSP.symlink(at("Downloads", real), at("Documents", link));
      return files.checkOpen(at("Documents", link));
    };
    for (const [real, isFolder] of [
      ["run.command", false],
      ["run.sh", false],
      ["Terminal.app", true],
    ] as const) {
      expect(await through(real, `${real}.txt`, isFolder), real).toMatchObject({
        ok: false,
        code: "blocked",
      });
    }
    expect(await through("page.html", "page.txt")).toEqual({
      ok: true,
      kind: "path",
      path: at("Downloads", "page.html"),
      asks: true,
    });
    expect(await through("b.txt", "notes.txt")).toEqual({
      ok: true,
      kind: "path",
      path: at("Downloads", "b.txt"),
    });
    // A folder on the way may be the link, too.
    await NodeFSP.symlink(at("Downloads"), at("Documents", "Work"));
    expect(await files.checkOpen(at("Documents", "Work", "run.command"))).toMatchObject({
      ok: false,
    });
  });

  it("says when there is nothing to move or nowhere to put it", async () => {
    expect(await files.move(at("Downloads", "no.txt"), at("Documents", "no.txt"))).toMatchObject({
      code: "not_found",
    });
    expect(
      await files.move(at("Downloads", "a.txt"), at("Documents", "None", "a.txt")),
    ).toMatchObject({ code: "not_found" });
  });
});

describe("the Trash", () => {
  const trash = async (path: string) => {
    const item = await files.checkTrash(path);
    return item.ok ? files.trash(item) : item;
  };

  it("trashes only what the owner's folders really hold", async () => {
    expect(await files.checkTrash(at("Downloads", "a.txt"))).toMatchObject({
      ok: true,
      path: at("Downloads", "a.txt"),
    });
    expect((await trash(at("Downloads", "a.txt"))).ok).toBe(true);
    expect(trashed).toEqual([at("Downloads", "a.txt")]);
    await NodeFSP.writeFile(at("Private", "b.txt"), "private");
    await NodeFSP.symlink(at("Private"), at("Documents", "Shortcut"));
    expect((await trash(at("Documents", "Shortcut", "b.txt"))).ok).toBe(false);
    expect((await trash(at("Private", "b.txt"))).ok).toBe(false);
    expect((await trash(at("Downloads", "gone.txt"))).ok).toBe(false);
    expect(trashed).toHaveLength(1);
  });

  it("does not trash a file that took the place of the one asked about", async () => {
    const item = await files.checkTrash(at("Downloads", "a.txt"));
    if (!item.ok) throw new Error("expected an item");
    await NodeFSP.rename(at("Downloads", "a.txt"), at("Downloads", "old.txt"));
    await NodeFSP.writeFile(at("Downloads", "a.txt"), "someone else's");
    expect(await files.trash(item)).toMatchObject({ ok: false, code: "blocked" });
    expect(trashed).toHaveLength(0);
  });

  it("says it is unsure when the Trash fails after the file has gone", async () => {
    const failing = (before: (path: string) => Promise<void>) =>
      new HandsFiles({
        scope: () => ({ platform: "darwin", roots: [at("Downloads")] }),
        trash: async (path) => {
          await before(path);
          throw new Error("No answer");
        },
      });
    const item = await files.checkTrash(at("Downloads", "a.txt"));
    if (!item.ok) throw new Error("expected an item");
    expect(await failing(async () => {}).trash(item)).toMatchObject({ ok: false, code: "failed" });
    expect(await failing((path) => NodeFSP.rm(path)).trash(item)).toMatchObject({
      ok: false,
      code: "uncertain",
    });
  });

  it("leaves a folder with a key or password file in it", async () => {
    await NodeFSP.mkdir(at("Documents", "Site", "deep"), { recursive: true });
    await NodeFSP.writeFile(at("Documents", "Site", "deep", ".env"), "x");
    expect(await trash(at("Documents", "Site"))).toMatchObject({ ok: false, code: "blocked" });
    expect(trashed).toHaveLength(0);
  });
});

describe("moves that go wrong halfway", () => {
  const from = () => at("Downloads", "a.txt");
  const to = () => at("Documents", "b.txt");

  it("keeps one copy when the old name cannot be removed", async () => {
    const real = originals.unlink;
    onDisk({
      unlink: (path) => (String(path) === from() ? refuseWith("EACCES")() : real(path)),
    });
    expect((await files.move(from(), to())).ok).toBe(false);
    expect(await NodeFSP.readdir(at("Downloads"))).toEqual(["a.txt"]);
    expect(await NodeFSP.readdir(at("Documents"))).toEqual([]);
    expect(files.canUndo).toBe(false);
  });

  it("names both places when neither name can be removed", async () => {
    onDisk({ unlink: refuseWith("EBUSY") });
    const left = await files.move(from(), to());
    expect(left).toMatchObject({ ok: false, code: "uncertain" });
    expect(left).toMatchObject({ reason: expect.stringContaining(from()) });
    expect(left).toMatchObject({ reason: expect.stringContaining(to()) });
    expect(await read(from())).toBe("first");
    expect(await read(to())).toBe("first");
    expect(files.canUndo).toBe(false);
  });

  it("says the same when putting a file back stops half way", async () => {
    await files.move(from(), to());
    onDisk({ unlink: refuseWith("EBUSY") });
    expect(await files.undo()).toMatchObject({ ok: false, code: "uncertain" });
    expect(files.canUndo).toBe(false);
  });

  it("moves on a disk without hard links, and still replaces nothing", async () => {
    onDisk({ link: refuseWith("ENOTSUP") });
    expect(await files.move(from(), to())).toEqual({ ok: true });
    expect(await read(to())).toBe("first");
    expect(await files.undo()).toEqual({ ok: true });
    await NodeFSP.writeFile(to(), "keep");
    expect(await files.move(from(), to())).toMatchObject({ ok: false, code: "blocked" });
    expect(await read(to())).toBe("keep");
    expect(await read(from())).toBe("first");
  });

  it("leaves no empty file or folder behind when the move fails", async () => {
    onDisk({ link: refuseWith("ENOTSUP"), rename: refuseWith("EIO") });
    expect((await files.move(from(), to())).ok).toBe(false);
    await NodeFSP.mkdir(at("Downloads", "Shoot"));
    expect((await files.move(at("Downloads", "Shoot"), at("Documents", "Shoot"))).ok).toBe(false);
    expect(await NodeFSP.readdir(at("Documents"))).toEqual([]);
    expect(await read(from())).toBe("first");
  });

  /** A disk that copies instead of renaming, and then cannot remove the first one. */
  const copiesOnly = (text: string | null) => ({
    link: refuseWith("ENOTSUP"),
    rename: async (from: unknown, to: unknown) => {
      const copy = text ?? (await read(String(from)));
      await NodeFSP.writeFile(String(to), copy);
      return refuseWith("EACCES")();
    },
  });

  it("removes the copy a failed move made", async () => {
    onDisk(copiesOnly(null));
    expect(await files.move(from(), to())).toMatchObject({ ok: false, code: "failed" });
    expect(await NodeFSP.readdir(at("Documents"))).toEqual([]);
    expect(await read(from())).toBe("first");
    expect(files.canUndo).toBe(false);
  });

  it("says where a copy is left when it cannot tell that it is a whole one", async () => {
    onDisk(copiesOnly("fir"));
    const left = await files.move(from(), to());
    expect(left).toMatchObject({ ok: false, code: "uncertain" });
    expect(left).toMatchObject({ reason: expect.stringContaining("copy") });
    expect(left).toMatchObject({ reason: expect.stringContaining(to()) });
    expect(await read(to())).toBe("fir");
    expect(await read(from())).toBe("first");
    expect(files.canUndo).toBe(false);
  });

  it("says the same when the copy will not go", async () => {
    onDisk({ ...copiesOnly(null), unlink: refuseWith("EBUSY") });
    const left = await files.move(from(), to());
    expect(left).toMatchObject({ ok: false, code: "uncertain" });
    expect(left).toMatchObject({ reason: expect.stringContaining(to()) });
    expect(await read(from())).toBe("first");
  });

  it("does not say the original is still there when only the new one is left", async () => {
    onDisk({
      link: refuseWith("ENOTSUP"),
      rename: async (first: unknown, second: unknown) => {
        await NodeFSP.writeFile(String(second), "first");
        await NodeFSP.unlink(String(first));
        return refuseWith("EIO")();
      },
    });
    const left = await files.move(from(), to());
    expect(left).toMatchObject({ ok: false, code: "uncertain" });
    expect(left).toMatchObject({ reason: expect.stringContaining("Nothing is at") });
    expect(await read(to())).toBe("first");
  });

  it("is unsure about every failed move after which the original is gone", async () => {
    const real = originals.rename;
    /** A disk that does the move and then says it failed. */
    const moves = {
      link: refuseWith("ENOTSUP"),
      rename: async (first: string, second: string) => {
        await real(first, second);
        return refuseWith("EIO")();
      },
    };
    /** One that takes the first away without making the second. */
    const loses = {
      link: refuseWith("ENOTSUP"),
      rename: async (first: string, second: string) => {
        await originals.rm(first, { recursive: true });
        await originals.rm(second, { recursive: true, force: true });
        return refuseWith("EIO")();
      },
    };
    for (const disk of [moves, loses])
      for (const kind of ["text", "empty file", "empty folder"]) {
        const first = at("Downloads", `${kind} one`);
        const second = at("Documents", `${kind} two`);
        if (kind === "empty folder") await NodeFSP.mkdir(first);
        else await NodeFSP.writeFile(first, kind === "text" ? "text" : "");
        onDisk(disk as unknown as Partial<typeof NodeFSP>);
        const left = await files.move(first, second);
        onDisk(originals);
        expect(left, kind).toMatchObject({ ok: false, code: "uncertain" });
        // What the disk did move stays where it is.
        const there = await NodeFSP.lstat(second).catch(() => null);
        expect(there !== null, kind).toBe(disk === moves);
        await NodeFSP.rm(second, { recursive: true, force: true });
      }
    expect(files.canUndo).toBe(false);
  });

  it("changes only the capitals of a name, unless that is another file", async () => {
    expect(await files.move(from(), at("Downloads", "A.txt"))).toEqual({ ok: true });
    await NodeFSP.writeFile(from(), "second");
    expect(await files.move(at("Downloads", "A.txt"), from())).toMatchObject({
      ok: false,
      code: "blocked",
    });
    expect(await read(from())).toBe("second");
    expect(await read(at("Downloads", "A.txt"))).toBe("first");
  });

  it("goes on to the move before one that cannot be undone", async () => {
    await NodeFSP.writeFile(at("Downloads", "c.txt"), "third");
    await files.move(from(), to());
    await files.move(at("Downloads", "c.txt"), at("Documents", "c.txt"));
    await NodeFSP.writeFile(at("Downloads", "c.txt"), "in the way");
    expect((await files.undo()).ok).toBe(false);
    expect(await files.undo()).toEqual({ ok: true });
    expect(await read(from())).toBe("first");
    expect(await read(at("Downloads", "c.txt"))).toBe("in the way");
  });
});

describe("folders", () => {
  it("does not move one that holds hidden, secret or running files", async () => {
    for (const name of [".env", "passwords.txt", "run.command"]) {
      const folder = at("Downloads", `With ${name.replace(/\W/gu, "")}`);
      await NodeFSP.mkdir(NodePath.join(folder, "deep"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(folder, "deep", name), "x");
      expect(
        await files.move(folder, at("Documents", NodePath.basename(folder))),
        name,
      ).toMatchObject({ ok: false, code: "blocked" });
    }
    await NodeFSP.mkdir(at("Downloads", "Shoot"));
    await NodeFSP.writeFile(at("Downloads", "Shoot", ".DS_Store"), "x");
    expect((await files.move(at("Downloads", "Shoot"), at("Documents", "Shoot"))).ok).toBe(true);
  });

  it("says a new path needs the file name in it", async () => {
    expect(await files.move(at("Downloads", "a.txt"), at("Documents"))).toMatchObject({
      ok: false,
    });
    await NodeFSP.mkdir(at("Documents", "Old"));
    const outcome = await files.move(at("Downloads", "a.txt"), at("Documents", "Old"));
    expect(outcome).toMatchObject({ ok: false, code: "blocked" });
    expect(outcome.ok ? "" : outcome.reason).toContain("file name");
  });
});

describe("places the path does not show", () => {
  const guarded = (refuse: (path: string, use: string) => boolean) =>
    new HandsFiles({
      scope: () => ({ platform: "darwin", roots: [at("Documents"), at("Downloads")] }),
      trash: async (path) => void trashed.push(path),
      checkPlace: async (path, use) => (refuse(path, use) ? "Not there." : null),
    });

  it("asks about the file and the folder it goes to, and changes nothing on a no", async () => {
    const [from, to] = [at("Downloads", "a.txt"), at("Documents", "a.txt")];
    for (const use of ["move", "into"]) {
      expect(await guarded((_path, asked) => asked === use).move(from, to)).toMatchObject({
        ok: false,
        reason: "Not there.",
      });
      expect(await read(from)).toBe("first");
    }
    expect(await guarded(() => false).move(from, to)).toMatchObject({ ok: true });
  });

  it("asks before the Trash and before opening", async () => {
    const path = at("Downloads", "a.txt");
    expect(await guarded(() => true).checkOpen(path)).toMatchObject({ ok: false });
    expect(await guarded(() => false).checkOpen(path)).toEqual({ ok: true, kind: "path", path });
    expect(await guarded(() => true).checkTrash(path)).toMatchObject({ ok: false });
    expect(trashed).toEqual([]);
  });
});

it("never touches a network path, since asking Windows about one signs in to that server", async () => {
  const files = new HandsFiles({
    scope: () => ({ platform: "win32", roots: ["C:\\Users\\me\\Documents"] }),
    trash: async () => undefined,
  });
  const touched: string[] = [];
  const touch = async (path: unknown) => {
    touched.push(String(path));
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  };
  onDisk({ stat: touch, lstat: touch, realpath: touch, readdir: touch, open: touch });
  for (const path of [
    "\\\\server\\share\\a.pdf",
    "//server/share/a.pdf",
    "\\\\?\\UNC\\server\\share\\a.pdf",
    "\\\\.\\pipe\\a.pdf",
  ]) {
    const mine = "C:\\Users\\me\\Documents\\a.pdf";
    expect(await files.checkOpen(path)).toMatchObject({ ok: false, code: "blocked" });
    expect(await files.checkTrash(path)).toMatchObject({ ok: false, code: "blocked" });
    expect(await files.move(path, mine)).toMatchObject({ ok: false, code: "blocked" });
    expect(await files.move(mine, path)).toMatchObject({ ok: false, code: "blocked" });
  }
  expect(touched.filter((path) => !path.startsWith("C:"))).toEqual([]);
});
