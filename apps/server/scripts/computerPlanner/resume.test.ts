// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";

import { checkSources, exitCodeOf, readKeptAnswers, stampOf } from "./resume.ts";

describe("carrying on a paused run", () => {
  let folder = "";
  let file = "";
  beforeEach(() => {
    folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "planner-resume-"));
    file = NodePath.join(folder, "run.answers.jsonl");
  });
  afterEach(() => NodeFS.rmSync(folder, { recursive: true }));

  it("keeps the answers of the same prompt and check", () => {
    const stamp = stampOf(["prompt", checkSources()]);
    expect(readKeptAnswers(file, stamp)).toEqual([]);
    NodeFS.appendFileSync(file, '{"id":"0|a"}\n');
    expect(readKeptAnswers(file, stamp)).toEqual(['{"id":"0|a"}']);
  });

  it("drops a line that was cut off while it was written", () => {
    const stamp = stampOf(["prompt"]);
    readKeptAnswers(file, stamp);
    NodeFS.appendFileSync(file, '{"id":"a"}\n{"id":"b","ans');
    expect(readKeptAnswers(file, stamp)).toEqual(['{"id":"a"}']);
    NodeFS.appendFileSync(file, '{"id":"b"}\n');
    expect(readKeptAnswers(file, stamp)).toEqual(['{"id":"a"}', '{"id":"b"}']);
  });

  it("refuses answers from another prompt or another check, and keeps their stamp", () => {
    const stamp = stampOf(["prompt", ["check"]]);
    readKeptAnswers(file, stamp);
    NodeFS.appendFileSync(file, '{"id":"0|a"}\n');
    for (const other of [stampOf(["new prompt", ["check"]]), stampOf(["prompt", ["new check"]])]) {
      expect(() => readKeptAnswers(file, other)).toThrow(/another prompt/u);
    }
    expect(readKeptAnswers(file, stamp)).toHaveLength(1);
  });

  it("refuses answers that do not say what they were given for", () => {
    NodeFS.appendFileSync(file, '{"id":"0|a"}\n');
    expect(() => readKeptAnswers(file, stampOf([]))).toThrow(/another prompt/u);
  });

  it("tells a missed quality rule from a missed speed rule", () => {
    expect(exitCodeOf({ quality: true, speed: true })).toBe(0);
    expect(exitCodeOf({ quality: true, speed: false })).toBe(2);
    expect(exitCodeOf({ quality: true, speed: null })).toBe(2);
    expect(exitCodeOf({ quality: false, speed: true })).toBe(1);
    expect(exitCodeOf({ quality: false, speed: false })).toBe(1);
  });

  it("covers every file the check is made of", () => {
    const here = NodePath.join(import.meta.dirname, "x");
    const shared = NodePath.join(import.meta.dirname, "../../../../packages/shared/src");
    const found = new Set<string>();
    const walk = (file: string) => {
      if (found.has(file)) return;
      found.add(file);
      const text = NodeFS.readFileSync(file, "utf8");
      for (const [, name = ""] of text.matchAll(/^(?:import|export|\}).* from "([^"]+)";$/gmu)) {
        if (name.startsWith(".")) walk(NodePath.resolve(NodePath.dirname(file), name));
        if (name.startsWith("@t3tools/shared/")) {
          walk(NodePath.join(shared, `${name.slice("@t3tools/shared/".length)}.ts`));
        }
      }
    };
    walk(NodePath.resolve(here, "../answers.ts"));
    walk(NodePath.resolve(here, "../../../src/voice/ComputerPlannerPrompt.ts"));
    const sources = new Set(checkSources());
    // The cases have a hash of their own, and they are data.
    const missing = [...found]
      .filter((file) => !sources.has(NodeFS.readFileSync(file, "utf8")))
      .map((file) => NodePath.basename(file));
    expect(missing.filter((file) => !/^(?:cases|constructedScreens)\.ts$/u.test(file))).toEqual([]);
  });
});
