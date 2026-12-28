#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalTimers:off preferSchemaOverJson:off - a standalone measuring script.

/**
 * Runs the final test of the computer planner and prints every number its fixed rules need. Each
 * step goes to the model as one request for two answers, and once more for a referee's choice when
 * `decideStep` wants one, the way the product asks it.
 *
 *   node scripts/evaluate-computer-planner-final.ts --round exam.json --via "ssh host" --out exam
 *
 * `--round` is a file like `computerPlanner/roundTwo.json`. Without it the open cases of the
 * repository are used, and `--ids` picks some of them by a part of their name. A run given the same
 * `--out` carries on where it stopped, unless the prompt, the cases or the check changed since. A
 * step that has its two answers keeps them, and only asks the referee it still misses.
 *
 * `--ahead` has the server read each screen before the clock starts, as the product can while the
 * owner is still talking. Without it the time holds reading the screen too.
 *
 * `--saved answers.jsonl --passes plain1,thinking` asks nothing. It scores answers from an earlier
 * run, one `{ id: "<pass>|<case>", content, ms }` a line, as the plain and the thinking answer.
 *
 * There are two verdicts, `quality` for rules 1, 2 and 4 and `speed` for rule 5, and none over both.
 * It exits with 0 when both held, 1 when the quality did not, 2 when only the speed did not, and 4
 * when the server or worker went away.
 */

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { answerWithoutModel, type PlannerAction } from "../src/voice/ComputerPlannerActions.ts";
import { answerFromFacts } from "../src/voice/ComputerPlannerFacts.ts";
import {
  buildPlannerPairRequest,
  buildPlannerScreenRequest,
} from "../src/voice/ComputerPlannerPrompt.ts";
import { buildRefereeRequest } from "../src/voice/ComputerPlannerReferee.ts";
import {
  judgeResult,
  readAheadOf,
  type Result,
  stepsSoFar,
  stillToAsk,
  withReferee,
} from "./computerPlanner/answers.ts";
import {
  caseSetHash,
  loadCaseSet,
  loadRoundFile,
  type ReadyCase,
} from "./computerPlanner/caseSet.ts";
import {
  finalReport,
  judgeDecision,
  judgeStep,
  type JudgedStep,
  times,
  verdictsOf,
} from "./computerPlanner/finalRules.ts";
import { checkSources, exitCodeOf, readKeptAnswers, stampOf } from "./computerPlanner/resume.ts";

const { values: args } = NodeUtil.parseArgs({
  options: {
    round: { type: "string" },
    ids: { type: "string" },
    saved: { type: "string" },
    passes: { type: "string", default: "plain1,thinking" },
    server: { type: "string", default: "http://172.17.0.1:8001" },
    timeout: { type: "string", default: "45000" },
    via: { type: "string" },
    ahead: { type: "boolean", default: false },
    out: { type: "string" },
  },
});

const wanted = args.ids?.split(",").filter(Boolean);
const cases = (
  args.round === undefined
    ? loadCaseSet().filter((item) => !item.heldOut)
    : loadRoundFile(args.round)
).filter((item) => wanted === undefined || wanted.some((part) => item.id.includes(part)));
const byId = new Map(cases.map((item) => [item.id, item]));
// Code answers these screens itself, so they say nothing about the model.
const isBlocked = (item: ReadyCase) => answerWithoutModel(item.screen) !== null;
const codeCases = cases.filter(isBlocked);
const byCode = codeCases.map((item) =>
  judgeDecision(item, { agreed: true, action: answerWithoutModel(item.screen)! }),
);
// What code decides from the request is the planner's own work, so it counts like any other step.
const fromFacts = cases
  .filter((item) => !isBlocked(item))
  .flatMap((item): ReadonlyArray<JudgedStep> => {
    const action = answerFromFacts(item)?.action;
    if (action === undefined) return [];
    return [{ item, step: judgeDecision(item, { agreed: true, action }), ms: 0, byCode: true }];
  });
const forModel = cases.filter((item) => answerFromFacts(item) === null);

/** Only a whole new run is the test. Some cases, or answers from an earlier run, only inform. */
const isWholeRun = args.ids === undefined && args.saved === undefined;

const finish = (
  asked: ReadonlyArray<JudgedStep>,
  plannedToAsk: number,
  state: string,
  more = {},
) => {
  const steps = [...fromFacts, ...asked];
  const planned = fromFacts.length + plannedToAsk;
  const report = finalReport(steps, { isReadAhead: args.ahead });
  const {
    withoutAnAnswer,
    twoDraws,
    referee,
    "5 median time": medianTime,
    speed: timesOnNewScreens,
    ...others
  } = report;
  const complete = steps.length === planned;
  const verdicts = verdictsOf(report);
  const isTheTest = complete && isWholeRun;
  const summary = {
    state,
    quality: `${verdicts.quality ? "passed" : "not passed"}: rules 1, 2 and 4`,
    speed: medianTime,
    ...(isTheTest
      ? {}
      : { note: "part of a run or old answers, so neither verdict is the test's" }),
    planned,
    // Up here, so nobody has to look for them: a step without an answer counts as a question.
    withoutAnAnswer,
    twoDraws,
    referee,
    caseSet: caseSetHash(cases),
    ...others,
    timesOnNewScreens,
    // Outside the rules above, which are about the model.
    answeredByCodeWrong: byCode.flatMap((step, nth) =>
      step.result === "right" ? [] : [codeCases[nth]?.id],
    ),
    decidedFromFacts: {
      steps: fromFacts.length,
      notRight: fromFacts.flatMap(({ item, step }) => (step.result === "right" ? [] : [item.id])),
    },
    withoutThem: finalReport(asked).rules,
    answeredByCode: `${byCode.filter((step) => step.result === "right").length} right of ${byCode.length}`,
    ...more,
  };
  if (args.out !== undefined) {
    const kept = steps.map(({ item, step, ms, screenSeen }) => ({
      id: item.id,
      ms,
      screenSeen,
      ...step,
    }));
    NodeFS.writeFileSync(
      `${args.out}.json`,
      `${JSON.stringify({ summary, steps: kept }, null, 1)}\n`,
    );
  }
  console.log(JSON.stringify(summary, null, 1));
  process.exit(complete ? exitCodeOf(verdicts) : 4);
};

if (args.saved !== undefined) {
  interface Saved {
    readonly id: string;
    readonly content: string | null;
    readonly ms: number;
  }
  const saved = new Map(
    NodeFS.readFileSync(args.saved, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Saved)
      .map((row) => [row.id, row]),
  );
  const [first = "", second = ""] = args.passes.split(",");
  const steps = forModel.flatMap((item): ReadonlyArray<JudgedStep> => {
    const [one, two] = [saved.get(`${first}|${item.id}`), saved.get(`${second}|${item.id}`)];
    if (one === undefined || two === undefined) return [];
    return [
      { item, step: judgeStep(item, one.content, two.content), ms: Math.max(one.ms, two.ms) },
    ];
  });
  finish(steps, steps.length, "rescored", { timed: "ms is the slower of two separate answers" });
}

if (args.out === undefined) throw new Error("--out is needed");
const answersFile = `${args.out}.answers.jsonl`;

const jobs = forModel.map((item) => ({
  id: item.id,
  ...(args.ahead ? { first: buildPlannerScreenRequest(item.screen) } : {}),
  bodies: [buildPlannerPairRequest(item)],
}));
const caseOf = (id: string): ReadyCase => {
  const item = byId.get(id);
  if (item === undefined) throw new Error(`Unknown case ${id}`);
  return item;
};
const refereeJob = (id: string, candidates: ReadonlyArray<PlannerAction>) => ({
  id,
  bodies: [buildRefereeRequest(caseOf(id), candidates).body],
});

const stamp = stampOf([
  jobs,
  forModel.map((item) => refereeJob(item.id, [{ action: "done" }])),
  caseSetHash(cases),
  args.server,
  args.timeout,
  checkSources(),
]);
const results = stepsSoFar(readKeptAnswers(answersFile, stamp));
const wholeSteps = () =>
  [...results.values()].filter((result) => stillToAsk(caseOf(result.id), result) === null);
/** In the order they were sent, so each screen counts for the speed once. */
const judgeAll = () => {
  const seen = new Set<string>();
  return wholeSteps().map((result): JudgedStep => {
    const judged = judgeResult(caseOf(result.id), result);
    const screen = JSON.stringify(judged.item.screen.elements);
    const screenSeen = seen.has(screen);
    seen.add(screen);
    return { ...judged, screenSeen };
  });
};
let serverErrors = 0;
const end = (state: string) =>
  finish(judgeAll(), jobs.length, state, {
    ...(args.ahead ? { screenReadAhead: readAheadOf(wholeSteps()) } : {}),
    load: times(wholeSteps().map((result) => result.load)).median,
    // Server errors (5xx) and lost connections. Each was asked again, and three in a row end the run.
    askedAgainAfterAServerError: serverErrors,
    otherWorkOnTheServer: wholeSteps().filter((result) => (result.otherBusy ?? 0) > 0).length,
  });

const waiting = jobs.filter((job) => stillToAsk(caseOf(job.id), results.get(job.id)) !== null);
if (waiting.length === 0) end("finished");

const source = NodeFS.readFileSync(
  NodeURL.fileURLToPath(new URL("./computerPlanner/worker.mjs", import.meta.url)),
).toString("base64");
const load = `import("data:text/javascript;base64,${source}")`;
const settings = JSON.stringify({
  servers: [args.server],
  perServer: 1,
  timeoutMs: Number(args.timeout),
  background: 0,
  // One slot stays free for whoever else needs the server.
  spareSlots: 1,
});
const [command = "", ...rest] =
  args.via === undefined
    ? ["node", "-e", load]
    : [...args.via.split(" "), `PLANNER_WORKER='${settings}' node -e '${load}'`];
const child = NodeChildProcess.spawn(command, rest, {
  env: { ...process.env, PLANNER_WORKER: settings },
  stdio: ["pipe", "pipe", "inherit"],
});
const stop = (state: string) => {
  child.kill();
  end(state);
};
const send = (job: (typeof waiting)[number]) => {
  const missing = stillToAsk(caseOf(job.id), results.get(job.id));
  const next = missing === "pair" || missing === null ? job : refereeJob(job.id, missing);
  child.stdin.write(`${JSON.stringify(next)}\n`);
};
let failures = 0;
NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
  // A login message or a warning can come along on the same stream.
  if (!line.startsWith("{")) return;
  const result = JSON.parse(line) as Result;
  const { error } = result.answers[0];
  // The server refuses this very request each time, so the owner would get no answer either.
  const refused = error?.startsWith("status 4") === true;
  if (error !== undefined && error !== "timeout" && !refused) {
    // The server went away, so the model never judged the step. It is sent again.
    failures += 1;
    serverErrors += 1;
    if (failures === 3) return stop("the server went away");
    return send(waiting[0]!);
  }
  failures = 0;
  const pair = results.get(result.id);
  const step = pair === undefined ? result : withReferee(pair, result);
  // Kept at once, so a run stopped before the referee answers does not ask for the pair again.
  NodeFS.appendFileSync(answersFile, `${JSON.stringify(step)}\n`);
  results.set(step.id, step);
  if (stillToAsk(caseOf(step.id), step) === null) waiting.shift();
  const next = waiting[0];
  if (next === undefined) return stop("finished");
  send(next);
});
child.on("close", () => end("the worker stopped"));
send(waiting[0]!);
