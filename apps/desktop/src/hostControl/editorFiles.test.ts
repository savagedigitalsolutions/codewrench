// @effect-diagnostics nodeBuiltinImport:off -- Native file handles, no-follow flags and exclusive hard links are required for note publication.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { beforeEach, expect, it } from "vite-plus/test";
import { createEditorFiles } from "./editorFiles.ts";

const current = () => true;
let base: string;
let root: string;
let files: ReturnType<typeof createEditorFiles>;

beforeEach(async () => {
  base = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "editor-files-"));
  root = NodePath.join(base, "notes");
  files = createEditorFiles(root);
  return () => NodeFSP.rm(base, { recursive: true, force: true });
});

it("preserves exact UTF-8 including a literal BOM, whitespace and empty content", async () => {
  const text = "\uFEFF café 📝\r\n  ";
  expect(await files.save("Day 1", text, current)).toBe("saved");
  expect(await NodeFSP.readFile(NodePath.join(root, "day 1.txt"))).toEqual(Buffer.from(text));
  expect(await files.load("DAY 1", current)).toBe(text);
  expect(await files.save("empty", "", current)).toBe("saved");
  expect(await files.load("empty", current)).toBe("");
});

it("rejects paths, devices and invalid input before creating anything", async () => {
  for (const name of [
    "",
    ".",
    "../escape",
    "a/b",
    "a\\b",
    "a:b",
    "file.txt",
    "AUX",
    "con",
    "PRN",
    "Nul",
    "COM1",
    "lpt9",
    " lead",
    "end ",
    "a  b",
    "a\nb",
    "K",
    "a".repeat(81),
  ]) {
    expect(await files.save(name, "x", current)).toBe("failed");
    expect(await files.load(name, current)).toBeNull();
  }
  for (const text of ["a\0b", "\ud800", "x".repeat(16001)]) {
    expect(await files.save("invalid", text, current)).toBe("failed");
  }
  expect(await createEditorFiles("relative").save("note", "x", current)).toBe("failed");
  expect(await files.load("missing", current)).toBeNull();
  expect(await NodeFSP.readdir(base)).toEqual([]);
});

it("bounds both encoded bytes and decoded length and rejects invalid UTF-8", async () => {
  const text = "界".repeat(16000);
  expect(await files.save("full", text, current)).toBe("saved");
  expect(await files.load("full", current)).toBe(text);
  for (const data of [Buffer.from([0xff]), Buffer.alloc(48001, 65), "x".repeat(16001), "a\0b"]) {
    await NodeFSP.writeFile(NodePath.join(root, "bad.txt"), data);
    expect(await files.load("bad", current)).toBeNull();
  }
});

it("publishes one complete winner across independent callers and preserves it", async () => {
  const values = ["one", "two", "three", "four"];
  const results = await Promise.all(
    values.map((value) => createEditorFiles(root).save("race", value, current)),
  );
  expect(results.filter((r) => r === "saved")).toHaveLength(1);
  expect(results.filter((r) => r === "exists")).toHaveLength(3);
  expect(await files.save("Race", "replacement", current)).toBe("exists");
  expect(await files.load("race", current)).toBe(values[results.indexOf("saved")]);
  expect(await NodeFSP.readdir(root)).toEqual(["race.txt"]);
});

it("rejects stale operations before work, during publication and after reading", async () => {
  expect(await files.save("late", "x", () => false)).toBe("failed");
  expect(NodeFS.existsSync(root)).toBe(false);
  const path = NodePath.join(root, "late.txt");
  expect(await files.save("late", "x", () => !NodeFS.existsSync(path))).toBe("failed");
  expect(await NodeFSP.readdir(root)).toEqual([]);
  expect(await files.save("late", "kept", current)).toBe("saved");
  let live = true;
  const reading = files.load("late", () => live);
  live = false;
  expect(await reading).toBeNull();
  expect(await files.load("late", current)).toBe("kept");
});

it("rejects non-files, hard links and a linked root", async () => {
  await NodeFSP.mkdir(root);
  await NodeFSP.mkdir(NodePath.join(root, "folder.txt"));
  const outside = NodePath.join(base, "outside.txt");
  await NodeFSP.writeFile(outside, "private");
  await NodeFSP.link(outside, NodePath.join(root, "alias.txt"));
  for (const name of ["folder", "alias"]) {
    expect(await files.load(name, current)).toBeNull();
    expect(await files.save(name, "x", current)).toBe("failed");
  }
  const linked = NodePath.join(base, "linked");
  await NodeFSP.symlink(root, linked, "junction");
  expect(await files.save("real", "data", current)).toBe("saved");
  expect(await createEditorFiles(linked).load("real", current)).toBeNull();
  expect(await createEditorFiles(linked).save("new", "x", current)).toBe("failed");
  expect(await NodeFSP.readFile(outside, "utf8")).toBe("private");
});

it.skipIf(NodePath.sep !== "/")(
  "never follows a file symlink, including dangling links",
  async () => {
    await NodeFSP.mkdir(root);
    const target = NodePath.join(base, "target");
    await NodeFSP.symlink(target, NodePath.join(root, "alias.txt"));
    expect(await files.save("alias", "x", current)).toBe("failed");
    expect(NodeFS.existsSync(target)).toBe(false);
    await NodeFSP.writeFile(target, "secret");
    expect(await files.load("alias", current)).toBeNull();
    expect(await files.save("alias", "x", current)).toBe("failed");
    expect(await NodeFSP.readFile(target, "utf8")).toBe("secret");
  },
);

it("limits outstanding operations and releases capacity after completion", async () => {
  const pending = Array.from({ length: 8 }, (_, i) => files.save("note " + i, "x", current));
  expect(await files.save("extra", "x", current)).toBe("failed");
  expect(await Promise.all(pending)).toEqual(Array(8).fill("saved"));
  expect(await files.save("extra", "x", current)).toBe("saved");
});

it.each([1, 2])("removes only the staged note when document check %i fails", async (step) => {
  let count = 0;
  const saved = await files.save("test", "pinned", current, async () => {
    if (++count === step) throw Error("Document changed");
  });
  expect(saved).toBe("failed");
  expect(count).toBe(step);
  expect(await NodeFSP.readdir(root)).toEqual([]);
});

it("returns failed instead of exists when the pinned document changes during a collision", async () => {
  expect(await files.save("taken", "original", current)).toBe("saved");
  expect(
    await files.save("taken", "new", current, async () => {
      throw Error("Document changed");
    }),
  ).toBe("failed");
  expect(await files.load("taken", current)).toBe("original");
  expect(await NodeFSP.readdir(root)).toEqual(["taken.txt"]);
});
