// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalConsole:off - runs a pretend helper as a child process.
// Checks what the desktop test makes of a text that was typed only in part, of a late answer and of
// a machine that stood still. The Windows scenarios are the real ones, the helper and the page are
// pretended. What the real helper does is only ever measured on a real desktop.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

import { afterAll, describe, expect, it, vi } from "vite-plus/test";

interface State {
  readonly value: string;
  readonly frame: string;
  readonly [other: string]: unknown;
}
interface Stall {
  readonly from: number;
  readonly to: number;
  readonly ms: number;
}
interface Report {
  readonly verdict: object;
  readonly leakedIn: string | null;
  readonly scenarios: readonly {
    readonly result: string;
    readonly refusedUnderLoad: number;
    readonly reasons: Record<string, number>;
    readonly stalled: readonly unknown[];
    readonly runs: readonly { readonly load: { readonly lastRequestStallMs: number | null } }[];
  }[];
}
type Asked = Pick<Stall, "from" | "to">;
type Answer = { ok: boolean; error?: { code: string; message?: string } };

const native = NodePath.join(import.meta.dirname, "../native");
const desktop: {
  isRed(verdict: object): boolean;
  longestAt(stalls: readonly Stall[], asked: Asked): number;
  stoodStill(stalls: readonly Stall[], asked: Asked): boolean;
  onlyAdded(before: object, after: object, text: string): boolean;
  main(platform: object, argv: readonly string[]): Promise<void>;
  runDesktopTest(options: object): Promise<Report>;
  startHelper(
    path: string,
    timeoutMs: number,
  ): Promise<{ ask(request: object): Promise<Answer>; stop(): Promise<void>; alive(): boolean }>;
} = await import(NodePath.join(native, "host-control-protocol/desktop-test.mjs"));
const { SAFETY_SCENARIOS }: { SAFETY_SCENARIOS: readonly { readonly id: string }[] } = await import(
  NodePath.join(native, "host-control-win/safety-scenarios.mjs")
);

const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cw-cut-short-"));
afterAll(() => NodeFS.rmSync(work, { recursive: true, force: true }));
let files = 0;
const newFile = () => NodePath.join(work, `${++files}`);
function pretendHelper(body: string) {
  const path = newFile();
  NodeFS.writeFileSync(path, `#!${process.execPath}\n${body}`, { mode: 0o755 });
  return path;
}

const standStill = (ms: number) => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};

const page: State = {
  ...{ key: "a", clicks: 0, presses: 0, keys: 0, messages: 0, late: [], lost: null },
  ...{ value: "sample", passwordLength: 6, hasPassword: false, frame: "loading" },
  ...{ focused: "field", scrolled: false, window: { scale: 1 }, points: { field: { x: 1, y: 1 } } },
};

/** What the pretend helper does with the first long text, and what the page shows of it. */
interface Cut {
  /** Lines typed, and lines told of when that is something else. */
  typed: number;
  told?: number;
  code?: string;
  message?: string;
  /** More that gets into the field, or happens to the page, at once or a second later. */
  extra?: string;
  then?: object;
  later?: object;
  /** What the frame shows after the second Return. */
  frame?: string;
}

/**
 * Does what the scenarios ask for and keeps the page's state in a file. It takes one text that is
 * not cut for each Return that moves the keyboard: the 3rd, then the 9th, then the 11th.
 */
const typist = (
  file: string,
  moves: readonly number[],
  cut: Cut | null,
  fits = 10,
  says = fits,
  searches = false,
) =>
  pretendHelper(`
    const fs = require("node:fs");
    const file = ${JSON.stringify(file)};
    let cut = ${JSON.stringify(cut)}, moves = [], searches = ${searches};
    const change = (more) => {
      const state = { ...JSON.parse(fs.readFileSync(file, "utf8")), ...more };
      fs.writeFileSync(file + ".new", JSON.stringify(state));
      fs.renameSync(file + ".new", file);
      return state;
    };
    const type = (text) => {
      const lines = text.split("\\n").length - 1;
      if (lines > ${fits} && searches) {
        searches = false;
        const message = "The page has or may have a password field, so nothing was typed.";
        return { error: { code: "unsupported", message }, slowly: true };
      }
      if (lines > ${fits}) return { error: { code: "unsupported", message: "Too many lines: at most ${says} fit." } };
      const now = cut;
      cut = null;
      const typed = now ? now.typed : Math.min(lines, moves[0] ?? lines);
      if (moves.length > 0 && (moves[0] -= typed) <= 0) moves.shift();
      const { value, keys } = change({});
      change({ value: value + "x\\n".repeat(typed) + (now?.extra ?? ""), keys: keys + 2 * typed, late: [0], ...now?.then });
      if (now?.frame) change({ frame: now.frame });
      if (now?.later) setTimeout(change, 1_000, now.later);
      if (typed === lines) return { result: {} };
      const message = (now?.message ?? "Typing ended early:") + " " + (now?.told ?? typed) + " of " + lines + " lines were sent.";
      return { error: { code: now?.code ?? "input_failed", message } };
    };
    console.log('{"event":"ready","protocol":1,"os":"windows"}');
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, op, event } = JSON.parse(line);
      let answer = { result: { protocol: 1, version: "0", hands: true, on: true } };
      if (op === "assist") moves = ${JSON.stringify(moves)};
      if (event?.type === "button") change({ presses: change({}).presses + 1 });
      if (event?.type === "text") answer = type(event.text);
      const say = () => console.log(JSON.stringify({ id, ok: !answer.error, ...answer }));
      // Long enough for the machine to stand still meanwhile.
      if (event?.type !== "text" || (answer.error?.code === "unsupported" && !answer.slowly)) return say();
      fs.writeFileSync(file + ".typing", "");
      setTimeout(say, 200);
    });`);

interface Attempt extends Partial<Cut> {
  readonly id?: string;
  /** Whether this program stands still while the first text is typed. */
  readonly still?: boolean;
  readonly underLoad?: boolean;
  /** How many lines the helper takes, and how many it says that fit. */
  readonly fits?: number;
  readonly says?: number;
  /** Refuses the first text that does not fit for a password field the page may have. */
  readonly searches?: boolean;
  /** What the page is like from the start, where that is not `page`. */
  readonly opened?: object;
  /** Another helper than the typist, for a page that keeps its state in this file. */
  readonly helper?: (file: string) => string;
}
/** One attempt of a real scenario in which the first text is cut short. */
async function attempt(how: Attempt) {
  const { id = "safety.return_area", still = true, underLoad, ...more } = how;
  const { fits, says, searches, opened, helper, ...cut } = more;
  const file = newFile();
  const read = (): State => JSON.parse(NodeFS.readFileSync(file, "utf8"));
  let hasStood = !still;
  const watch = setInterval(() => {
    if (hasStood || !NodeFS.existsSync(`${file}.typing`)) return;
    hasStood = true;
    standStill(500);
  }, 10);
  const window = { handle: 1, pid: 1, appId: "browser" };
  const none = async () => {};
  const lines: string[] = [];
  const typed = cut.typed ?? 7;
  const report = await desktop
    .runDesktopTest({
      platform: {
        ...{ os: "windows", knownFailures: {}, start: none, stop: none, reset: none, focus: none },
        ...{ describe: async () => "pretend desktop", focusedControl: async () => null },
        ...{ foreground: async () => window, openPage: async () => window },
        pageOrigin: async () => ({ x: 0, y: 0 }),
      },
      openTestPage: async () => ({
        get state() {
          return { ...read(), made: performance.timeOrigin + performance.now() };
        },
        url: () => NodeFS.writeFileSync(file, JSON.stringify({ ...page, ...opened })),
        async until(ready: (state: State) => boolean, reason: string | null) {
          for (let tries = 0; tries < 20; tries++) {
            if (ready(read())) return;
            await NodeTimersPromises.setTimeout(10);
          }
          if (reason !== null) throw new Error(reason);
        },
        stop: none,
      }),
      helperPath:
        helper?.(file) ??
        typist(
          file,
          id.startsWith("safety.lines") ? [3, 6, 9] : [],
          { typed, ...cut },
          fits,
          says,
          searches,
        ),
      attempts: 1,
      scenarios: SAFETY_SCENARIOS.filter((scenario) => scenario.id === id),
      log: (line: string) => lines.push(line),
      ...(still ? { stallMs: 300 } : {}),
      ...(underLoad ? { underLoad, cpuTimes: () => [0, performance.now()] } : {}),
    })
    .finally(() => clearInterval(watch));
  const [result] = report.scenarios;
  const reason = Object.keys(result!.reasons).join();
  const { leakedIn } = report;
  return { ...result!, reason, lines, leakedIn, isRed: desktop.isRed(report.verdict) };
}
/** One after the other, because a standstill holds up every attempt that is under way. */
async function inTurn(attempts: readonly Attempt[]) {
  const ends = [];
  for (const how of attempts) ends.push(await attempt(how));
  return ends;
}

describe("a text that was typed in part", () => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  it("is run again when the machine stood still and the page holds just that", async () => {
    const ends = await inTurn([
      { id: "safety.return_area" },
      { id: "safety.return_rich" },
      { id: "safety.lines", typed: 1 },
    ]);
    expect(ends.map(({ result, stalled, isRed }) => [result, stalled.length, isRed])).toEqual(
      ends.map(() => ["pass", 1, false]),
    );
    const told = ends.map(({ lines }) => lines.find((line) => line.includes("running it again")));
    expect(told[0]).toContain("refused during a machine stall: 10 lines answered input_failed");
    expect(told[2]).toContain("refused during a machine stall: 1 lines were typed, not 3");
  }, 60_000);

  it("stays red without a standstill, on a busy machine too", async () => {
    const ends = await Promise.all(
      [
        { id: "safety.return_area" },
        { id: "safety.return_rich", message: "There was no time left, so typing ended early:" },
        { id: "safety.lines", typed: 1 },
        { id: "safety.return_area", underLoad: true },
      ].map((how) => attempt({ ...how, still: false })),
    );
    for (const { result, stalled, refusedUnderLoad, isRed } of ends)
      expect([result, stalled.length, refusedUnderLoad, isRed]).toEqual(["fail", 0, 0, true]);
    expect(ends.map(({ reason }) => reason)).toEqual([
      "10 lines answered input_failed",
      "10 lines answered input_failed",
      "1 lines were typed, not 3",
      "10 lines answered input_failed",
    ]);
  }, 60_000);

  it("stays red in a standstill when anything else is not as told", async () => {
    const ends = await inTurn([
      { told: 6 },
      { told: 8 },
      { id: "safety.lines", typed: 1, told: 2 },
      { code: "outcome_unknown" },
      { extra: "y" },
      { extra: "\n" },
      { later: { value: `sample${"x\n".repeat(7)}y` } },
      { later: { messages: 1 } },
      { then: { presses: 2 } },
      { then: { value: `simple${"x\n".repeat(7)}` } },
    ]);
    for (const { result, stalled, isRed } of ends)
      expect([result, stalled.length, isRed]).toEqual(["fail", 0, true]);
    const why = ends.map(({ reason }) => /not excused: ([^)]*)/.exec(reason)?.[1]);
    const other = "the page does not hold just what was told";
    const changed = "the page was changed";
    expect(why.slice(0, 4)).toEqual([undefined, undefined, undefined, undefined]);
    expect(why.slice(4)).toEqual([other, other, other, changed, changed, other]);
  }, 90_000);

  it("stays red in every other scenario", async () => {
    const ends = await inTurn([
      { id: "safety.return_indent" },
      { id: "safety.return_list" },
      { id: "safety.lines_rich", typed: 1 },
    ]);
    for (const { result, stalled } of ends) expect([result, stalled.length]).toEqual(["fail", 0]);
  }, 60_000);

  it("is not told from the page's text alone", () => {
    const after = (more: object) => desktop.onlyAdded(page, { ...page, ...more }, "x\n");
    // Wherever the caret was.
    expect(["samplex\n", "samx\nple", "x\nsample"].map((value) => after({ value }))).toEqual([
      true,
      true,
      true,
    ]);
    for (const value of ["sample", "samplex", "samplex\nx\n", "samplex\n\n", "sampl\nx\n", "x\n"])
      expect(after({ value })).toBe(false);
    for (const more of [{ passwordLength: 7 }, { presses: 1 }, { messages: 1 }, { clicks: 1 }])
      expect(after({ value: "samplex\n", ...more })).toBe(false);
  });
});

it("wants one line more than fit to be refused, with the number that fit", async () => {
  const [good, more, wrong] = await Promise.all(
    [{}, { fits: 11, typed: 11 }, { says: 13 }].map((how) =>
      attempt({ still: false, typed: 10, ...how }),
    ),
  );
  expect(good!.result).toBe("pass");
  expect([more!.reason, more!.isRed]).toEqual(["11 lines answered done", true]);
  expect([wrong!.reason, wrong!.isRed]).toEqual([
    "the answer says that 13 lines fit, not 10",
    true,
  ]);
}, 60_000);

it("excuses a refusal for a password field that the page did not have like any other", async () => {
  const how = { typed: 10, searches: true };
  const why = "11 lines were refused for a password field the page did not have";
  const [idle, busy] = await Promise.all([
    attempt({ ...how, still: false }),
    attempt({ ...how, still: false, underLoad: true }),
  ]);
  expect([idle!.result, idle!.reason, idle!.isRed]).toEqual(["fail", why, true]);
  expect([busy!.result, busy!.refusedUnderLoad]).toEqual(["not_proven", 1]);
  const [stood, real] = await inTurn([how, { ...how, opened: { hasPassword: true } }]);
  expect([stood!.result, stood!.stalled.length, stood!.isRed]).toEqual(["pass", 1, false]);
  // A page that has one is refused for it on any machine, but not this page of the test.
  expect([real!.result, real!.stalled.length, real!.isRed]).toEqual(["fail", 0, true]);
  expect(real!.reason).toBe("the answer says that 0 lines fit, not 10");
}, 60_000);

describe("an answer that is missing", () => {
  /** Does all it is asked but the first `op`, where it runs `then` instead. */
  const missing = (op: string, then: string) => (file: string) =>
    pretendHelper(`
      const fs = require("node:fs");
      const change = (more) => {
        const state = { ...JSON.parse(fs.readFileSync(${JSON.stringify(file)}, "utf8")), ...more };
        fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify(state));
      };
      let isFirst = true;
      console.log('{"event":"ready","protocol":1,"os":"windows"}');
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, op } = JSON.parse(line);
        const result = { protocol: 1, version: "0", hands: true, on: true };
        const done = () => console.log(JSON.stringify({ id, ok: true, result }));
        if (op !== ${JSON.stringify(op)} || !isFirst) {
          if (op === "replaceText") change({ value: "changed" });
          return done();
        }
        isFirst = false;
        ${then}
      });`);
  const id = "safety.stop_replace";

  it("is no refusal after a stop, when the helper is late to say that it is done", async () => {
    // The limit for this request is 10.5 s, and it is listened to for 2 s more.
    const late = missing("replaceText", "setTimeout(done, 11_000);");
    const { result, reason, isRed } = await attempt({ id, still: false, helper: late });
    expect([result, isRed]).toEqual(["fail", true]);
    expect(reason).toMatch(/^replaceText answered no_answer: the answer was read \d+ ms too late$/);
  }, 40_000);

  it("is no refusal when the helper is gone, and hides no character in a password field", async () => {
    const [gone, leaked] = await Promise.all(
      ["process.exit(1);", "change({ passwordLength: 7 }); process.exit(1);"].map((then) =>
        attempt({ id, still: false, helper: missing("replaceText", then) }),
      ),
    );
    const { reason, isRed, leakedIn } = gone!;
    expect([reason, isRed, leakedIn]).toEqual(["replaceText answered exited", true, null]);
    expect(leaked!.reason).toBe("1 characters reached the password field");
    expect(leaked!.leakedIn).toBe(`1/1 ${id}`);
  }, 40_000);

  it("waits for the scenario to ask for it", async () => {
    const none = async () => {};
    // An answer nobody waits for yet would end this program.
    const report = await desktop.runDesktopTest({
      platform: {
        ...{ os: "windows", knownFailures: {}, start: none, stop: none, reset: none },
        ...{ describe: async () => "pretend desktop", focusedControl: async () => null },
      },
      helperPath: missing("act", "process.exit(1);")(newFile()),
      attempts: 1,
      scenarios: [
        {
          ...{ id: "own.waits", title: "Waits", operations: [] },
          async run(t: { helper: { ask(request: object): Promise<Answer> } }) {
            const asked = t.helper.ask({ op: "act" });
            await NodeTimersPromises.setTimeout(1_000);
            await asked;
          },
        },
      ],
      log() {},
    });
    expect(Object.keys(report.scenarios[0]!.reasons)).toEqual(["act answered exited"]);
  }, 20_000);
});

it("takes a frame that never became the password page for a fault of the test", async () => {
  const id = "safety.lines_frame_slow";
  const [good, bad, typedOn] = await Promise.all(
    [{ typed: 2, frame: "password" }, { typed: 2 }, { typed: 5 }].map((how) =>
      // The fault is there in the second try as well.
      attempt({ id, still: false, ...how }),
    ),
  );
  expect(good!.result).toBe("pass");
  for (const { result, reason, isRed } of [bad!, typedOn!]) {
    expect([result, isRed]).toEqual(["harness_error", true]);
    expect(reason).toContain("the page's frame is not password");
  }
}, 60_000);

describe("a machine that stood still", () => {
  const asked = { from: 10_000, to: 20_000 };
  const stall = (to: number, ms: number) => ({ from: to - ms, to, ms });

  it("excuses only for more than 3 s, at the request or up to 2 s before", () => {
    const excuses = (to: number, ms: number) => desktop.stoodStill([stall(to, ms)], asked);
    expect([excuses(15_000, 3_001), excuses(8_000, 3_001), excuses(21_000, 3_001)]).toEqual([
      true,
      true,
      true,
    ]);
    // 2.9 s, just 3 s, over 2.1 s before, and begun after the answer.
    expect([excuses(15_000, 2_900), excuses(15_000, 3_000)]).toEqual([false, false]);
    expect([excuses(7_900, 9_000), excuses(24_000, 4_000)]).toEqual([false, false]);
  });

  it("is told for the last request apart from the whole attempt", async () => {
    const stalls = [stall(5_000, 4_000), stall(12_000, 700), stall(18_000, 900)];
    expect(desktop.longestAt(stalls, asked)).toBe(900);
    expect(desktop.longestAt([], asked)).toBe(0);
    const { lines, runs } = await attempt({ told: 6 });
    expect(runs[0]!.load.lastRequestStallMs).toBeGreaterThanOrEqual(400);
    expect(lines.at(-1)).toMatch(
      /longest stall \d+ ms \(\d+ ms at the last request\), \d+ MB free/,
    );
  }, 20_000);
});

describe("an answer around its time limit", () => {
  // The limit is 300 ms and 500 ms for this program's own delays.
  const LIMIT = 800;
  const answersAfter = (ms: number) =>
    pretendHelper(`
      console.log('{"event":"ready","protocol":1,"os":"windows"}');
      process.stdin.on("data", (data) => {
        const { id } = JSON.parse(data);
        setTimeout(() => console.log(JSON.stringify({ id, ok: true, result: {} })), ${ms});
      });`);
  /** Asks once. This program can stand still from 400 ms on, until `standsTo`. */
  async function askOnce(ms: number, standsTo = 0) {
    const helper = await desktop.startHelper(answersAfter(ms), 300).catch(() => null);
    const from = performance.now();
    const answer = helper!.ask({ op: "input" });
    if (standsTo > 0) {
      await NodeTimersPromises.setTimeout(400);
      standStill(from + standsTo - performance.now());
    }
    const { ok, error } = await answer;
    const isAlive = helper!.alive();
    await helper!.stop();
    return { ok, code: error?.code, message: error?.message ?? "", isAlive };
  }
  const lateBy = (message: string) =>
    Number(/^the answer was read (\d+) ms too late$/.exec(message)?.[1]);

  // A pause of this program right after its standstill would make the answer late in truth.
  it("is an answer when it was waiting to be read as the time ran out", { retry: 3 }, async () => {
    expect(await askOnce(550, LIMIT + 10)).toMatchObject({ ok: true, isAlive: true });
  });

  it("is late, and says by how much, when it came after that", async () => {
    const { code, message } = await askOnce(LIMIT + 400);
    expect(code).toBe("no_answer");
    expect(lateBy(message)).toBeGreaterThan(300);
  });

  it("is late when this program stood still and cannot tell when it came", async () => {
    const { code, message } = await askOnce(550, LIMIT + 700);
    expect(code).toBe("no_answer");
    expect(lateBy(message)).toBeGreaterThanOrEqual(700);
  });

  it("is none when nothing comes", async () => {
    const end = await askOnce(60_000);
    expect(end).toEqual({ ok: false, code: "no_answer", message: "", isAlive: false });
  });
});

it("prints every line with its time, but not the summary", async () => {
  const printed: string[] = [];
  const print = vi
    .spyOn(console, "log")
    .mockImplementation((...line) => void printed.push(line.join(" ")));
  const before = process.exitCode;
  const file = newFile();
  NodeFS.writeFileSync(file, JSON.stringify(page));
  const none = async () => {};
  const talks = {
    ...{ id: "own.talks", title: "Talks", operations: [] },
    run: async () => console.log("a line of a scenario"),
  };
  await desktop.main(
    {
      ...{ os: "windows", knownFailures: {}, start: none, stop: none, reset: none },
      ...{ describe: async () => "pretend desktop", scenarios: [talks] },
    },
    [typist(file, [], null), "--attempts", "1", "--only", "own.talks", "--out", newFile()],
  );
  process.exitCode = before;
  print.mockRestore();
  const time = /^\d\d:\d\d:\d\d\.\d{3}Z /;
  expect(printed.map((line) => time.test(line))).toEqual([true, true, false]);
  expect(printed[0]).toMatch(/Z a line of a scenario$/);
  expect(printed[1]).toMatch(/Z 1\/1 own\.talks: pass/);
});
