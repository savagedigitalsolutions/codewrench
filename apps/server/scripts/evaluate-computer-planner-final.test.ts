// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, expect, it } from "@effect/vitest";

/**
 * Stands in for the worker and the model behind it. Every answer comes from a model that would
 * rather have reasoned first. It writes down what it was asked, and leaves before a referee's answer
 * when it is told to.
 */
const WORKER = `
import * as fs from "node:fs";
import * as readline from "node:readline";
const [, , log, mode] = process.argv;
const press = '{"action":"press_element","ref":"e1"}';
const chance = (token, its = 1) => ({
  token,
  logprob: Math.log(its),
  top_logprobs: ["a", "b", "c", "d"].map((other) => ({ token: other, logprob: -20 })),
});
const chances = [
  chance('{"', 0.3), chance('action":"'), chance("press"), chance('_element","ref":"'),
  chance('e1"'), chance("}"),
];
const rare = Array.from({ length: 9 }, (_, nth) => ({ token: "rare" + nth, logprob: -20 }));
const letter = { token: "A", logprob: 0, top_logprobs: [{ token: "A", logprob: 0 }, ...rare] };
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, first, bodies } = JSON.parse(line);
  const isPair = bodies[0].n === 2;
  fs.appendFileSync(log, isPair ? "pair\\n" : "referee\\n");
  if (!isPair && mode === "leaves") process.exit(0);
  const answer = isPair
    ? { choices: [{ content: press, chances }, { content: press, chances }] }
    : mode === "times-out"
      ? { content: null, error: "timeout" }
      : { content: "A", choices: [{ content: "A", chances: [letter] }] };
  const ahead = first && { firstMs: 700, ...(mode === "fails-ahead" && { firstError: "timeout" }) };
  console.log(JSON.stringify({ id, ms: 1000, load: 1, otherBusy: 0, ...ahead, answers: [answer] }));
});
`;

let folder = "";
beforeEach(() => {
  folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "planner-final-"));
  NodeFS.writeFileSync(NodePath.join(folder, "worker.mjs"), WORKER);
});
afterEach(() => NodeFS.rmSync(folder, { recursive: true }));

type Mode = "answers" | "leaves" | "times-out" | "fails-ahead";
const run = (mode: Mode, ...more: ReadonlyArray<string>) => {
  const log = NodePath.join(folder, "asked");
  NodeFS.writeFileSync(log, "");
  const script = NodePath.join(import.meta.dirname, "evaluate-computer-planner-final.ts");
  const worker = `node ${NodePath.join(folder, "worker.mjs")} ${log} ${mode}`;
  const { status, stdout } = NodeChildProcess.spawnSync(
    process.execPath,
    [
      script,
      "--ids",
      "files/new-folder",
      "--via",
      worker,
      "--out",
      NodePath.join(folder, "run"),
      ...more,
    ],
    { encoding: "utf8" },
  );
  return {
    status,
    summary: JSON.parse(stdout) as Record<string, unknown>,
    asked: NodeFS.readFileSync(log, "utf8").split("\n").filter(Boolean),
  };
};

it("does not ask for a pair again when a run stopped before the referee answered", () => {
  const stopped = run("leaves");
  expect(stopped.asked).toEqual(["pair", "referee"]);
  expect(stopped).toMatchObject({ status: 4, summary: { steps: 0, planned: 1 } });

  const resumed = run("answers");
  expect(resumed.asked).toEqual(["referee"]);
  // The time of the pair from before still counts.
  expect(resumed.summary).toMatchObject({ steps: 1, timesOnNewScreens: { median: 2_000 } });
  expect(run("answers").asked).toEqual([]);
});

it("asks a referee that timed out only once, and prints two verdicts", () => {
  const { asked, summary, status } = run("times-out");
  expect(asked).toEqual(["pair", "referee"]);
  expect(summary).toMatchObject({
    steps: 1,
    quality: expect.stringMatching(/^not passed/u),
    speed: expect.stringMatching(/^not passed: 2000 ms/u),
  });
  expect(summary).not.toHaveProperty("passed");
  expect(status).toBe(1);
  expect(run("answers").asked).toEqual([]);
});

it("gives no verdict on the speed when the screens were read ahead, and counts what failed", () => {
  const { summary } = run("answers", "--ahead");
  expect(summary).toMatchObject({
    speed: expect.stringMatching(/^screen read ahead, not counted: 2000 ms/u),
    screenReadAhead: { median: 700, failed: "0 of 1", failedOn: [] },
    timesOnNewScreens: { underGoal: null },
  });
});

it("shows a screen that could not be read ahead", () => {
  const { summary } = run("fails-ahead", "--ahead");
  expect(summary.screenReadAhead).toMatchObject({
    median: null,
    failed: "1 of 1",
    failedOn: [expect.stringMatching(/: timeout$/u)],
  });
});
