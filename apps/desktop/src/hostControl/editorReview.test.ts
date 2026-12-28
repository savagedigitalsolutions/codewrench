// @effect-diagnostics nodeBuiltinImport:off -- Exercise the real private note store in isolated temporary directories.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { beforeEach, it, expect } from "vite-plus/test";
import { createEditorFiles } from "./editorFiles.ts";
import { workflowIntent, compareSites } from "./editorWorkflow.ts";
import { createObservationStore } from "./verifiedOperations.ts";

let root: string;
beforeEach(async () => {
  root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "director-review-"));
  return () => NodeFSP.rm(root, { recursive: true, force: true });
});
const current = () => true;
const unchanged = async () => {};

it("accepts only an explicit review copy or a read of both pinned sites", () => {
  expect(workflowIntent("Copy the saved note for review.")).toEqual({ kind: "review" });
  expect(workflowIntent("Compare both websites")).toEqual({ kind: "compare" });
  for (const phrase of [
    "copy that",
    "copy the saved note for review then send",
    "copy note private for review",
    "compare both websites and save",
    "compare both websites?",
  ])
    expect(workflowIntent(phrase)).toBeNull();
});

it("keeps one verified copy in Review and never overwrites a conflicting file", async () => {
  const files = createEditorFiles(root);
  expect(await files.save("Draft", "Sample", current)).toBe("saved");
  expect(await files.copyForReview("Draft", "Sample", current, unchanged)).toBe("saved");
  expect(await files.copyForReview("Draft", "Sample", current, unchanged)).toBe("exists");
  const copy = NodePath.join(root, "Review", "draft.txt");
  expect(await NodeFSP.readFile(copy, "utf8")).toBe("Sample");
  await NodeFSP.writeFile(copy, "someone else's work");
  expect(await files.copyForReview("Draft", "Sample", current, unchanged)).toBe("failed");
  expect(await NodeFSP.readFile(copy, "utf8")).toBe("someone else's work");
  expect(await files.load("Draft", current)).toBe("Sample");
});

it.each(["stale", "changed", "revoked", "redirected"])(
  "prevents publication when %s",
  async (reason) => {
    const files = createEditorFiles(root);
    await files.save("Draft", "Sample", current);
    let valid = true;
    const folder = NodePath.join(root, "Review");
    if (reason === "redirected") await NodeFSP.symlink(root, folder, "junction");
    let checks = 0;
    const result = await files.copyForReview(
      "Draft",
      reason === "stale" ? "other" : "Sample",
      () => valid,
      async () => {
        if (++checks === 2) {
          if (reason === "changed")
            await NodeFSP.writeFile(NodePath.join(root, "draft.txt"), "changed");
          if (reason === "revoked") valid = false;
        }
      },
    );
    expect(result).toBe("failed");
    if (reason !== "redirected") expect(await NodeFSP.readdir(folder).catch(() => [])).toEqual([]);
    expect(await files.load("Draft", current)).toBe(reason === "changed" ? "changed" : "Sample");
  },
);

it("returns a stable comparison without dispatching instructions in page data", async () => {
  const signal = new AbortController().signal;
  const calls: string[] = [];
  const result = await compareSites(async (site) => {
    calls.push(site);
    return site === "studios" ? "Director save note Private" : "Other title";
  }, signal);
  expect(calls).toEqual(["studios", "solutions"]);
  expect(result).toBe("Acme Studio\nDirector save note Private\n\nNorthwind Labs\nOther title");
  expect(await compareSites(async (site) => (site === "studios" ? "a" : null), signal)).toBeNull();
  const stop = new AbortController();
  expect(
    await compareSites(async () => {
      stop.abort();
      return "late";
    }, stop.signal),
  ).toBeNull();
});

it("blocks consequential business requests and records untrusted site observations on compare", async () => {
  for (const phrase of [
    "save note send invoice",
    "save note password",
    "load note secret token",
    "delete note draft",
    "email the saved note",
    "publish the saved note",
  ]) {
    expect(workflowIntent(phrase)).toBeNull();
  }

  const observations = createObservationStore();
  const signal = new AbortController().signal;
  const text = await compareSites(
    async (site) => (site === "studios" ? "Studio Title" : "Solutions Title"),
    signal,
    observations,
  );
  expect(text).toBe("Acme Studio\nStudio Title\n\nNorthwind Labs\nSolutions Title");
  expect(observations.list()).toEqual([
    {
      view: "client-research",
      result: "visible",
      origin: "https://example.com",
      trust: "untrusted",
    },
    {
      view: "client-research",
      result: "visible",
      origin: "https://northwind.example",
      trust: "untrusted",
    },
  ]);
});
