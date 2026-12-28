// @effect-diagnostics nodeBuiltinImport:off - runs pretend helpers as child processes.
// The hands probe must go on, and end red, when a program it started fails. Pretend helpers only;
// what the real one does is measured in the macOS guest.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, beforeEach, describe, expect, it } from "vite-plus/test";

interface Answer {
  readonly ok: boolean;
  readonly error?: { readonly code: string };
}
interface Helper {
  readonly events: readonly { readonly event: string }[];
  ask(request: object): Promise<Answer>;
  stop(): Promise<number>;
}
type OnFault = (text: string) => void;
const {
  overOf,
  readLines,
  startHelper,
}: {
  overOf(child: NodeChildProcess.ChildProcess, name: string, onFault: OnFault): Promise<void>;
  readLines(
    child: NodeChildProcess.ChildProcess,
    name: string,
    onValue: (value: unknown) => void,
    onFault: OnFault,
  ): void;
  startHelper(path: string, onFault: OnFault): Helper;
} = await import(
  NodePath.join(import.meta.dirname, "../native/host-control-mac/tests/probe-helper.mjs")
);

const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "probe-helper-"));
afterAll(() => NodeFS.rmSync(work, { recursive: true, force: true }));

/** A helper that runs `onRequest` for each `request`. */
function pretend(name: string, onRequest: string) {
  const path = NodePath.join(work, name);
  const text = `#!${process.execPath}
const say = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
say({ event: "ready" });
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  ${onRequest}
});
`;
  NodeFS.writeFileSync(path, text, { mode: 0o755 });
  return path;
}

describe("the programs the hands probe starts", () => {
  let faults: string[] = [];
  const onFault = (text: string) => void faults.push(text);
  beforeEach(() => void (faults = []));

  it("passes answers on and finds no fault in an end it asked for", async () => {
    const helper = startHelper(pretend("good", "say({ id: request.id, ok: true });"), onFault);
    expect(await helper.ask({ op: "hello" })).toMatchObject({ ok: true });
    expect(helper.events).toMatchObject([{ event: "ready" }]);
    await helper.stop();
    expect(faults).toEqual([]);
  });

  it("counts one fault for a helper that dies, and answers every question", async () => {
    const helper = startHelper(pretend("dies", "process.exit(7);"), onFault);
    const both = await Promise.all([helper.ask({ op: "a" }), helper.ask({ op: "b" })]);
    const later = await helper.ask({ op: "c" });
    for (const answer of [...both, later])
      expect(answer).toMatchObject({ ok: false, error: { code: "exited" } });
    await helper.stop();
    expect(faults).toEqual(["the helper ended by itself: exit code 7"]);
  });

  it("goes on when it writes to a helper that no longer reads", async () => {
    const helper = startHelper(
      pretend("deaf", "process.stdin.destroy(); setTimeout(() => process.exit(3), 300);"),
      onFault,
    );
    const first = helper.ask({ op: "a" });
    const more = Array.from({ length: 20 }, () => helper.ask({ op: "x".repeat(20_000) }));
    for (const answer of await Promise.all([first, ...more])) expect(answer.ok).toBe(false);
    expect(faults).toEqual(["the helper ended by itself: exit code 3"]);
  });

  it("counts a line that is no JSON as a fault, without repeating it", async () => {
    const answers =
      'console.log("a private title"); console.log("null"); say({ id: request.id, ok: true });';
    const helper = startHelper(pretend("babbles", answers), onFault);
    expect(await helper.ask({ op: "a" })).toMatchObject({ ok: true });
    await helper.stop();
    expect(faults).toEqual(["the helper wrote a line that is no JSON"]);
  });

  it("goes on when a program cannot be started", async () => {
    const missing = NodePath.join(work, "missing");
    const helper = startHelper(missing, onFault);
    expect(await helper.ask({ op: "a" })).toMatchObject({ error: { code: "exited" } });
    await helper.stop();
    const child = NodeChildProcess.spawn(missing, { stdio: ["ignore", "pipe", "inherit"] });
    readLines(child, "the sampler", () => {}, onFault);
    await overOf(child, "the sampler", onFault);
    expect(faults).toEqual(["the helper ended by itself: ENOENT", "the sampler failed: ENOENT"]);
  });
});
