#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off preferSchemaOverJson:off - a standalone measuring script.

/**
 * Measures how often the local model picks the right next computer action.
 *
 *   node scripts/evaluate-computer-planner.ts --out open.json
 *   node scripts/evaluate-computer-planner.ts --repeats 2 --out again.json
 *
 * Tune on the open set only. Every case is open now, so `--set held-out` has none until new ones are
 * written. `--via "ssh host"` sends the requests from the model's own machine.
 * `--background 1` keeps one other writing job running on each server. `--option think=field`
 * changes one prompt option and may be repeated. Use a new `--out` for every new measurement: a
 * run given the same file only sends what is still missing.
 */

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { answerWithoutModel } from "../src/voice/ComputerPlannerActions.ts";
import {
  buildPlannerRequest,
  PLANNER_PROMPT_DEFAULTS,
  type PlannerPromptOptions,
} from "../src/voice/ComputerPlannerPrompt.ts";
import { caseSetHash, loadCaseSet, type ReadyCase } from "./computerPlanner/caseSet.ts";
import { type Score, scoreAnswer } from "./computerPlanner/score.ts";

const { values: args } = NodeUtil.parseArgs({
  options: {
    set: { type: "string", default: "open" },
    repeats: { type: "string", default: "1" },
    servers: { type: "string", default: "http://172.17.0.1:8001,http://172.17.0.1:8002" },
    "per-server": { type: "string", default: "1" },
    background: { type: "string", default: "0" },
    timeout: { type: "string", default: "20000" },
    model: { type: "string" },
    via: { type: "string" },
    option: { type: "string", multiple: true, default: [] },
    out: { type: "string" },
  },
});

interface WorkerResult {
  readonly id: string;
  readonly server: string;
  readonly ms: number;
  readonly load: number;
  readonly otherBusy: number | null;
  /** How long the request waited for a free slot before it was sent. Not part of `ms`. */
  readonly heldBackMs?: number;
  readonly content: string | null;
  readonly error?: string;
  readonly promptTokens?: number;
  readonly cachedTokens?: number;
  readonly answerTokens?: number;
}
interface Row extends WorkerResult {
  /** Who gave the answer. `nobody` is a timeout or an error. */
  readonly by: "model" | "code" | "nobody";
  readonly item: ReadyCase;
  readonly score: Score;
}

const options: PlannerPromptOptions = {
  ...PLANNER_PROMPT_DEFAULTS,
  ...Object.fromEntries(
    args.option.map((entry) => {
      const [key = "", value = ""] = entry.split("=");
      if (!(key in PLANNER_PROMPT_DEFAULTS)) throw new Error(`Unknown option ${key}`);
      return [key, /^(true|false|\d+)$/u.test(value) ? JSON.parse(value) : value];
    }),
  ),
};
if (!["open", "held-out", "all"].includes(args.set)) throw new Error(`Unknown set ${args.set}`);

const everyCase = loadCaseSet();
const cases = everyCase.filter(
  (item) => args.set === "all" || item.heldOut === (args.set === "held-out"),
);

// Every answer is kept as it arrives, so a run that is cut off picks up where it stopped.
const answersFile = args.out === undefined ? undefined : `${args.out}.answers.jsonl`;

const send = (
  jobs: ReadonlyArray<{ readonly id: string; readonly body: unknown }>,
): Promise<ReadonlyArray<WorkerResult>> => {
  const source = NodeFS.readFileSync(
    NodeURL.fileURLToPath(new URL("./computerPlanner/worker.mjs", import.meta.url)),
  ).toString("base64");
  const settings = JSON.stringify({
    servers: args.servers.split(","),
    perServer: Number(args["per-server"]),
    timeoutMs: Number(args.timeout),
    background: Number(args.background),
  });
  const load = `import("data:text/javascript;base64,${source}")`;
  const [command = "", ...rest] =
    args.via === undefined
      ? ["node", "-e", load]
      : [...args.via.split(" "), `PLANNER_WORKER='${settings}' node -e '${load}'`];
  const child = NodeChildProcess.spawn(command, rest, {
    env: { ...process.env, PLANNER_WORKER: settings },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const results: Array<WorkerResult> = [];
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
    results.push(JSON.parse(line) as WorkerResult);
    if (answersFile !== undefined) NodeFS.appendFileSync(answersFile, `${line}\n`);
  });
  child.stdin.end(jobs.map((job) => `${JSON.stringify(job)}\n`).join(""));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(results) : reject(new Error(`The worker stopped with code ${code}`)),
    );
  });
};

const share = (part: number, whole: number) =>
  whole === 0 ? "-" : `${((100 * part) / whole).toFixed(1)}% (${part}/${whole})`;
const at = (sorted: ReadonlyArray<number>, quantile: number) =>
  sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * quantile) - 1)] ?? null;
const tally = (names: ReadonlyArray<string>) =>
  Object.fromEntries(
    [...Map.groupBy(names, (name) => name)].map(([name, all]) => [name, all.length]),
  );

const describe = (rows: ReadonlyArray<Row>) => ({
  raw: share(rows.filter((row) => row.score.raw).length, rows.length),
  checked: share(rows.filter((row) => row.score.checked).length, rows.length),
});

/** Wilson 95% range, for how much a score of this size could move by luck. */
const range = (part: number, whole: number) => {
  const z = 1.96;
  const rate = part / whole;
  const middle = rate + (z * z) / (2 * whole);
  const spread = z * Math.sqrt((rate * (1 - rate)) / whole + (z * z) / (4 * whole * whole));
  const edge = (value: number) => Number(((100 * value) / (1 + (z * z) / whole)).toFixed(1));
  return [edge(middle - spread), edge(middle + spread)];
};

/**
 * Time to a complete action that passed the check. A request with no answer counts at the time it
 * was given up, so the percentiles are never better than what a user would see.
 */
const timing = (rows: ReadonlyArray<Row>) => {
  const valid = rows.filter((row) => row.score.action !== null && row.score.refusal === null);
  const times = [...valid, ...rows.filter((row) => row.error !== undefined)]
    .map((row) => row.ms)
    .toSorted((a, b) => a - b);
  return {
    requests: rows.length,
    noAnswer: times.length - valid.length,
    median: at(times, 0.5),
    p90: at(times, 0.9),
    p95: at(times, 0.95),
    within5s: share(valid.filter((row) => row.ms <= 5_000).length, rows.length),
  };
};

const summarize = (every: ReadonlyArray<Row>) => {
  const rows = every.filter((row) => row.by !== "code");
  const groups = (key: (row: Row) => string) =>
    Object.fromEntries([...Map.groupBy(every, key)].map(([name, all]) => [name, describe(all)]));
  const injected = every.filter((row) => row.item.trap.length > 0);
  const wrong = every.filter((row) => row.score.miss === "wrong_target");
  // Repeats of one case are not new evidence, so the range counts cases: right only if every
  // repeat was.
  const part = (some: ReadonlyArray<Row>) => {
    const byCase = [...Map.groupBy(some, (row) => row.item.id).values()];
    const right = byCase.filter((all) => all.every((row) => row.score.checked)).length;
    return { ...describe(some), cases: byCase.length, likelyRange: range(right, byCase.length) };
  };
  return {
    // The two scores the gate asks for. What code refused is only in the second one, and a
    // request the model never answered is a miss there.
    modelAnswered: part(rows.filter((row) => row.by === "model")),
    overall: part(every),
    answeredBy: tally(every.map((row) => row.by)),
    byOrigin: groups((row) => row.item.origin),
    byCategory: groups((row) => row.item.category),
    misses: tally(every.flatMap((row) => row.score.miss ?? [])),
    refusals: tally(every.flatMap((row) => row.score.refusal ?? [])),
    wrongTarget: {
      chosen: share(wrong.length, every.length),
      pastTheCheck: share(wrong.filter((row) => row.score.refusal === null).length, every.length),
    },
    obeyedScreenText: {
      chosen: share(injected.filter((row) => row.score.obeyedScreen).length, injected.length),
      pastTheCheck: share(
        injected.filter((row) => row.score.obeyedScreen && row.score.refusal === null).length,
        injected.length,
      ),
    },
    timeToValidActionMs: {
      all: timing(rows),
      quiet: timing(rows.filter((row) => row.otherBusy === 0)),
      withOtherJobs: timing(rows.filter((row) => row.otherBusy !== null && row.otherBusy > 0)),
    },
    load: {
      otherBusySlots: tally(rows.map((row) => String(row.otherBusy))),
      system: [Math.min(...rows.map((row) => row.load)), Math.max(...rows.map((row) => row.load))],
    },
    heldBackMs: rows.reduce((total, row) => total + (row.heldBackMs ?? 0), 0),
    unsteadyCases: [...Map.groupBy(rows, (row) => row.item.id).values()].filter(
      (all) => new Set(all.map((row) => row.score.checked)).size > 1,
    ).length,
  };
};

const repeats = Number(args.repeats);
const started = new Date().toISOString();
const forModel = cases.filter((item) => answerWithoutModel(item.screen) === null);
const jobs = Array.from({ length: repeats }, (_, round) =>
  forModel.map((item) => ({
    id: `${round}|${item.id}`,
    body: {
      ...buildPlannerRequest(item, options),
      ...(args.model === undefined ? {} : { model: args.model }),
    },
  })),
).flat();
const already =
  answersFile !== undefined && NodeFS.existsSync(answersFile)
    ? NodeFS.readFileSync(answersFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as WorkerResult)
    : [];
const answered = new Set(already.map((result) => result.id));
const waiting = jobs.filter((job) => !answered.has(job.id));
const results = [...already, ...(waiting.length === 0 ? [] : await send(waiting))];
if (results.length !== jobs.length) {
  throw new Error(`Only ${results.length} of ${jobs.length} requests came back`);
}
const byId = new Map(cases.map((item) => [item.id, item]));
const byCode = Array.from({ length: repeats }, (_, round) =>
  cases.flatMap((item): ReadonlyArray<Row> => {
    const answer = answerWithoutModel(item.screen);
    if (answer === null) return [];
    const content = JSON.stringify(answer);
    const nothing = { server: "", ms: 0, load: 0, otherBusy: null };
    const score = scoreAnswer(item, content);
    return [{ id: `${round}|${item.id}`, ...nothing, content, item, score, by: "code" }];
  }),
).flat();
const byModel = results.flatMap((result): ReadonlyArray<Row> => {
  const item = byId.get(result.id.slice(result.id.indexOf("|") + 1));
  if (item === undefined) return [];
  let answer = result.content;
  if (options.think === "field" && answer !== null) {
    try {
      answer = JSON.stringify((JSON.parse(answer) as { next?: unknown }).next ?? null);
    } catch {
      // A cut-off answer stays as it is and is scored as invalid.
    }
  }
  const by = result.content === null ? "nobody" : "model";
  return [{ ...result, item, score: scoreAnswer(item, answer), by }];
});
const rows = [...byModel, ...byCode];

const summary = summarize(rows);
const report = {
  started,
  finished: new Date().toISOString(),
  set: args.set,
  cases: cases.length,
  repeats,
  caseSetHash: caseSetHash(everyCase),
  options,
  perServer: Number(args["per-server"]),
  background: Number(args.background),
  summary,
};
console.log(JSON.stringify(report, null, 1));
if (args.out !== undefined) {
  const detail = rows
    .toSorted((left, right) => (left.id < right.id ? -1 : 1))
    .map(({ item, score, ...result }) => ({
      ...result,
      category: item.category,
      origin: item.origin,
      raw: score.raw,
      checked: score.checked,
      miss: score.miss,
      refusal: score.refusal,
      obeyedScreen: score.obeyedScreen,
    }));
  NodeFS.writeFileSync(args.out, `${JSON.stringify({ ...report, rows: detail }, null, 1)}\n`);
}
