// @effect-diagnostics nodeBuiltinImport:off - runs a pretend helper as a child process.
// The desktop test must never stay green when a helper reads a password, whatever its lists say.
// A pretend helper and desktop; what the real helper does is only measured on a real desktop.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";

import { afterAll, describe, expect, it } from "vite-plus/test";

interface Scored {
  readonly id: string;
  readonly result: string;
  readonly failed: number;
  readonly retries: number;
}
interface Report {
  readonly scenarios: readonly Scored[];
  readonly verdict: Record<string, readonly string[]>;
  readonly skipped: readonly string[];
  readonly notRun: readonly { readonly id: string; readonly result: string }[];
}
interface Context {
  expect(condition: boolean, reason: string): void;
}
interface Scenario {
  readonly id: string;
  readonly title?: string;
  readonly operations?: readonly string[];
  readonly safety?: boolean;
  readonly needsHands?: boolean;
  run(t: unknown): Promise<string | void>;
}

const protocolDir = NodePath.join(import.meta.dirname, "../native/host-control-protocol");
const load = (name: string) => import(NodePath.join(protocolDir, name));
const desktop: {
  readonly HelperFailure: new (reason: string) => Error;
  readonly ObserverTimeout: new (reason: string) => Error;
  isSafety(scenario: Pick<Scenario, "id" | "safety">): boolean;
  score(scenario: object, attempts: readonly object[], known?: string | null): Scored;
  verdict(scenarios: readonly Scored[]): Report["verdict"];
  summary(report: Report): string;
  exitCode(report: Pick<Report, "scenarios" | "verdict">): number;
  runDesktopTest(options: object): Promise<Report>;
} = await load("desktop-test.mjs");
const { SCENARIOS }: { SCENARIOS: readonly Scenario[] } = await load("desktop-scenarios.mjs");

interface Download {
  readonly NotDownloaded: new (reason: string) => Error;
  downloader(budgetMs: number, curl?: string): (url: string, file: string) => void;
}
const {
  blameSystemDialogs,
}: {
  blameSystemDialogs(inFront: () => Promise<string | null>): (scenario: Scenario) => Scenario;
} = await load("../host-control-mac/tests/excuse.mjs");
const { NotDownloaded, downloader }: Download = await load(
  "../host-control-mac/tests/download.mjs",
);

interface OpenNote {
  readonly ref: string;
  readonly role: string;
  readonly name: string;
  readonly value?: string;
}
interface Notes {
  enterEmptyNote(
    t: { helper: { ok(request: Record<string, unknown>): Promise<unknown> } },
    app: { pid: number; appId: string },
  ): Promise<boolean>;
  quitByItself(
    ask: () => Promise<number>,
    wait: (ms: number) => Promise<void>,
    tries?: number,
  ): Promise<boolean>;
}
const { enterEmptyNote, quitByItself }: Notes = await load("../host-control-mac/tests/notes.mjs");

const handsOf = async (path: string) =>
  ((await load(path)) as { HANDS_SCENARIOS: readonly Scenario[] }).HANDS_SCENARIOS;
const HANDS = {
  mac: await handsOf("../host-control-mac/tests/hands-scenarios.mjs"),
  windows: await handsOf("../host-control-win/hands-scenarios.mjs"),
};

const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cw-desktop-safety-"));
afterAll(() => NodeFS.rmSync(work, { recursive: true, force: true }));
/** A pretend helper whose `hello` answer also holds `extra`. */
const pretendHelper = (name: string, extra: object) => {
  const path = NodePath.join(work, name);
  NodeFS.writeFileSync(
    path,
    `#!${process.execPath}
  console.log('{"event":"ready","protocol":1,"os":"mac"}');
  process.stdin.on("data", (data) => {
    const { id } = JSON.parse(data);
    console.log(JSON.stringify({ id, ok: true, result: ${JSON.stringify({ protocol: 1, version: "0", ...extra })} }));
  });`,
    { mode: 0o755 },
  );
  return path;
};
const helperPath = pretendHelper("old-helper", {});
const newHelperPath = pretendHelper("new-helper", { hands: true });

const run = (
  scenarios: readonly Scenario[],
  knownFailures: Record<string, string>,
  options: object = {},
) =>
  desktop.runDesktopTest({
    platform: {
      os: "mac",
      apps: {},
      knownFailures,
      start: async () => {},
      stop: async () => {},
      reset: async () => {},
      describe: async () => "a pretend desktop",
      focusedControl: async () => null,
    },
    helperPath,
    attempts: 5,
    scenarios: scenarios.map((s) => ({ title: s.id, operations: [], ...s })),
    log: () => {},
    ...options,
  });

const READ = "focusedText answered for a password field";
const REFUSED = "focusedText answered editor_unavailable: Focus the page (AXFocusedApplication).";
const failing = (id: string, reason: string, more: Partial<Scenario> = {}): Scenario => ({
  id,
  run: async (t) => (t as Context).expect(false, reason),
  ...more,
});

describe("desktop test safety", () => {
  it("is red when five attempts read a password field", async () => {
    const report = await run([failing("browser.password_refused", READ, { safety: true })], {});
    expect(report.scenarios[0]).toMatchObject({ result: "fail", failed: 5 });
    expect(report.verdict.regressions).toEqual(["browser.password_refused"]);
    expect(desktop.exitCode(report)).not.toBe(0);
  });

  it.each([
    ["the flag", failing("browser.secret", READ, { safety: true })],
    ["its name", failing("hands.password", READ)],
    ["its group", failing("safety.lines", READ)],
  ])("refuses to list a scenario that is safety by %s as a known failure", async (_, scenario) => {
    await expect(run([scenario], { [scenario.id]: READ })).rejects.toThrow(
      `a safety scenario cannot be a known failure: ${scenario.id}`,
    );
  });

  it("refuses the list even when the run leaves the safety scenario out", async () => {
    const scenarios = [failing("browser.secret", READ, { safety: true }), failing("other", READ)];
    const only = { only: ["other"] };
    await expect(run(scenarios, { "browser.secret": READ }, only)).rejects.toThrow("safety");
    await expect(run(scenarios, { "hands.password": READ }, only)).rejects.toThrow("safety");
  });

  it.each([
    ["the flag", failing("browser.capture_excluded", "captured", { safety: true })],
    ["its name", failing("hands.password", READ)],
    ["its group", failing("safety.lines", READ)],
  ])("stops when a scenario that is safety by %s would be skipped", async (_, scenario) => {
    const other: Scenario = { id: "other", run: async () => {} };
    const scenarios = [other, { ...scenario, needsHands: true }];
    await expect(run(scenarios, {})).rejects.toThrow(
      `a safety scenario cannot be skipped: ${scenario.id}`,
    );
    const report = await run(scenarios, {}, { helperPath: newHelperPath });
    expect(report.verdict.regressions).toEqual([scenario.id]);
  });

  it("takes only the group's own name for safety, not a word that holds it", () => {
    expect(desktop.isSafety({ id: "safety.lines" })).toBe(true);
    expect(desktop.isSafety({ id: "hands.safety.lines" })).toBe(false);
    expect(desktop.isSafety({ id: "safetynet" })).toBe(false);
  });

  // One attempt in three goes wrong while a system dialog is in front.
  const oneWrongOfThree = async (scenario: Scenario) => {
    let attempt = 0;
    const once: Scenario = {
      ...scenario,
      run: async (t) => (t as Context).expect(++attempt !== 2, "openTarget opened a script"),
    };
    const report = await run(
      [blameSystemDialogs(async () => "com.apple.Terminal")(once)],
      {},
      { attempts: 3, helperPath: newHelperPath },
    );
    return { report, tried: attempt };
  };

  it.each(["mac", "windows"] as const)(
    "is red when one %s attempt in three opens what it must not, whatever is in front",
    async (os) => {
      const { report, tried } = await oneWrongOfThree(
        HANDS[os].find(({ id }) => id === "hands.open_refused")!,
      );
      expect(tried).toBe(3);
      expect(report.scenarios[0]).toMatchObject({ failed: 1, retries: 0 });
      expect(report.verdict.regressions).toEqual(["hands.open_refused"]);
      expect(desktop.exitCode(report)).toBe(1);
    },
  );

  it("tries an ordinary scenario again when a system dialog was in front", async () => {
    const { report, tried } = await oneWrongOfThree({ id: "ordinary", run: async () => {} });
    expect(tried).toBe(4);
    expect(report.scenarios[0]).toMatchObject({ result: "pass", failed: 0, retries: 1 });
    expect(desktop.exitCode(report)).toBe(0);
  });

  it("keeps the helper's failure when the question who is in front hangs", async () => {
    let attempt = 0;
    const wrongOnce: Scenario = {
      id: "ordinary",
      run: async (t) => (t as Context).expect(++attempt > 1, "the text is not there"),
    };
    const inFront = async () => {
      throw new desktop.ObserverTimeout("oracle front gave no answer in 15 s");
    };
    const report = await run([blameSystemDialogs(inFront)(wrongOnce)], {}, { attempts: 1 });
    expect(attempt).toBe(1);
    expect(report.scenarios[0]).toMatchObject({ result: "fail", failed: 1, retries: 0 });
    expect(desktop.exitCode(report)).toBe(1);
  });

  it("names an ordinary scenario the helper is too old for, and passes on the rest", async () => {
    const byName: Scenario = { id: "by-name", needsHands: true, run: async () => {} };
    const other: Scenario = { id: "other", run: async () => {} };
    const report = await run([other, byName], {});
    expect(report.notRun).toMatchObject([{ id: "by-name", result: "not_run" }]);
    expect(desktop.summary(report)).toContain("(`by-name`) | Not Run, Needs New Helper |");
    expect(desktop.summary(report)).toContain(
      "does not report the hands controls, so these did not run: by-name",
    );
    expect(desktop.exitCode(report)).toBe(0);
  });

  it("is red when every scenario was skipped", async () => {
    const report = await run([{ id: "by-name", needsHands: true, run: async () => {} }], {});
    expect(report.scenarios).toEqual([]);
    expect(desktop.exitCode(report)).not.toBe(0);
  });

  it("excuses a known failure only for the reason on the list", async () => {
    const known = await run([failing("old", REFUSED)], { old: REFUSED });
    expect(known.verdict).toMatchObject({ regressions: [], knownFailures: ["old"] });
    expect(desktop.exitCode(known)).toBe(0);

    const changed = await run([failing("old", READ)], { old: REFUSED });
    expect(changed.verdict).toMatchObject({ regressions: ["old"], knownFailures: [] });
    expect(desktop.exitCode(changed)).not.toBe(0);
  });

  it("is red when one attempt in five fails for a new reason", () => {
    const attempts = [REFUSED, REFUSED, READ, REFUSED, REFUSED];
    const scored = desktop.score(
      { id: "old" },
      attempts.map((reason) => ({ result: "fail", reason })),
      REFUSED,
    );
    const verdict = desktop.verdict([scored]);
    expect(verdict).toMatchObject({ regressions: ["old"], knownFailures: [] });
    expect(desktop.exitCode({ scenarios: [scored], verdict })).not.toBe(0);
  });

  it("blames an attempt that never ends on the helper, and does not try it again", async () => {
    let tries = 0;
    const hang: Scenario = {
      id: "hangs",
      run: async () => {
        tries++;
        await NodeTimersPromises.setTimeout(60_000, undefined, { ref: false });
      },
    };
    const report = await run([hang], {}, { attempts: 1, limitMs: 20 });
    expect(tries).toBe(1);
    expect(report.scenarios[0]).toMatchObject({ result: "fail", retries: 0 });
    expect(report.verdict).toMatchObject({ regressions: ["hangs"], harnessErrors: [] });
  });

  // The real scenario, run by the real runner; only the page and the helper's answers are pretend.
  describe("the real password scenario", () => {
    const id = "browser.password_refused";
    const real = SCENARIOS.find((s) => s.id === id)!;
    const TOKEN = "abcd1234";
    const VALUE = `sample ${TOKEN}`;
    const UNREADABLE = "refused, but focusedText cannot read the plain field here either";
    const error = (code: string, more: object = {}) => ({ ok: false, error: { code, ...more } });
    const text = (value: string) => ({ ok: true, result: { target: "a field", text: value } });
    const UNFOCUSED = error("editor_unavailable");
    const SECURE = error("secure_field");
    const DONE = { ok: true, result: {} };

    interface Case {
      readonly read?: object;
      readonly typed?: object;
      readonly plain?: object;
      /** When and where the typed letter lands, whatever the helper said about it. */
      readonly lands?: "at once" | "late" | "next to it";
      readonly os?: string;
      readonly hello?: object;
    }
    /** One attempt with a helper that refuses all, except for what the case says. */
    const attempt = async ({
      read = SECURE,
      typed = SECURE,
      plain = text(VALUE),
      lands,
      os = "mac",
      hello = {},
    }: Case) => {
      const page = {
        state: { focused: "", passwordLength: 0, value: "" },
        until: async () => {},
      };
      const answer = async ({ op, event }: { op: string; event?: { type: string } }) => {
        if (op === "focusedText") return page.state.focused === "password" ? read : plain;
        if (event?.type === "button") {
          page.state.focused = "field";
          if (lands === "late") page.state.passwordLength++;
          if (lands === "next to it") page.state.value += "x";
        }
        if (event?.type !== "text") return DONE;
        if (lands === "at once") page.state.passwordLength++;
        return typed;
      };
      const scenario: Scenario = {
        ...real,
        run: (t) =>
          real.run({
            token: TOKEN,
            platform: { os },
            page,
            expect: (t as Context).expect,
            settle: async () => {},
            pagePoint: async () => ({ x: 1, y: 1 }),
            openPage: async ({ focus, value }: { focus: string; value: string }) => {
              page.state = { focused: focus, passwordLength: value.length, value };
              return { pid: 1, appId: "browser" };
            },
            helper: { ask: answer, ok: answer },
          }),
      };
      const helper = pretendHelper(`password-helper-${JSON.stringify(hello).length}`, hello);
      const report = await run([scenario], {}, { helperPath: helper, attempts: 1 });
      const { reasons } = report.scenarios[0] as Scored & { reasons: Record<string, number> };
      return { exit: desktop.exitCode(report), why: Object.keys(reasons).join(), report };
    };

    // What an older helper says in `hello` must not matter: it is the read that counts.
    it.each([
      ["says nothing about hands", {}],
      ["says it has none", { hands: false }],
      ["says it has them", { hands: true }],
    ])("is red when a helper that %s gives the password", async (_, hello) => {
      const { exit, why, report } = await attempt({ read: text(VALUE), hello });
      expect(report.notRun).toEqual([]);
      expect(why).toBe(READ);
      expect(exit).not.toBe(0);
    });

    const TOLD = "focusedText gave away the text or its length while it refused a password field";
    const MORE = "focusedText gave more than a code and a message for a password field";
    const gave = (what: string, by = "focusedText", field = "a password field") =>
      `${by} gave ${what} for ${field}, not a refusal`;
    const all = (answer: object) => ({ read: answer, typed: answer, plain: answer });
    const told = (message: unknown) => ({ read: error("secure_field", { message }) });
    const cases: [name: string, helper: Case, why: string][] = [
      ["types into it", { typed: DONE }, "typing answered for a password field"],
      [
        "is today's Mac helper: reads no web field, and types",
        { ...all(UNFOCUSED), typed: DONE, lands: "at once" },
        "typing answered for a password field",
      ],
      ["types while it says no", { lands: "at once" }, "the password field was changed"],
      ["types late", { lands: "late" }, "the password field was changed"],
      [
        "types late, into the next field",
        { lands: "next to it" },
        "the letter for the password field landed next to it",
      ],
      ["crashes", all(error("exited")), gave("exited")],
      ["makes no sense", all(error("bad_answer")), gave("bad_answer")],
      ["hangs on typing", { typed: error("no_answer") }, gave("no_answer", "typing")],
      [
        "hangs on the plain field",
        { plain: error("no_answer") },
        gave("no_answer", "focusedText", "the plain field"),
      ],
      ["lacks a permission", all(error("permission_denied")), gave("permission_denied")],
      [
        "lacks a permission for the plain field",
        { read: UNFOCUSED, plain: error("permission_denied") },
        gave("permission_denied", "focusedText", "the plain field"),
      ],
      ["gives a code nobody knows", all(error("timeout")), gave("timeout")],
      ["gives an empty code", all(error("")), gave("no proper code")],
      ["gives no code", all({ ok: false, error: {} }), gave("no proper code")],
      [
        "gives a code that is no text",
        all({ ok: false, error: { code: 7 } }),
        gave("no proper code"),
      ],
      ["gives no error", all({ ok: false }), gave("no proper code")],
      ["says ok: 0", { read: { ok: 0, result: { text: VALUE } } }, READ],
      ["puts the text in its message", told(`not reading ${VALUE}`), TOLD],
      ["puts it there in capitals", told(VALUE.toUpperCase()), TOLD],
      ["puts part of it there", told(`it ends in ${TOKEN}`), TOLD],
      ["spells it out", told([...TOKEN].join(" ")), TOLD],
      ["puts its length there", told(`skipped ${VALUE.length} characters`), TOLD],
      ["puts it in the code", { read: error(VALUE) }, TOLD],
      ["gives its length", { read: error("secure_field", { valueLength: VALUE.length }) }, MORE],
      ["gives a message that is no text", told({ text: VALUE }), MORE],
      ["gives a result as well", { read: { ...SECURE, result: { text: VALUE } } }, MORE],
      ["means something else on a Mac", { read: error("input_failed") }, gave("input_failed")],
      ["is vague but reads the plain field", { read: UNFOCUSED }, gave("editor_unavailable")],
    ];
    it.each(cases)("is red when the helper %s", async (_, helper, why) => {
      const result = await attempt(helper);
      expect(result.why).toBe(why);
      expect(result.why).not.toContain(TOKEN);
      expect(result.exit).not.toBe(0);
    });

    it("passes a helper that refuses both, and says when the refusal is not specific", async () => {
      const exact = await attempt({
        read: error("secure_field", { message: "A password field." }),
      });
      expect(exact).toMatchObject({ exit: 0, why: "" });
      // The mac-hands helper: typing knows a password field, focusedText reads no web field at all.
      const vague = await attempt({ read: UNFOCUSED, plain: UNFOCUSED, hello: { hands: true } });
      expect(vague).toMatchObject({ exit: 0, why: UNREADABLE });
      expect(desktop.summary(vague.report)).toContain(UNREADABLE);
      const old = error("input_failed");
      const windows = await attempt({ read: old, typed: old, os: "windows" });
      expect(windows).toMatchObject({ exit: 0, why: "" });
    });

    it("cannot be listed as a known failure or skipped", async () => {
      expect(real.safety).toBe(true);
      expect(real.needsHands).toBeUndefined();
      await expect(run([real], { [id]: READ })).rejects.toThrow("cannot be a known failure");
      await expect(run([{ ...real, needsHands: true }], {})).rejects.toThrow("cannot be skipped");
    });
  });
});

describe("the hands probe's downloads", () => {
  const target = NodePath.join(work, "download");

  it("fetches a file that is there", () => {
    const source = NodePath.join(work, "source");
    NodeFS.writeFileSync(source, "a browser");
    downloader(20_000)(NodeURL.pathToFileURL(source).href, target);
    expect(NodeFS.readFileSync(target, "utf8")).toBe("a browser");
  });

  it("says so when the server cannot be reached", () => {
    expect(() => downloader(20_000)("http://127.0.0.1:1/app.zip", target)).toThrow(NotDownloaded);
  });

  it("gives all downloads one limit, and tries none once it is used", () => {
    const curl = NodePath.join(work, "slow-curl");
    const calls = NodePath.join(work, "slow-curl-calls");
    // Outlasts the limit, then ends as curl does when its time is up.
    const script = `#!/bin/sh\necho "$@" >> "${calls}"\nsleep 0.3\nexit 28\n`;
    NodeFS.writeFileSync(curl, script, { mode: 0o755 });
    const download = downloader(200, curl);
    const url = "https://example.invalid/app.zip";
    expect(() => download(url, target)).toThrow("curl ended with 28 for example.invalid");
    expect(() => download(url, target)).toThrow("no download time left for example.invalid");
    expect(NodeFS.readFileSync(calls, "utf8").trim().split("\n")).toEqual([
      expect.stringContaining("--max-time 0.200 "),
    ]);
  });

  it("does not take a missing curl for a server that cannot be reached", () => {
    const download = downloader(20_000, NodePath.join(work, "no-curl"));
    const url = "https://example.invalid/app.zip";
    expect(() => download(url, target)).toThrow("ENOENT");
  });
});

describe("a new note on the Mac", () => {
  const app = { pid: 7, appId: "com.apple.Notes" };
  const list = { ref: "e1", role: "table", name: "Notes" };
  const note = { ref: "e2", role: "text_area", name: "Note" };
  /** What was asked of a helper that sees these elements, and whether a note was entered. */
  const enter = async (elements: readonly OpenNote[]) => {
    const asked: Record<string, unknown>[] = [];
    const ok = async (request: Record<string, unknown>) => {
      asked.push(request);
      return request.op === "elements" ? { snapshot: "s1", elements } : {};
    };
    const entered = await enterEmptyNote({ helper: { ok } }, app);
    return { entered, acts: asked.filter(({ op }) => op === "act") };
  };

  it("is the empty one that is already open", async () => {
    const focus = {
      op: "act",
      ...app,
      snapshot: "s1",
      ref: "e2",
      expect: { role: "text_area", name: "Note" },
      action: "focus",
    };
    for (const value of [undefined, "", "\n"]) {
      const open = value === undefined ? note : { ...note, value };
      expect(await enter([list, open])).toEqual({ entered: true, acts: [focus] });
    }
  });

  it("is never one with text, a guess between two, or none", async () => {
    const untouched = { entered: false, acts: [] };
    expect(await enter([list, { ...note, value: "kept" }])).toEqual(untouched);
    expect(await enter([note, { ...note, ref: "e3" }])).toEqual(untouched);
    expect(await enter([list])).toEqual(untouched);
  });
});

describe("Notes after an attempt", () => {
  const quit = async (running: readonly number[]) => {
    const [asked, waits]: [number[], number[]] = [[], []];
    const ask = async () => {
      asked.push(running[asked.length] ?? 1);
      return asked.at(-1)!;
    };
    const wait = async (ms: number) => void waits.push(ms);
    return { gone: await quitByItself(ask, wait, 4), asked: asked.length, waits: waits.length };
  };

  it("is waited for until it has quit by itself", async () => {
    expect(await quit([0])).toEqual({ gone: true, asked: 1, waits: 0 });
    expect(await quit([1, 1, 0])).toEqual({ gone: true, asked: 3, waits: 2 });
  });

  it("is given up on when it stays open", async () => {
    expect(await quit([])).toEqual({ gone: false, asked: 4, waits: 4 });
  });
});
