// @effect-diagnostics nodeBuiltinImport:off - runs pretend programs as child processes.
// What the Mac desktop test does when macOS in the guest stops answering, or when the job is
// cancelled. Pretend helper, observer and virtual machine; the real ones only run on the MacBook.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, describe, expect, it, vi } from "vite-plus/test";

interface NotRun {
  readonly id: string;
  readonly rounds: readonly number[];
}
interface Timeout {
  readonly at: string;
  readonly scenario: string;
  readonly before: string | null;
  readonly reason: string;
  readonly state: readonly string[];
}
interface Report {
  readonly stopped: string | null;
  readonly scenarios: readonly { readonly id: string; readonly result: string }[];
  readonly notRun: readonly NotRun[];
  readonly observerTimeouts: readonly Timeout[];
}
type Outcome = "good" | "observer hangs" | "other fault" | "helper fails";

const native = NodePath.join(import.meta.dirname, "../native");
const desktop: {
  readonly ObserverTimeout: new (reason: string) => Error;
  readonly HelperFailure: new (reason: string) => Error;
  summary(report: Report): string;
  exitCode(report: Report): number;
  runDesktopTest(options: object): Promise<Report>;
} = await import(NodePath.join(native, "host-control-protocol/desktop-test.mjs"));
const mac: {
  run(file: string, args: readonly string[], options?: object): Promise<string>;
  observer(path: string, limitMs: number): (question: string) => Promise<unknown>;
  diagnoser(options: object): (helperPid: number | null) => Promise<readonly string[]>;
} = await import(NodePath.join(native, "host-control-mac/tests/observer.mjs"));

const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cw-desktop-stop-"));
afterAll(() => NodeFS.rmSync(work, { recursive: true, force: true }));
const program = (name: string, body: string, interpreter = "/bin/bash") => {
  const path = NodePath.join(work, name);
  NodeFS.writeFileSync(path, `#!${interpreter}\n${body}`, { mode: 0o755 });
  return path;
};
const helperPath = program(
  "helper",
  `console.log('{"event":"ready","protocol":1,"os":"mac"}');
  process.stdin.on("data", (data) => {
    const { id } = JSON.parse(data);
    console.log(JSON.stringify({ id, ok: true, result: { protocol: 1, version: "0" } }));
  });`,
  process.execPath,
);

const HUNG = "oracle find gave no answer in 15 s, last at: window list";
/** Runs scenarios a, b, c twice. `tries` says how each try ends, in order; after them all is good. */
const runWith = async (tries: readonly Outcome[], options: object = {}, platform: object = {}) => {
  const left = [...tries];
  const tried: string[] = [];
  const log: string[] = [];
  const scenario = (id: string) => ({
    id,
    title: id,
    operations: [],
    run: async () => {
      tried.push(id);
      const outcome = left.shift() ?? "good";
      if (outcome === "observer hangs") throw new desktop.ObserverTimeout(HUNG);
      if (outcome === "other fault") throw new Error("the page did not load");
      if (outcome === "helper fails") throw new desktop.HelperFailure("wrong text");
    },
  });
  const report = await desktop.runDesktopTest({
    platform: {
      os: "mac",
      apps: {},
      knownFailures: {},
      start: async () => {},
      stop: async () => {},
      reset: async () => {},
      describe: async () => "a pretend desktop",
      focusedControl: async () => null,
      ...platform,
    },
    helperPath,
    attempts: 2,
    scenarios: ["a", "b", "c"].map(scenario),
    log: (line: string) => log.push(line),
    ...options,
  });
  return { report, tried, log };
};
const hangs = (attempts: number): Outcome[] => Array(attempts * 2).fill("observer hangs");

describe("a desktop that stops answering", () => {
  it("stops after three attempts in a row, fails, and lists every attempt not run", async () => {
    const { report, tried, log } = await runWith(["good", ...hangs(3)]);
    expect(tried).toEqual(["a", "b", "b", "c", "c", "a", "a"]);
    expect(report.stopped).toContain("3 attempts in a row");
    expect(desktop.exitCode(report)).toBe(1);
    expect(report.notRun).toMatchObject([
      { id: "b", rounds: [2] },
      { id: "c", rounds: [2] },
    ]);
    expect(log.filter((line) => line.endsWith(": not run"))).toEqual([
      "2/2 b: not run",
      "2/2 c: not run",
    ]);
    expect(desktop.summary(report)).toContain("**Failed: The Run Stopped Early.**");
    expect(desktop.summary(report)).toContain("2 attempts did not run.");
  });

  it("never calls a scenario passed that it did not finish or did not reach", async () => {
    const scenarios = ["a", "b", "c", "d", "e"].map((id) => ({
      id,
      title: id,
      operations: [],
      run: async () => {
        if (id !== "a") throw new desktop.ObserverTimeout(HUNG);
      },
    }));
    const { report } = await runWith([], { scenarios });
    expect(report.scenarios.map(({ id, result }) => [id, result])).toEqual([
      ["a", "incomplete"],
      ["b", "harness_error"],
      ["c", "harness_error"],
      ["d", "harness_error"],
    ]);
    expect(report.notRun).toContainEqual({
      id: "e",
      title: "e",
      result: "not_run",
      rounds: [1, 2],
    });
    const text = desktop.summary(report);
    expect(text).toContain("0 of 5 scenarios passed every attempt");
    expect(text).toContain("(`a`) | Incomplete | 1/2 | attempt 2 not run |");
    expect(text).toContain("(`e`) | Not Run | 0/2 |");
  });

  it("goes on when a good attempt follows two that hung", async () => {
    const { report, tried } = await runWith([...hangs(2), "good", ...hangs(2)]);
    expect(report.stopped).toBeNull();
    expect(report.notRun).toEqual([]);
    expect(tried).toHaveLength(10);
    // The attempts that hung still count.
    expect(desktop.exitCode(report)).toBe(1);
  });

  it("counts only the observer's silence, not another fault or a failed helper", async () => {
    for (const other of ["other fault", "helper fails"] as const) {
      const between: Outcome[] = other === "other fault" ? [other, other] : [other];
      const { report } = await runWith([...hangs(2), ...between, ...hangs(2)]);
      expect(report.stopped).toBeNull();
    }
  });

  it("looks once for each hang, and never makes the attempt a pass", async () => {
    let looks = 0;
    const diagnose = async () => [`look ${++looks}`];
    const { report, log } = await runWith(["good", ...hangs(3)], {}, { diagnose });
    expect(looks).toBe(1);
    expect(report.observerTimeouts[0]).toMatchObject({
      scenario: "b",
      before: "a (pass)",
      reason: HUNG,
      state: ["look 1"],
    });
    expect(Date.parse(report.observerTimeouts[0]!.at)).not.toBeNaN();
    expect(log.join("\n")).toContain(`the observer hung in b, after a (pass): ${HUNG}\n  look 1`);
    expect(report.scenarios.find(({ id }) => id === "b")?.result).toBe("harness_error");
    expect(desktop.summary(report)).toContain("look 1");
  });

  it("cuts off a look that hangs or breaks, and still stops and reports", async () => {
    const never = () => new Promise<string[]>(() => {});
    const cut = await runWith(hangs(3), { diagnosisMs: 20 }, { diagnose: never });
    expect(cut.report.observerTimeouts[0]?.state).toEqual([
      "the state check was cut off after 0.02 s",
    ]);
    expect(cut.report.stopped).not.toBeNull();
    const broken = await runWith(hangs(3), {}, { diagnose: () => Promise.reject(new Error("no")) });
    expect(broken.report.observerTimeouts[0]?.state).toEqual(["the state check failed"]);
  });

  it("hands over a report at the start and after every attempt, red until the last", async () => {
    const reports: Report[] = [];
    const onReport = async (report: Report) => void reports.push(report);
    await runWith([], { onReport });
    expect(reports).toHaveLength(8);
    expect(reports.map(desktop.exitCode)).toEqual([1, 1, 1, 1, 1, 1, 1, 0]);
    const missing = reports.map(({ notRun }) => notRun.map(({ rounds }) => rounds));
    expect(missing[0]).toEqual([
      [1, 2],
      [1, 2],
      [1, 2],
    ]);
    expect(missing[1]).toEqual([[2], [1, 2], [1, 2]]);
  });

  it("hands over the stopped report before the clean-up, which can hang as well", async () => {
    const order: string[] = [];
    const onReport = async ({ stopped }: Report) => void order.push(stopped ?? "whole");
    const stop = async () => void order.push("clean-up");
    await runWith(hangs(3), { onReport }, { stop });
    expect(order.at(-2)).toContain("3 attempts in a row");
    expect(order.at(-1)).toBe("clean-up");
  });

  it("goes on when the report so far cannot be written", async () => {
    const onReport = () => Promise.reject(new Error("disk full"));
    const { report, log } = await runWith([], { onReport });
    expect(report.stopped).toBeNull();
    expect(log).toContain("the report so far could not be written");
  });
});

const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

describe("the Mac observer", () => {
  // Ignores a polite end, and its child keeps the output open.
  const stuck = program(
    "stuck",
    `echo $$ > ${NodePath.join(work, "stuck-pid")}\ntrap '' TERM\necho 'at: running apps' >&2\necho 'at: window list' >&2\nsleep 20 & wait`,
  );
  const standIn = (name: string, says: string) => program(name, `cat <<'END'\n${says}\nEND`);

  it("names the macOS question that hung, and waits no longer for a program it cannot end", async () => {
    const started = performance.now();
    await expect(mac.observer(stuck, 500)("find")).rejects.toThrow(
      new desktop.ObserverTimeout("stuck find gave no answer in 0.5 s, last at: window list"),
    );
    await expect(mac.observer(stuck, 500)("find")).rejects.toBeInstanceOf(desktop.ObserverTimeout);
    expect(performance.now() - started).toBeLessThan(10_000);
    // It is gone, so a run of hangs does not fill the guest with programs that wait.
    const pid = Number(NodeFS.readFileSync(NodePath.join(work, "stuck-pid"), "utf8"));
    await expect.poll(() => isAlive(pid)).toBe(false);
  });

  it("does not take a refusal for silence", async () => {
    const refusing = program("refusing", "exit 1");
    const error = await mac
      .observer(
        refusing,
        5_000,
      )("find")
      .catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(desktop.ObserverTimeout);
    expect(String(error)).toContain("refusing find failed");
  });

  const ps = standIn(
    "ps",
    [
      "  7   3.5 S    /Users/admin/build/codewrench-host-control",
      " 88  97.0 R    /System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer",
      " 99   0.0 S    /System/Library/CoreServices/UserNotificationCenter.app/Contents/MacOS/UserNotificationCenter",
    ].join("\n"),
  );
  const answers = standIn("answers", "0x0-0x1");
  const oracle = (list: string) =>
    program(
      `oracle-${NodeFS.readdirSync(work).length}`,
      `[ "$1" = window-list ] || { echo 1; exit; }\n${list}`,
    );
  const look = (oraclePath: string, programs: object = {}, helperPid: number | null = 7) =>
    mac.diagnoser({
      oraclePath,
      picture: NodePath.join(work, "hang.jpg"),
      programs: { ps, lsappinfo: answers, screencapture: answers, ...programs },
      limitMs: 1_500,
    })(helperPid);

  it("tells a stuck observer process from a macOS that does not answer", async () => {
    const recovered = await look(oracle(`echo '["Finder","UserNotificationCenter"]'`));
    expect(recovered).toEqual([
      "helper: running, 3.5% CPU, state S",
      "WindowServer: running, 97.0% CPU, state R",
      "window list: new observer answered; screencapture answered",
      "running apps: new observer answered; lsappinfo answered",
      "system dialog: open, from UserNotificationCenter",
      expect.stringContaining("gets both answers"),
    ]);
    const hung = await look(oracle("exec sleep 20"), {}, null);
    expect(hung[0]).toBe("helper: not running");
    expect(hung[2]).toBe("window list: new observer no answer in 1.5 s; screencapture answered");
    expect(hung[4]).toContain("programs running: UserNotificationCenter");
    expect(hung[5]).toContain("hangs as well, so it is macOS");
  });

  it("is cut off when nothing answers", async () => {
    const started = performance.now();
    const lines = await look(stuck, { ps: stuck, lsappinfo: stuck, screencapture: stuck });
    expect(performance.now() - started).toBeLessThan(6_000);
    expect(lines[0]).toBe("helper: not known, ps: no answer in 1.5 s");
    expect(lines).toHaveLength(6);
  });

  it("does not guess when the observer cannot be asked", async () => {
    const lines = await look(NodePath.join(work, "missing"));
    expect(lines[5]).toContain("this does not tell");
  });
});

describe("the guest script when a test is cut off", () => {
  const script = NodePath.join(native, "host-control-mac/guest/guest.sh");
  const image = /^IMAGE=(.+)$/m.exec(NodeFS.readFileSync(script, "utf8"))![1]!;
  /** A pretend Tart whose guest is a folder. `inGuest` is what the test in the guest does. */
  const machine = (name: string, inGuest: string, more = "") => {
    const home = NodePath.join(work, name, "_codewrench-guest");
    const guest = NodePath.join(work, name, "guest");
    const out = NodePath.join(work, name, "out");
    const source = NodePath.join(work, name, "source");
    const bin = NodePath.join(home, "tool/tart.app/Contents/MacOS");
    for (const folder of [bin, guest, out, NodePath.join(source, "native")])
      NodeFS.mkdirSync(folder, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(home, "image-ready"), image);
    NodeFS.writeFileSync(
      NodePath.join(bin, "tart"),
      `#!/bin/bash
export HOME=${guest}
case "$1" in
  list) [ ! -f ${home}/copy ] || echo codewrench-desktop-test ;;
  clone) touch ${home}/copy ;;
  run) echo $$ > ${home}/pid; exec sleep 60 ;;
  stop) kill $(cat ${home}/pid ${home}/test-pid) ;;
  delete) rm ${home}/copy; rm -r ${guest} ;;
  exec)
    [ "$2" != -i ] || { shift 3; exec "$@"; }
    case "\${*: -1}" in *Dock*) exit ;; ${more} esac
    case "$*" in *inside*) echo $$ > ${home}/test-pid; mkdir -p ~/desktop-test/screens; ${inGuest} ;; esac
    shift 2; exec "$@" ;;
esac`,
      { mode: 0o755 },
    );
    const start = ({ path = "" }: { path?: string }, ...args: string[]) =>
      NodeChildProcess.spawn("/bin/bash", [script, ...args], {
        env: {
          ...process.env,
          CW_GUEST_HOME: home,
          PATH: [path, process.env.PATH].filter(Boolean).join(":"),
        },
        stdio: ["ignore", "pipe", "inherit"],
      });
    return { home, guest, out, source, start };
  };
  const ended = (child: NodeChildProcess.ChildProcess) =>
    new Promise<number | null>((resolve) => child.on("exit", resolve));
  const WRITE = `cd ~/desktop-test; echo '{}' > report.json; echo cut > summary.md; echo x > screens/a.jpg`;

  it("copies the report and the screens out before it deletes the guest", async () => {
    const vm = machine("cancelled", `${WRITE}; echo written; exec sleep 60`);
    const child = vm.start({}, "test", vm.source, vm.out);
    const done = ended(child);
    child.stdout!.on("data", (data) => {
      if (String(data).includes("written")) child.kill("SIGTERM");
    });
    expect(await done).toBe(130);
    expect(NodeFS.readdirSync(vm.out).toSorted()).toEqual([
      "guest.log",
      "report.json",
      "screens.tar",
      "summary.md",
    ]);
    const screens = NodePath.join(vm.out, "screens.tar");
    const list = NodeChildProcess.execFileSync("tar", ["-tf", screens], { encoding: "utf8" });
    expect(list).toContain("screens/a.jpg");
    expect(NodeFS.existsSync(vm.guest)).toBe(false);
  }, 30_000);

  it("keeps the test's own result when nothing cut it off", async () => {
    const vm = machine("finished", `${WRITE}; exit 1`);
    expect(await ended(vm.start({}, "test", vm.source, vm.out))).toBe(1);
    expect(NodeFS.readFileSync(NodePath.join(vm.out, "summary.md"), "utf8")).toBe("cut\n");
    expect(NodeFS.existsSync(vm.guest)).toBe(false);
  }, 30_000);

  it("keeps the last copy when the guest no longer answers", async () => {
    const vm = machine("silent", ":", "*report.json*) exec sleep 60 ;;");
    NodeFS.writeFileSync(NodePath.join(vm.out, "report.json"), "earlier");
    expect(await ended(vm.start({}, "collect", vm.out))).toBe(0);
    expect(NodeFS.readdirSync(vm.out)).toEqual(["report.json"]);
    expect(NodeFS.readFileSync(NodePath.join(vm.out, "report.json"), "utf8")).toBe("earlier");
  }, 30_000);

  // The script counts its limits in sleeps. With this one they pass about ten times as fast.
  const hurried = (vm: ReturnType<typeof machine>) => {
    const bin = NodePath.join(vm.home, "bin");
    NodeFS.mkdirSync(bin);
    NodeFS.writeFileSync(NodePath.join(bin, "sleep"), "#!/bin/bash\nexec /usr/bin/sleep 0.02\n", {
      mode: 0o755,
    });
    return bin;
  };
  // Takes longer than the short limit and less than the long one.
  const SLOW_SCREENS = `*tar*screens*) touch ~/../copying; /usr/bin/sleep 6 ;;`;
  const files = (vm: ReturnType<typeof machine>) => NodeFS.readdirSync(vm.out);

  it.concurrent("waits for slow screens at a normal end", async () => {
    const vm = machine("slow-end", `${WRITE}; exit 1`, SLOW_SCREENS);
    expect(await ended(vm.start({ path: hurried(vm) }, "test", vm.source, vm.out))).toBe(1);
    expect(files(vm)).toContain("screens.tar");
    expect(NodeFS.existsSync(vm.guest)).toBe(false);
  }, 30_000);

  it.concurrent("does not wait for slow screens once a signal comes", async () => {
    const vm = machine("slow-cut", `${WRITE}; exit 1`, SLOW_SCREENS);
    const child = vm.start({ path: hurried(vm) }, "test", vm.source, vm.out);
    const done = ended(child);
    const copying = NodePath.join(vm.guest, "../copying");
    await vi.waitFor(() => expect(NodeFS.existsSync(copying)).toBe(true), 20_000);
    child.kill("SIGTERM");
    expect(await done).toBe(1);
    expect(files(vm)).toContain("report.json");
    expect(files(vm)).not.toContain("screens.tar");
    expect(NodeFS.existsSync(vm.guest)).toBe(false);
  }, 30_000);

  it("does not start Tart, which deletes partial downloads, before the image is whole", async () => {
    const vm = machine("partial", ":", `*) touch ~/../asked ;;`);
    NodeFS.rmSync(NodePath.join(vm.home, "image-ready"));
    expect(await ended(vm.start({}, "collect", vm.out))).toBe(0);
    expect(NodeFS.existsSync(NodePath.join(vm.guest, "../asked"))).toBe(false);
  });
});
