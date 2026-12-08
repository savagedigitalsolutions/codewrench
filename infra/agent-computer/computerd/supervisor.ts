// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - computerd runs alone in the container image with only Node built-ins, no Effect.
import type * as NodeChildProcess from "node:child_process";

export interface ProcessSpec {
  readonly name: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly stdio?: NodeChildProcess.StdioOptions;
  /** Runs before each start, for example to clear a stale lock the last run left behind. */
  readonly beforeStart?: () => void;
  /** Called with each new child, for example to connect the browser's debugging pipe. */
  readonly onSpawn?: (child: NodeChildProcess.ChildProcess) => void;
}

export interface SupervisorDeps {
  readonly spawn: (
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
  ) => NodeChildProcess.ChildProcess;
  readonly env: NodeJS.ProcessEnv;
  readonly log: (message: string) => void;
  readonly schedule: (run: () => void, ms: number) => void;
  readonly now: () => number;
}

export type ProcessState = "starting" | "running" | "restarting";

const FIRST_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
/** A process that stayed up this long is healthy again, and its next crash restarts quickly. */
const HEALTHY_AFTER_MS = 60_000;

/** Keeps one process running, restarting it with backoff when it exits. */
export const supervise = (spec: ProcessSpec, deps: SupervisorDeps) => {
  let state: ProcessState = "starting";
  let backoff = FIRST_BACKOFF_MS;
  let stopped = false;
  let child: NodeChildProcess.ChildProcess | undefined;

  const start = () => {
    if (stopped) return;
    spec.beforeStart?.();
    const startedAt = deps.now();
    const current = deps.spawn(spec.command, spec.args, {
      env: deps.env,
      stdio: spec.stdio ?? ["ignore", "inherit", "inherit"],
    });
    child = current;
    state = "running";
    spec.onSpawn?.(current);
    let settled = false;
    const restart = (reason: string) => {
      if (settled) return;
      settled = true;
      if (stopped) return;
      if (deps.now() - startedAt >= HEALTHY_AFTER_MS) backoff = FIRST_BACKOFF_MS;
      state = "restarting";
      deps.log(`${spec.name} ${reason}; restarting in ${backoff} ms`);
      deps.schedule(start, backoff);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    };
    current.once("exit", (code, signal) => restart(`exited (${signal ?? code})`));
    current.once("error", (error) => restart(`failed to start (${error.message})`));
  };

  start();
  return {
    state: () => state,
    /** Asks the process to stop and resolves when it has exited, or after `waitMs`. */
    stop: (waitMs = 0): Promise<void> => {
      stopped = true;
      const current = child;
      if (current === undefined || current.exitCode !== null || current.signalCode !== null) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitMs);
        current.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        current.kill("SIGTERM");
        if (waitMs <= 0) resolve();
      });
    },
  };
};
