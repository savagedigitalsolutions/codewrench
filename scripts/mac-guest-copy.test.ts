// @effect-diagnostics nodeBuiltinImport:off - runs a shell script against a stand-in for Tart.
// The Mac guest's script always comes from the default branch, so a pull request cannot try a change
// to it on the MacBook. Here the real script runs with a stand-in for Tart that has the real one's
// fault: a connection that gets much input is dropped, and the command in the guest never ends well.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

const root = NodePath.join(import.meta.dirname, "..");
const script = NodeFS.readFileSync(
  NodePath.join(root, "native/host-control-mac/guest/guest.sh"),
  "utf8",
);
const NOT_COPIED = "The files could not be copied into the guest. No scenario was run.";
const MB = 1024 * 1024;
// Another shell than this machine's own, to try the script with the Mac's bash 3.2.
const BASH = process.env.CW_TEST_BASH ?? "bash";

// `exec` runs the command on this machine with the guest's own home. Input goes through a file, so
// that a fault can be put in between; `faults` has one line for each connection with input.
const TART = `#!/bin/bash
here=$FAKE
case "$1" in
  list) [ ! -f "$here/vm" ] || echo codewrench-desktop-test ;;
  clone) touch "$here/vm" ;;
  set) ;;
  run) echo $$ > "$here/run.pid"; exec sleep 300 ;;
  stop)
    # Like the real one, it comes back once the guest has ended, or after ten seconds.
    guest=$(cat "$here/run.pid")
    kill "$guest"
    for _ in {1..200}; do kill -0 "$guest" 2>/dev/null || break; sleep 0.05; done
    ;;
  delete) rm "$here/vm" ;;
  exec)
    shift
    export HOME="$here/home"
    if [ "$1" != -i ]; then
      shift
      case "$*" in *codewrench.tar*) step=join ;; *pgrep*) step=desktop ;; *) step=test ;; esac
      if [ -f "$here/$step-hangs" ]; then echo $$ >> "$here/hung"; exec sleep 300; fi
      exec "$@" < /dev/null
    fi
    shift 2
    echo part >> "$here/sent"
    fault=$(sed -n "$(wc -l < "$here/sent")p" "$here/faults")
    if [ "$fault" = hang ]; then echo $$ >> "$here/hung"; exec sleep 300; fi
    cat > "$here/input"
    size=$(($(wc -c < "$here/input")))
    if [ "$fault" = drop ] || [ "$size" -gt 8000000 ]; then
      head -c 100000 "$here/input" | "$@" > /dev/null 2>&1
      echo "Error: unavailable (14): Transport became inactive" >&2
      exit 1
    fi
    if [ "$fault" = short ]; then head -c 100000 "$here/input" | "$@"; exit; fi
    if [ "$fault" = wrong ]; then
      { head -c 100000 "$here/input"; printf '\\001'; tail -c +100002 "$here/input"; } | "$@"
      exit
    fi
    "$@" < "$here/input"
    ;;
esac
`;

describe("copying the files into the Mac guest", () => {
  let fake: string;
  const at = (...path: string[]) => NodePath.join(fake, ...path);
  const file = (path: string, text: string | Buffer, mode = 0o644) => {
    NodeFS.mkdirSync(NodePath.dirname(at(path)), { recursive: true });
    NodeFS.writeFileSync(at(path), text, { mode });
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const pids = (name: string) =>
    NodeFS.existsSync(at(name))
      ? NodeFS.readFileSync(at(name), "utf8").trim().split("\n").map(Number)
      : [];

  beforeEach(() => {
    fake = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cw-guest-"));
    const image = /^IMAGE=(.+)$/m.exec(script)![1]!;
    file("_codewrench-guest/image-ready", `${image}\n`);
    file("_codewrench-guest/tool/tart.app/Contents/MacOS/tart", TART, 0o755);
    file("bin/pmset", "#!/bin/sh\necho 'AC Power 100%'\n", 0o755);
    file("bin/pgrep", "#!/bin/sh\nexit 0\n", 0o755);
    file("bin/launchctl", "#!/bin/sh\necho Aqua\n", 0o755);
    file("faults", "");
    file("source/native/hello.txt", "hello");
    // Stands for the build and the scenarios: it only shows that they were started.
    file("source/native/host-control-mac/guest/inside.sh", "#!/bin/sh\ntouch ~/tested\n", 0o755);
    NodeFS.mkdirSync(at("temp"));
    NodeFS.mkdirSync(at("home"));
  });
  afterEach(() => {
    for (const pid of [...pids("hung"), ...pids("run.pid")])
      if (alive(pid)) process.kill(pid, "SIGKILL");
    NodeFS.rmSync(fake, { recursive: true, force: true });
  });

  /** The script as it is, except for shorter waits so that a dead connection is given up sooner. */
  const start = (waits: Record<string, number> = {}) => {
    let text = script;
    for (const [name, seconds] of Object.entries(waits)) {
      const line = new RegExp(`^${name}=\\d+$`, "m");
      expect(text).toMatch(line);
      text = text.replace(line, `${name}=${seconds}`);
    }
    file("guest.sh", text, 0o755);
    const child = NodeChildProcess.spawn(BASH, [at("guest.sh"), "test", at("source"), at("out")], {
      env: {
        PATH: `${at("bin")}:${process.env.PATH}`,
        HOME: at("home"),
        FAKE: fake,
        RUNNER_TEMP: at("temp"),
        CW_GUEST_HOME: at("_codewrench-guest"),
      },
    });
    let said = "";
    child.stdout.on("data", (text) => (said += text));
    child.stderr.on("data", (text) => (said += text));
    const ended = new Promise<{ status: number | null; said: string }>((resolve) =>
      child.on("close", (status) => resolve({ status, said })),
    );
    return { child, ended };
  };

  const files = (folder: string) => {
    const found = NodeFS.readdirSync(at(folder), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => NodePath.join(entry.parentPath, entry.name));
    return Object.fromEntries(
      found.map((path) => [
        NodePath.relative(at(folder), path),
        NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex"),
      ]),
    );
  };
  const sent = () => NodeFS.readFileSync(at("sent"), "utf8").trim().split("\n").length;
  /** True of every end: no copy on the Mac, no test copy of the guest, nothing still waiting. */
  const expectNothingLeft = () => {
    expect(NodeFS.readdirSync(at("temp"))).toEqual([]);
    expect(NodeFS.existsSync(at("vm"))).toBe(false);
    expect([...pids("hung"), ...pids("run.pid")].filter(alive)).toEqual([]);
  };
  const expectTested = ({ status, said }: { status: number | null; said: string }) => {
    expect(said).not.toContain(NOT_COPIED);
    expect(status, said).toBe(0);
    expect(files("home/codewrench/native")).toEqual(files("source/native"));
    expect(NodeFS.readdirSync(at("home")).toSorted()).toEqual(["codewrench", "tested"]);
    expectNothingLeft();
  };
  const expectNotTested = ({ status, said }: { status: number | null; said: string }) => {
    expect(said).toContain(NOT_COPIED);
    expect(status).toBe(74);
    expect(NodeFS.existsSync(at("home/tested"))).toBe(false);
    expect(NodeFS.existsSync(at("home/codewrench"))).toBe(false);
    expectNothingLeft();
  };
  const fill = (megabytes: number) =>
    file("source/native/large.bin", NodeCrypto.randomBytes(megabytes * MB));

  it("copies the usual size and starts the test", async () => {
    fill(2);
    expectTested(await start().ended);
    expect(sent()).toBe(2);
  });

  it("copies 20 MB, which one connection does not carry", async () => {
    fill(20);
    expectTested(await start().ended);
    expect(sent()).toBe(11);
  });

  it.each(["drop", "short", "hang"])("sends a part again that failed once (%s)", async (fault) => {
    fill(5);
    file("faults", `ok\n${fault}\n`);
    expectTested(await start({ PART_S: 2 }).ended);
    expect(sent()).toBe(4);
  });

  it.each(["drop", "short", "hang"])("gives up on a part that failed twice (%s)", async (fault) => {
    fill(5);
    file("faults", `ok\n${fault}\n${fault}\n`);
    expectNotTested(await start({ PART_S: 2 }).ended);
    expect(sent()).toBe(3);
  });

  it("gives up when a second part fails, too", async () => {
    fill(5);
    file("faults", "drop\nok\ndrop\n");
    expectNotTested(await start().ended);
    expect(sent()).toBe(3);
  });

  it("unpacks nothing when the checksum is wrong", async () => {
    fill(5);
    file("faults", "ok\nwrong\n");
    const end = await start().ended;
    expectNotTested(end);
    expect(end.said).toContain("not the ones that were sent");
    expect(sent()).toBe(3);
  });

  it("does not wait for a guest that never answers after the last part", async () => {
    file("join-hangs", "");
    expectNotTested(await start({ JOIN_S: 1 }).ended);
  });

  it("does not wait for a guest that never says if its desktop is up", async () => {
    file("desktop-hangs", "");
    const { status, said } = await start({ ASK_S: 1, DESKTOP_S: 0 }).ended;
    expect(status, said).toBe(1);
    expect(said).toContain("The guest did not reach its desktop");
    expect(NodeFS.existsSync(at("sent"))).toBe(false);
    expectNothingLeft();
  });

  it.each(["SIGINT", "SIGTERM"] as const)("cleans up after %s in the middle", async (signal) => {
    fill(5);
    file("faults", "ok\nhang\n");
    const { child, ended } = start();
    const watcher = NodeFS.watch(fake, () => {
      if (pids("hung").length > 0) child.kill(signal);
    });
    const { status } = await ended;
    watcher.close();
    expect(status).toBe(130);
    expect(NodeFS.existsSync(at("home/tested"))).toBe(false);
    expectNothingLeft();
  });

  it("reports a copy failure once and leaves the guest untouched", async () => {
    fill(2);
    file("faults", "drop\ndrop\n");
    const end = await start().ended;
    expectNotTested(end);
    expect(end.said.split(NOT_COPIED)).toHaveLength(2);
    expect(sent()).toBe(2);
  });
});
