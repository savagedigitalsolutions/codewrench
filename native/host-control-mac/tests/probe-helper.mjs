// The programs the hands probe starts. What goes wrong with one is told to `onFault`, which counts
// it as a failed check, and never ends the probe. Faults never repeat what a program wrote.
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";

const reasonOf = (error) => error.code ?? error.name;

/** Gives every line of JSON that `child` writes to `onValue`. */
export function readLines(child, name, onValue, onFault) {
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      return onFault(`${name} wrote a line that is no JSON`);
    }
    onValue(value);
  });
}

/** Settles when `child` is over, also when it could not be started. */
export const overOf = (child, name, onFault) =>
  new Promise((resolve) => {
    child.on("close", () => resolve());
    child.on("error", (error) => {
      onFault(`${name} failed: ${reasonOf(error)}`);
      resolve();
    });
  });

export function startHelper(path, onFault) {
  const child = NodeChildProcess.spawn(path, [], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  const events = [];
  let next = 1;
  let isStopping = false;
  let isGone = false;
  const ended = new Promise((resolve) => {
    const end = (how) => {
      if (isGone) return;
      isGone = true;
      if (!isStopping) onFault(`the helper ended by itself: ${how}`);
      for (const done of waiting.values()) done({ ok: false, error: { code: "exited" } });
      waiting.clear();
      resolve();
    };
    child.on("error", (error) => end(reasonOf(error)));
    child.on("exit", (code, signal) => end(signal ?? `exit code ${code}`));
  });
  // Writing to a helper that is gone. Its end is told above.
  child.stdin.on("error", () => {});
  const onMessage = (message) => {
    if (message?.event) return events.push({ ...message, at: Date.now() });
    waiting.get(message?.id)?.(message);
    waiting.delete(message?.id);
  };
  readLines(child, "the helper", onMessage, onFault);
  return {
    events,
    ask: (request) =>
      new Promise((resolve) => {
        const id = next++;
        const started = performance.now();
        const done = (answer) =>
          resolve({ ...answer, ms: Math.round(performance.now() - started), at: Date.now() });
        if (isGone) return done({ ok: false, error: { code: "exited" } });
        setTimeout(() => done({ ok: false, error: { code: "no_answer" } }), 15_000).unref();
        waiting.set(id, done);
        child.stdin.write(`${JSON.stringify({ id, ...request })}\n`);
      }),
    /** Closes its input, as the desktop app does when it quits, and gives how long it took to end. */
    async stop() {
      isStopping = true;
      const started = Date.now();
      child.stdin.end();
      const limit = new Promise((resolve) => setTimeout(resolve, 5_000).unref());
      await Promise.race([ended, limit]);
      if (child.exitCode === null) child.kill();
      return Date.now() - started;
    },
  };
}
