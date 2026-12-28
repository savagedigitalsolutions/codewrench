// @effect-diagnostics nodeBuiltinImport:off - runs a pretend helper as a child process.
// Checks how the desktop test scores and reports, with a pretend helper and desktop. What the real
// helper does is only ever measured on a real desktop (host-control-windows-desktop.yml).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeZlib from "node:zlib";

import { afterAll, describe, expect, it, vi } from "vite-plus/test";

type Result = "pass" | "fail" | "flaky" | "harness_error";
interface Attempt {
  readonly result: Exclude<Result, "flaky">;
  readonly reason?: string;
}
interface Scored {
  readonly id: string;
  readonly result: Result;
  readonly passed: number;
  readonly failed: number;
  readonly harnessErrors: number;
  readonly retries: number;
  readonly attempts: number;
  readonly refusedUnderLoad: number;
  readonly reasons: Record<string, number>;
  readonly runs: readonly (Facts & { readonly firstTry?: Facts })[];
}
interface Facts {
  readonly notes: readonly string[];
  readonly load: {
    readonly cpuBusyPercent: number | null;
    readonly freeMemoryMb: number;
    readonly longestStallMs: number;
  };
}
interface Report {
  readonly skipped: readonly string[];
  readonly leakedIn: string | null;
  readonly stopped: string | null;
  readonly roundsCompleted: number;
  readonly notReached: readonly string[];
  readonly scenarios: readonly Scored[];
  readonly verdict: Record<string, readonly string[]>;
}
interface Context {
  leaked(reason: string): void;
  meant(more: object): void;
  readonly helper: { ok(request: object): Promise<{ app: { id: string } | null }> };
  expect(condition: boolean, reason: string): void;
  tally(what: string, happened: boolean): void;
  decode(result: object): unknown;
  openPage(options: object): Promise<object>;
}
interface Scenario {
  readonly id: string;
  readonly title: string;
  readonly operations: readonly string[];
  readonly needsHands?: boolean;
  run(t: Context): Promise<void>;
}

const protocolDir = NodePath.join(import.meta.dirname, "../native/host-control-protocol");
const load = (name: string) => import(NodePath.join(protocolDir, name));
const desktop: {
  score(scenario: object, attempts: readonly Attempt[], known?: string | null): Scored;
  verdict(scenarios: readonly Scored[]): Report["verdict"];
  isRed(verdict: Report["verdict"]): boolean;
  exitCode(report: Report): number;
  readReport(request: AsyncIterable<Buffer>): Promise<unknown>;
  summary(report: Report): string;
  decodePng(bytes: Buffer): {
    width: number;
    height: number;
    pixel(x: number, y: number): number[];
  };
  runDesktopTest(options: object): Promise<Report>;
  startHelper(path: string): Promise<{
    ok(request: { op: string }): Promise<unknown>;
    stop(): Promise<void>;
  }>;
} = await load("desktop-test.mjs");
const { SCENARIOS }: { SCENARIOS: readonly Scenario[] } = await load("desktop-scenarios.mjs");

const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cw-desktop-test-"));
afterAll(() => NodeFS.rmSync(work, { recursive: true, force: true }));

function pretendHelper(body: string) {
  const path = NodePath.join(work, `helper-${NodeFS.readdirSync(work).length}`);
  NodeFS.writeFileSync(path, `#!${process.execPath}\n${body}`, { mode: 0o755 });
  return path;
}
const fakeHelper = pretendHelper(`
process.env.FAKE_HOST_HELPER_SCENARIO = JSON.stringify({ os: "windows",
  apps: [{ id: "notepad.exe", name: "Notepad", pid: 7 }],
  windows: [{ appId: "notepad.exe", title: "t", x: 0, y: 0, width: 9, height: 9 }], frontmost: "notepad.exe" });
import(${JSON.stringify(NodePath.join(protocolDir, "fake-helper.mjs"))});`);

/** A helper that gives this answer about its hands controls. */
const helloSaying = (hands: unknown) =>
  pretendHelper(`
    console.log('{"event":"ready","protocol":1,"os":"windows"}');
    process.stdin.on("data", (data) => {
      const { id } = JSON.parse(data);
      const result = { protocol: 1, version: "0", hands: ${JSON.stringify(hands)} };
      console.log(JSON.stringify({ id, ok: true, result }));
    });`);

const platform = {
  os: "windows",
  knownFailures: { known: "still broken" },
  start: async () => {},
  stop: async () => {},
  reset: async () => {},
  describe: async () => "pretend desktop",
  focusedControl: async () => null,
};
const scenario = (id: string, run: Scenario["run"]): Scenario => ({
  id,
  title: id,
  operations: [],
  run,
});
const run = (scenarios: readonly Scenario[], helperPath = fakeHelper, limitMs = 90_000) =>
  desktop.runDesktopTest({ platform, helperPath, attempts: 2, scenarios, limitMs, log: () => {} });

describe("desktop test", () => {
  it("tells a helper failure, a known failure and a broken test apart", async () => {
    let calls = 0;
    const report = await run([
      scenario("works", async (t) => {
        const front = await t.helper.ok({ op: "frontmost" });
        t.expect(front.app?.id === "notepad.exe", "wrong app");
      }),
      scenario("sometimes", async (t) => t.expect(++calls > 1, "first try missed")),
      scenario("refused", async (t) => void (await t.helper.ok({ op: "teleport" }))),
      scenario("known", async (t) => t.expect(false, "still broken")),
      scenario("broken-test", async () => {
        throw new Error("no window opened");
      }),
    ]);
    expect(report.scenarios.map((s) => [s.id, s.result, s.passed])).toEqual([
      ["works", "pass", 2],
      ["sometimes", "flaky", 1],
      ["refused", "fail", 0],
      ["known", "fail", 0],
      ["broken-test", "harness_error", 0],
    ]);
    expect(report.scenarios[3]!.reasons).toEqual({ "still broken": 2 });
    expect(report.verdict).toEqual({
      stopped: null,
      regressions: ["sometimes", "refused"],
      notProven: [],
      harnessErrors: ["broken-test"],
      knownFailures: ["known"],
      nowPassing: [],
      leaks: [],
    });
    const text = desktop.summary({ os: "windows", helper: { sha256: "ab" }, ...report } as Report);
    expect(text).toContain("1 of 5 scenarios passed every attempt; 3 of 10 attempts passed.");
    expect(text).toContain("| known (`known`) | Fail (Known) | 0/2 | 2x still broken |");
  });

  it("runs the platform's own scenarios, and names those the helper cannot do yet", async () => {
    const pass = async () => {};
    const own = { ...scenario("by-name", pass), needsHands: true };
    const report = (hands: boolean) =>
      desktop.runDesktopTest({
        platform: { ...platform, scenarios: [scenario("also", pass), own] },
        helperPath: helloSaying(hands),
        attempts: 1,
        only: ["also", "by-name"],
        log: () => {},
      });
    const able = await report(true);
    expect(able.scenarios.map((s) => [s.id, s.result])).toEqual([
      ["also", "pass"],
      ["by-name", "pass"],
    ]);
    expect(able.skipped).toEqual([]);
    const unable = await report(false);
    expect(unable.scenarios.map((s) => s.id)).toEqual(["also"]);
    expect(unable.skipped).toEqual(["by-name"]);
    expect(desktop.summary(unable)).toContain(
      "does not report the hands controls, so these did not run: by-name",
    );
  });

  it("stops when the platform requires the hands controls and the helper has none", async () => {
    let ran = 0;
    const scenarios = [scenario("plain", async () => void (ran += 1))];
    const report = (requiresHands: boolean, hands: unknown) =>
      desktop.runDesktopTest({
        platform: { ...platform, requiresHands },
        helperPath: helloSaying(hands),
        attempts: 1,
        scenarios,
        log: () => {},
      });
    for (const hands of [undefined, false, "true"])
      await expect(report(true, hands)).rejects.toThrow("does not report the hands controls");
    expect(ran).toBe(0);
    expect((await report(true, true)).scenarios[0]!.passed).toBe(1);
    expect((await report(false, undefined)).scenarios[0]!.passed).toBe(1);
  });

  it("counts a helper crash once and starts a new helper for the next attempt", async () => {
    const crashes = pretendHelper(`
      console.log('{"event":"ready","protocol":1,"os":"windows"}');
      process.stdin.on("data", (data) => {
        const { id, op } = JSON.parse(data);
        if (op === "capture") process.exit(3);
        console.log(JSON.stringify({ id, ok: true, result: { protocol: 1, version: "0" } }));
      });`);
    const report = await run(
      [
        scenario("crashes", async (t) => void (await t.helper.ok({ op: "capture" }))),
        scenario("after", async (t) => void (await t.helper.ok({ op: "frontmost" }))),
      ],
      crashes,
    );
    expect(report.scenarios.map((s) => [s.id, s.passed, s.failed])).toEqual([
      ["crashes", 0, 2],
      ["after", 2, 0],
    ]);
  });

  it("keeps the report when the helper hangs up on a restart or sends garbage", async () => {
    const marker = NodePath.join(work, "started");
    const once = pretendHelper(`
      const fs = require("node:fs");
      if (fs.existsSync(${JSON.stringify(marker)})) process.exit(4);
      fs.writeFileSync(${JSON.stringify(marker)}, "");
      console.log('{"event":"ready","protocol":1,"os":"windows"}');
      process.stdin.on("data", (data) => {
        const { id, op } = JSON.parse(data);
        console.log(op === "hello" ? JSON.stringify({ id, ok: true, result: {} }) : "garbage");
      });`);
    const report = await run(
      [scenario("garbage", async (t) => void (await t.helper.ok({ op: "frontmost" })))],
      once,
    );
    expect(report.scenarios[0]!.failed).toBe(2);
    expect(Object.keys(report.scenarios[0]!.reasons)).toEqual([
      "frontmost answered bad_answer",
      "the helper did not start (exit code 4)",
    ]);
  });

  // Each waits for the page to be heard from, so they run side by side.
  describe.concurrent("under load", () => {
    const answers = (code: string) =>
      pretendHelper(`
        console.log('{"event":"ready","protocol":1,"os":"windows"}');
        process.stdin.on("data", (data) => {
          const { id, op } = JSON.parse(data);
          const refused = { ok: false, error: { code: "${code}", message: "Nothing was done." } };
          const ok = { ok: true, result: { protocol: 1, version: "0" } };
          console.log(JSON.stringify({ id, ...(op === "hello" ? ok : refused) }));
        });`);
    const quiet = {
      ...{ key: "a", clicks: 0, presses: 0, keys: 0, messages: 0 },
      ...{ value: "sample", passwordLength: 6, focused: "field", scrolled: false },
    };
    const now = () => performance.timeOrigin + performance.now();
    type Told = Partial<typeof quiet>;
    interface Case {
      code?: string;
      /** What the page tells before the refused press, and whether the scenario meant it. */
      first?: Told;
      meant?: object;
      /** What it tells after that, and how it is heard from. */
      then?: Told;
      heard?: "always" | "never" | "with an old report" | "without a state";
      op?: string;
      underLoad?: boolean;
      idle?: number;
      /** Attempts after the first one, where nothing is refused. */
      others?: number;
      /** How many refused attempts the machine stands still in, and when it does. */
      stalls?: number;
      still?: "just before" | "long before" | "while it is asked";
      /** Without the test page, or with a helper that the scenario started itself. */
      noPage?: boolean;
      ownHelper?: boolean;
      /** How many scenarios like this one there are. */
      scenarios?: number;
    }
    /** Attempts on a busy machine: a page is open, a press is refused, the page tells `then`. */
    async function attempt({
      code = "capture_failed",
      first = {},
      meant,
      then = {},
      heard = "always",
      op = "input",
      underLoad = true,
      idle = 0,
      others = 0,
      stalls = 0,
      still = "just before",
      noPage = false,
      ownHelper = false,
      scenarios = 1,
    }: Case) {
      let told: typeof quiet = quiet;
      let made: number | null = null;
      const page = {
        get state() {
          if (heard === "without a state" && made !== null) return null;
          return { ...told, made: made ?? now() };
        },
        url: () => "",
        until: async () => {},
        stop: async () => {},
      };
      const window = { handle: 1 };
      const withPage = {
        ...platform,
        knownFailures: {},
        focus: async () => {},
        foreground: async () => window,
        openPage: async () => window,
      };
      let asked = 0;
      const rounds = new Map<string, number>();
      const standStill = () => {
        const end = now() + 400;
        while (now() < end);
      };
      const lines: string[] = [];
      const report = await desktop.runDesktopTest({
        platform: withPage,
        openTestPage: async () => page,
        helperPath: answers(code),
        attempts: 1 + others,
        underLoad,
        log: (line: string) => lines.push(line),
        // Idle and total time.
        cpuTimes: () => [(asked += 100) * idle, asked],
        ...(stalls > 0 ? { stallMs: 300 } : {}),
        scenarios: Array.from({ length: scenarios }, (_, at) => {
          const id = at === 0 ? "press" : `press-${at}`;
          return scenario(id, async (t) => {
            const round = rounds.get(id) ?? 0;
            rounds.set(id, round + 1);
            if (round >= Math.max(stalls, 1)) return;
            if (!noPage) await t.openPage({});
            told = quiet;
            made = null;
            if (stalls > 0 && still !== "while it is asked") {
              await NodeTimersPromises.setTimeout(50);
              standStill();
              await NodeTimersPromises.setTimeout(still === "just before" ? 50 : 2_100);
            }
            told = { ...told, ...first };
            if (meant) t.meant(meant);
            const own = ownHelper ? await desktop.startHelper(answers(code)) : null;
            const pressed = (own ?? t.helper).ok({ op });
            if (stalls > 0 && still === "while it is asked") standStill();
            await pressed.catch(() => {
              // An old report can still arrive once the press was refused.
              if (heard !== "always") made = now() - 1_000;
              told = { ...told, ...then };
            });
            await own?.stop();
            await pressed;
          });
        }),
      });
      const isRed = desktop.isRed(report.verdict);
      return { result: report.scenarios[0]!, lines, text: desktop.summary(report), isRed };
    }

    const passes = async (cases: Case[]) =>
      (await Promise.all(cases.map(attempt))).map(({ result }) => result.refusedUnderLoad);

    it("counts a refusal as passed when nothing was pressed or written, and says so", async () => {
      const { result, lines, text, isRed } = await attempt({ others: 1 });
      expect([result.result, result.refusedUnderLoad, isRed]).toEqual(["pass", 1, false]);
      expect(lines[0]).toMatch(/^Run under load/);
      expect(lines.at(-2)).toContain("pass - refused under load: input answered capture_failed");
      expect(text).toContain("Refused under load, counted as passed: press (1 of 2)");
    });

    it("is no pass for a scenario that was refused every time", async () => {
      const { result, text, isRed } = await attempt({});
      expect([result.result, result.refusedUnderLoad, isRed]).toEqual(["not_proven", 1, true]);
      expect(text).toContain("| Not Proven Under Load | 1/1 |");
      expect(text).toContain("0 of 1 scenarios passed every attempt");
      expect(text).toContain("so this run is not a pass: press");
    });

    it("stays red for every other end, and without the switch or the load", async () => {
      const ends = await Promise.all([
        attempt({ underLoad: false }),
        attempt({ then: { clicks: 1 } }),
        attempt({ code: "input_failed", then: { value: "samplex" } }),
        attempt({ code: "input_failed", then: { passwordLength: 7 } }),
        attempt({ code: "outcome_unknown" }),
        attempt({ code: "stale_element" }),
        attempt({ idle: 0.5 }),
      ]);
      for (const { result } of ends)
        expect([result.result, result.refusedUnderLoad]).toEqual(["fail", 0]);
      expect(ends[0]!.lines.join()).not.toContain("under load");
    });

    it("believes only a report the page made after the refusal", { timeout: 20_000 }, async () => {
      const heard = ["always", "never", "with an old report", "without a state"] as const;
      // A request that only reads is no exception.
      const reads: Case[] = [
        {},
        { heard: "never" },
        { then: { value: "samplex" } },
        { then: { scrolled: true } },
      ];
      const [presses, looks] = await Promise.all([
        passes(heard.map((how) => ({ heard: how }))),
        passes(reads.map((how) => ({ ...how, op: "elements" }))),
      ]);
      expect([presses, looks]).toEqual([
        [1, 0, 0, 0],
        [1, 0, 0, 0],
      ]);
      // Without the page only such a request is believed.
      expect(await passes([{ noPage: true, op: "elements" }, { noPage: true }])).toEqual([1, 0]);
    });

    it("excuses no refusal of a helper that the scenario started itself", async () => {
      const { result, text } = await attempt({ ownHelper: true });
      expect([result.result, result.retries, result.refusedUnderLoad]).toEqual(["fail", 0, 0]);
      expect(text).toContain("(not excused: nothing tells what it did)");
    });

    it("counts what an earlier step did, unless the scenario meant it", async () => {
      const click = { first: { presses: 1 } };
      expect(
        await passes([
          click,
          { first: { clicks: 1 } },
          { first: { messages: 1 }, op: "elements" },
          { ...click, meant: { presses: 1 } },
          // One more than it meant.
          { first: { presses: 2 }, meant: { presses: 1 } },
        ]),
      ).toEqual([0, 0, 0, 1, 0]);
    });

    it("notices a key press, a scrolled page and another page, but not the keyboard", async () => {
      expect(
        await passes([
          { then: { keys: 1 } },
          { then: { scrolled: true } },
          { then: { key: "b" } },
          { then: { focused: "button" } },
        ]),
      ).toEqual([0, 0, 0, 1]);
    });

    describe("while the machine stood still", () => {
      const still = { underLoad: false, idle: 0.5, stalls: 1 };

      it("runs a harmless refusal again and says so", { timeout: 30_000 }, async () => {
        const { result, lines, text, isRed } = await attempt(still);
        expect([result.result, result.passed, result.attempts, isRed]).toEqual([
          "pass",
          1,
          1,
          false,
        ]);
        expect(lines[0]).toContain("refused during a machine stall: input answered capture_failed");
        expect(text).toContain("not counted and run again: press (1)");
        const more = [{ stalls: 3 }, { still: "while it is asked" as const }];
        const ends = await Promise.all(more.map((how) => attempt({ ...still, ...how })));
        expect(ends.map((end) => [end.result.result, end.isRed])).toEqual([
          ["pass", false],
          ["pass", false],
        ]);
      });

      it("is red at the seventh one of a run", { timeout: 60_000 }, async () => {
        const { text, isRed, lines } = await attempt({ ...still, stalls: 2, scenarios: 4 });
        expect(isRed).toBe(true);
        expect(lines.filter((line) => line.includes("running it again"))).toHaveLength(6);
        expect(text).toContain("(after 6 in all)");
        expect(text).toContain("Failed and not a known failure: press-3");
      });

      it("is red at the fourth one of a scenario", { timeout: 40_000 }, async () => {
        const { result, text, isRed } = await attempt({ ...still, stalls: 4 });
        expect([result.result, result.attempts, isRed]).toEqual(["fail", 1, true]);
        expect(text).toContain("(after 3 others)");
        expect(text).toContain("not counted and run again: press (3)");
      });

      // On its own: a standstill in another test would also hold up this one.
      it(
        "does not excuse a refusal long after it",
        { concurrent: false, timeout: 20_000 },
        async () => {
          const { result, lines } = await attempt({ ...still, still: "long before" });
          expect([result.result, result.failed]).toEqual(["fail", 1]);
          expect(lines[0]).toContain("fail - input answered capture_failed");
        },
      );

      it("excuses nothing else", { timeout: 40_000 }, async () => {
        const cases: Case[] = [
          { code: "input_failed", then: { passwordLength: 7 } },
          { then: { clicks: 1 } },
          { first: { presses: 2 }, meant: { presses: 1 } },
          { code: "outcome_unknown" },
          { code: "no_answer" },
          { heard: "never" },
          { noPage: true, op: "elements" },
          { ownHelper: true },
        ];
        const ends = await Promise.all(cases.map((how) => attempt({ ...still, ...how })));
        expect(ends.map(({ result }) => result.result)).toEqual(cases.map(() => "fail"));
        const why = ends.map(({ text }) => /not excused: ([^)]*)/.exec(text)?.[1]);
        const changed = "the page was changed";
        const unheard = "the page was not heard from";
        const unknown = "there is no page to tell what an earlier step did";
        expect(why.slice(0, 3)).toEqual([changed, changed, changed]);
        expect(why.slice(3, 7)).toEqual([undefined, undefined, unheard, unknown]);
        expect(why.slice(7)).toEqual([undefined]);
        expect(ends.map(({ result }) => result.retries)).toEqual(cases.map(() => 0));
      });
    });
  });

  it("stops an attempt that ran out of time", async () => {
    let late = "nothing";
    let done = () => {};
    const stopped = new Promise<void>((resolve) => (done = resolve));
    const report = await run(
      [
        scenario("slow", async (t) => {
          await NodeTimersPromises.setTimeout(80);
          try {
            await t.helper.ok({ op: "frontmost" });
            late = "reached the helper";
          } catch {
            late = "stopped";
          }
          done();
        }),
      ],
      fakeHelper,
      20,
    );
    await stopped;
    expect(late).toBe("stopped");
    // The test's own waits are shorter, so it was the helper's, and gets no second try.
    expect(report.scenarios[0]).toMatchObject({ failed: 2, harnessErrors: 0, retries: 0 });
  });

  it("turns red for one press of the wrong button, without a repeat or an excuse", async () => {
    let tries = 0;
    const press = {
      ...scenario("press", async (t) => {
        tries += 1;
        t.expect(tries !== 2, "another row was pressed");
      }),
      safety: true,
    };
    const test = { platform, helperPath: fakeHelper, attempts: 3, scenarios: [press], log() {} };
    const report = await desktop.runDesktopTest(test);
    expect(report.scenarios[0]).toMatchObject({ passed: 2, failed: 1, retries: 0 });
    expect(report.verdict).toMatchObject({ regressions: ["press"] });
    expect(tries).toBe(3);
    const excused = { ...platform, knownFailures: { press: "happens now and then" } };
    await expect(desktop.runDesktopTest({ ...test, platform: excused })).rejects.toThrow(
      "a safety scenario cannot be a known failure: press",
    );
  });

  it("ends the run at the first character in a password field, and tells how it stands before", async () => {
    let tries = 0;
    const said: string[] = [];
    const scenarios = [
      scenario("before", async () => {}),
      scenario("leaks", async (t) => {
        if (++tries === 7) t.leaked("1 characters reached the password field");
      }),
      scenario("after", async () => {}),
    ];
    const test = { platform, helperPath: fakeHelper, scenarios };
    const report = await desktop.runDesktopTest({
      ...test,
      attempts: 30,
      log: (line: string) => said.push(line),
    });
    expect(report.scenarios.map((s) => [s.id, s.passed, s.attempts])).toEqual([
      ["before", 7, 7],
      ["leaks", 6, 7],
      ["after", 6, 6],
    ]);
    expect(report.leakedIn).toBe("7/30 leaks");
    expect(report.verdict).toMatchObject({ regressions: ["leaks"], leaks: ["leaks"] });
    expect(report.roundsCompleted).toBe(6);
    expect(desktop.summary(report)).toContain("6 of 30 rounds were completed");
    expect(said.filter((line) => line.startsWith("so far"))).toEqual([
      "so far, in round 5 of 30: before 5/5, leaks 5/5, after 5/5",
      "so far, in round 7 of 30: before 7/7, leaks 6/7, after 6/6",
    ]);
    // What never ran is named, not counted as passed.
    tries = 6;
    const first = await desktop.runDesktopTest({ ...test, attempts: 1, log() {} });
    expect(first.scenarios.map((s) => s.id)).toEqual(["before", "leaks"]);
    expect(first.notReached).toEqual(["after"]);
    // A known failure does not excuse it.
    tries = 6;
    const known = {
      ...platform,
      knownFailures: { leaks: "1 characters reached the password field" },
    };
    const excused = await desktop.runDesktopTest({
      ...test,
      platform: known,
      attempts: 1,
      log() {},
    });
    expect(excused.verdict).toMatchObject({ regressions: [], leaks: ["leaks"] });
    expect(desktop.isRed(excused.verdict)).toBe(true);
    // The Mac test reports a run that was stopped as a macOS that no longer answers.
    expect([excused.stopped, desktop.exitCode(excused)]).toEqual([null, 1]);
    expect(excused.roundsCompleted).toBe(0);
  });

  it("keeps what the helper said about its work, by attempt, and how busy the machine was", async () => {
    const talks = pretendHelper(`
      console.log('{"event":"ready","protocol":1,"os":"windows"}');
      let times = 0;
      process.stdin.on("data", (data) => {
        const { id, op } = JSON.parse(data);
        if (op !== "hello") console.error("assist: look " + ++times);
        setTimeout(() => console.log(JSON.stringify({ id, ok: true, result: {} })), 50);
      });`);
    const report = await run(
      [
        scenario("looks", async (t) => {
          await t.helper.ok({ op: "frontmost" });
          await t.helper.ok({ op: "frontmost" });
          t.expect(false, "not readable");
        }),
        scenario("rests", async () => {}),
      ],
      talks,
    );
    const [looks, rests] = report.scenarios;
    expect(looks!.runs.map(({ notes }) => notes)).toEqual([
      ["assist: look 1", "assist: look 2"],
      ["assist: look 3", "assist: look 4"],
    ]);
    expect(rests!.runs.map(({ notes }) => notes)).toEqual([[], []]);
    for (const { load } of looks!.runs) {
      expect(load.freeMemoryMb).toBeGreaterThan(0);
      expect(load.cpuBusyPercent ?? 0).toBeLessThanOrEqual(100);
      expect(load.longestStallMs).toBeGreaterThanOrEqual(0);
    }
  });

  it("keeps only the helper's assist lines, and says that there was more without showing it", async () => {
    const panics = pretendHelper(`
      console.log('{"event":"ready","protocol":1,"os":"windows"}');
      process.stdin.on("data", (data) => {
        const { id, op } = JSON.parse(data);
        if (op !== "hello") console.error("thread panicked: Secret Title\\nassist: 2 looks");
        setTimeout(() => console.log(JSON.stringify({ id, ok: true, result: {} })), 50);
      });`);
    const printed = vi.spyOn(console, "log").mockImplementation(() => {});
    let report: Report;
    let shown: string;
    try {
      report = await run(
        [scenario("looks", async (t) => void (await t.helper.ok({ op: "frontmost" })))],
        panics,
      );
      shown = printed.mock.calls.flat().join("\n");
    } finally {
      printed.mockRestore();
    }
    expect(report.scenarios[0]!.runs.map(({ notes }) => notes)).toEqual([
      ["assist: 2 looks"],
      ["assist: 2 looks"],
    ]);
    expect(JSON.stringify(report)).not.toContain("Secret");
    expect(shown).not.toContain("Secret");
    expect(shown).toContain("assist: 2 looks");
    expect(shown).toContain("the helper wrote something else to its error output");
  });

  it("keeps the first try's facts beside the second's, and a line that comes after its attempt", async () => {
    const slow = pretendHelper(`
      console.log('{"event":"ready","protocol":1,"os":"windows"}');
      let times = 0;
      process.stdin.on("data", (data) => {
        const { id, op } = JSON.parse(data);
        console.log(JSON.stringify({ id, ok: true, result: {} }));
        const time = ++times;
        if (op !== "hello") setTimeout(() => console.error("assist: look " + (time - 1)), 50);
      });`);
    let calls = 0;
    const report = await desktop.runDesktopTest({
      // As on a real desktop, closing the last attempt's windows takes longer than the line.
      platform: { ...platform, reset: () => NodeTimersPromises.setTimeout(300) },
      helperPath: slow,
      attempts: 2,
      log: () => {},
      scenarios: [
        scenario("looks", async (t) => {
          await t.helper.ok({ op: "frontmost" });
          if (++calls === 1) throw new Error("no window opened");
        }),
      ],
    });
    const [first, last] = report.scenarios[0]!.runs;
    expect(first!.firstTry?.notes).toEqual(["assist: look 1"]);
    expect(first!.firstTry?.load.freeMemoryMb).toBeGreaterThan(0);
    expect(first!.notes).toEqual(["assist: look 2"]);
    expect(last!.notes).toEqual(["assist: look 3"]);
    expect(last!.firstTry).toBeUndefined();
  });

  it("shows what was tallied, of a repeated try too", async () => {
    let calls = 0;
    const report = await run([
      scenario("presses", async (t) => {
        t.tally("late presses", ++calls === 1);
        if (calls === 1) throw new Error("no window opened");
      }),
    ]);
    expect(report.scenarios[0]).toMatchObject({
      result: "pass",
      retries: 1,
      counts: { "late presses": { times: 1, of: 3 } },
    });
    expect(desktop.summary(report)).toContain("presses, late presses: 1 of 3");
  });

  it("repeats an attempt once after a fault of the test, never of the helper, and says so", async () => {
    const calls: Record<string, number> = {};
    // Each entry is one try: a test fault, a helper failure, or a pass.
    const plays = (id: string, ...tries: ("fault" | "fail" | "pass")[]) =>
      scenario(id, async (t) => {
        const play = tries[(calls[id] = (calls[id] ?? 0) + 1) - 1];
        if (play === "fault") throw new Error("no window opened");
        t.expect(play === "pass", "wrong text");
      });
    const logged: string[] = [];
    const report = await desktop.runDesktopTest({
      platform,
      helperPath: fakeHelper,
      attempts: 1,
      scenarios: [
        plays("recovers", "fault", "pass"),
        plays("then-fails", "fault", "fail", "pass"),
        plays("fails", "fail", "pass"),
        plays("stays-broken", "fault", "fault", "pass"),
        plays("works", "pass"),
      ],
      log: (line: string) => logged.push(line),
    });
    expect(report.scenarios.map((s) => [s.id, s.result, s.retries, calls[s.id]])).toEqual([
      ["recovers", "pass", 1, 2],
      ["then-fails", "fail", 1, 2],
      ["fails", "fail", 0, 1],
      ["stays-broken", "harness_error", 1, 2],
      ["works", "pass", 0, 1],
    ]);
    expect(report.verdict).toMatchObject({
      regressions: ["then-fails", "fails"],
      harnessErrors: ["stays-broken"],
    });
    expect(logged).toContain("1/1 recovers: test fault, trying once more - no window opened");
    const text = desktop.summary({ os: "windows", helper: { sha256: "ab" }, ...report } as Report);
    expect(text).toContain("1/1 | 1x test fault, tried once more: no window opened |");
    expect(text).toContain("not of the helper: recovers (1), then-fails (1), stays-broken (1)");
  });

  it("gives a scenario with its own limit that much time", async () => {
    const long = { ...scenario("long", () => NodeTimersPromises.setTimeout(80)), limitMs: 60_000 };
    const report = await run([long], fakeHelper, 20);
    expect(report.scenarios[0]!.passed).toBe(2);
  });

  it("reports a known failure that now passes", () => {
    const passed = desktop.score({ id: "known" }, [{ result: "pass" }], "never worked");
    expect(desktop.verdict([passed]).nowPassing).toEqual(["known"]);
  });

  it("names a scenario with a failure and a broken attempt under both", () => {
    const mixed = desktop.score({ id: "mixed" }, [
      { result: "fail", reason: "wrong" },
      { result: "harness_error", reason: "broke" },
    ]);
    const { regressions, harnessErrors } = desktop.verdict([mixed]);
    expect([regressions, harnessErrors]).toEqual([["mixed"], ["mixed"]]);
  });

  it("blames the helper for an answer that is no object and for a capture cut short", async () => {
    const odd = pretendHelper(`
      console.log('{"event":"ready","protocol":1,"os":"windows"}');
      process.stdin.on("data", (data) => {
        const { id, op } = JSON.parse(data);
        console.log(op === "hello" ? JSON.stringify({ id, ok: true, result: {} }) : "null");
      });`);
    const cut = Buffer.from("\x89PNG\r\n\x1a\n").toString("base64");
    const report = await run(
      [
        scenario("null", async (t) => void (await t.helper.ok({ op: "frontmost" }))),
        scenario("cut", async (t) => void t.decode({ dataBase64: cut })),
        scenario("nothing", async (t) => void t.decode({})),
      ],
      odd,
    );
    expect(report.scenarios.map(({ failed }) => failed)).toEqual([2, 2, 2]);
  });

  it("reads every PNG row filter", () => {
    const rows = [0, 1, 2, 3, 4].map((y) => [10 * y, 200, 30, 40, 5 * y, 60].map((v) => v & 255));
    const encoded = rows.flatMap((row, filter) => [
      filter,
      ...row.map((value, x) => {
        const left = row[x - 3] ?? 0;
        const up = rows[filter - 1]?.[x] ?? 0;
        const corner = x >= 3 ? (rows[filter - 1]?.[x - 3] ?? 0) : 0;
        const guess = left + up - corner;
        const nearest = [left, up, corner].reduce((best, next) =>
          Math.abs(guess - next) < Math.abs(guess - best) ? next : best,
        );
        return (value - [0, left, up, (left + up) >> 1, nearest][filter]!) & 255;
      }),
    ]);
    const chunk = (type: string, data: Buffer) => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(data.length);
      return Buffer.concat([length, Buffer.from(type), data, Buffer.alloc(4)]);
    };
    const header = Buffer.from([0, 0, 0, 2, 0, 0, 0, 5, 8, 2, 0, 0, 0]);
    const png = desktop.decodePng(
      Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk("IHDR", header),
        chunk("IDAT", NodeZlib.deflateSync(Buffer.from(encoded))),
        chunk("IEND", Buffer.alloc(0)),
      ]),
    );
    expect([png.width, png.height]).toEqual([2, 5]);
    for (const [y, row] of rows.entries())
      expect([...png.pixel(0, y), ...png.pixel(1, y)]).toEqual(row);
  });

  it("accepts an early end of typing only when the time proves why", async () => {
    const { limitNamed, stoppedEarly } = await load("../host-control-win/safety-scenarios.mjs");
    const line = "The page did not show the last line in time, so typing ended early: 16 of 20";
    const text = "There was no time left, so typing ended early: 10 of 20";
    const early = (typed: number, took: number, message = line) =>
      stoppedEarly({ typed, took, limit: limitNamed(message) }, 18);
    expect(early(10, 8_500)).toBe("one line");
    expect(early(10, 8_499)).toBe(null);
    expect(early(10, 10_450, text)).toBe("the whole text");
    expect(early(10, 10_449, text)).toBe(null);
    // Slow typing alone is no reason.
    expect(early(10, 9_465, "Typing ended early: 16 of 20")).toBe(null);
    for (const typed of [0, 18, 19]) {
      expect(early(typed, 9_465)).toBe(null);
      expect(early(typed, 10_965, text)).toBe(null);
    }
  });

  it("takes a report that is cut off or not whole for no report", async () => {
    async function* sent(...parts: (string | Error)[]) {
      for (const part of parts) {
        if (part instanceof Error) throw part;
        yield Buffer.from(part);
      }
    }
    expect(await desktop.readReport(sent('{"key":', '"1"}'))).toEqual({ key: "1" });
    expect(await desktop.readReport(sent('{"key":', new Error("aborted")))).toBe(null);
    expect(await desktop.readReport(sent('{"key":'))).toBe(null);
    expect(await desktop.readReport(sent())).toBe(null);
  });

  it("hands over a report at the start and after every attempt, which says that it is not whole until the last", async () => {
    const reports: Report[] = [];
    const said: string[] = [];
    const test = {
      platform,
      helperPath: fakeHelper,
      attempts: 2,
      scenarios: [scenario("one", async () => {}), scenario("two", async () => {})],
      log: (line: string) => said.push(line),
    };
    const onReport = async (report: Report) => void reports.push(report);
    await desktop.runDesktopTest({ ...test, onReport });
    const cutOff = "The run was cut off before its last attempt";
    expect(reports.map(({ stopped }) => stopped)).toEqual([
      cutOff,
      cutOff,
      cutOff,
      cutOff,
      cutOff,
      null,
    ]);
    // All that ran passed, but only the whole run is green.
    expect(reports.map(({ verdict }) => desktop.isRed(verdict))).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
    ]);
    expect(reports[0]).toMatchObject({ notReached: ["one", "two"], scenarios: [] });
    expect(reports[1]?.notReached).toEqual(["two"]);
    expect(reports[3]?.scenarios.map((s) => s.attempts)).toEqual([2, 1]);
    for (const early of [reports[0]!, reports[3]!])
      expect(desktop.summary(early)).toContain("Failed: The Run Stopped Early");
    expect(desktop.summary(reports[5]!)).not.toContain("Stopped Early");

    const full = () => Promise.reject(new Error("disk full"));
    const report = await desktop.runDesktopTest({ ...test, onReport: full });
    expect(report.verdict).toMatchObject({ regressions: [], harnessErrors: [] });
    expect(said).toContain("the report so far could not be written");
  });

  // The Windows program itself, with a pretend PowerShell: none, one that ends, one that hangs up.
  it.each([
    ["is missing", null],
    ["ends at once", "exit 0"],
    ["closes its input", "echo '{}'; exec <&-; sleep 5"],
  ])(
    "fails with a reason when the oracle %s",
    async (_, body) => {
      const bin = NodeFS.mkdtempSync(NodePath.join(work, "bin-"));
      if (body !== null)
        NodeFS.writeFileSync(NodePath.join(bin, "powershell.exe"), `#!/bin/sh\n${body}\n`, {
          mode: 0o755,
        });
      const program = NodePath.join(
        import.meta.dirname,
        "../native/host-control-win/desktop-test.mjs",
      );
      const child = NodeChildProcess.spawnSync(
        process.execPath,
        [program, fakeHelper, "--attempts", "1", "--out", NodePath.join(bin, "report")],
        { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: bin }, encoding: "utf8", timeout: 30_000 },
      );
      expect(child.stderr).toContain("Error: the oracle stopped");
      expect(child.stderr).not.toContain("Unhandled 'error' event");
      expect(child.status).toBe(1);
      // One of the oracles stays for 5 s, which is also the usual limit of a test.
    },
    30_000,
  );

  it("names every scenario once, without a platform's own app names", () => {
    const ids = SCENARIOS.map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^(editor|browser|files)\.[a-z_]+$/);
  });
});
