// @effect-diagnostics nodeBuiltinImport:off -- This native boundary spawns the host control helper with Node.
// @effect-diagnostics globalTimers:off -- Helper request deadlines run at child-process callback boundaries outside Effect fibers.

import * as NodeChildProcess from "node:child_process";

import * as Schema from "effect/Schema";

import {
  createHelperLineParser,
  encodeHelperRequest,
  HOST_HELPER_PROTOCOL_VERSION,
  HelperResults,
  type HelperInput,
  type HelperOp,
  type HelperRequest,
  type HelperResult,
} from "./helperProtocol.ts";

/** A helper request failed: the helper said why, or it stopped answering. */
export class HostHelperError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "HostHelperError";
    this.code = code;
  }
}

export interface HelperChild {
  readonly onStdout: (listener: (chunk: string) => void) => void;
  readonly onExit: (listener: (code: number | null) => void) => void;
  readonly onError: (listener: (error: Error) => void) => void;
  readonly writeLine: (line: string) => void;
  readonly kill: () => void;
}
export type SpawnHostHelper = (path: string) => HelperChild;

const spawnHostHelper: SpawnHostHelper = (path) => {
  const child = NodeChildProcess.spawn(path, [], { stdio: ["pipe", "pipe", "ignore"] });
  // A closed pipe after the helper exits is not worth crashing the app for.
  child.stdin.on("error", () => undefined);
  child.stdout.setEncoding("utf8");
  return {
    onStdout: (listener) => child.stdout.on("data", listener),
    onExit: (listener) => child.on("close", listener),
    onError: (listener) => child.on("error", listener),
    writeLine: (line) => {
      child.stdin.write(`${line}\n`);
    },
    kill: () => {
      child.kill("SIGTERM");
    },
  };
};

export interface HostHelper {
  readonly os: "mac" | "windows";
  readonly request: <Op extends HelperOp>(
    request: Extract<HelperRequest, { op: Op }>,
    timeoutMs?: number,
  ) => Promise<HelperResult<Op>>;
  readonly close: () => void;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const READY_TIMEOUT_MS = 10_000;

/**
 * Starts the helper and resolves once it said `ready` with the protocol this app speaks.
 * `onInput` gets the owner's own mouse and keyboard while `watch` is on; `onExit` runs once if
 * the helper stops after it was ready, and every request still waiting fails.
 */
export function startHostHelper(options: {
  readonly path: string;
  readonly spawn?: SpawnHostHelper;
  readonly onInput: (input: HelperInput) => void;
  readonly onExit: (error: Error) => void;
}): Promise<HostHelper> {
  const child = (options.spawn ?? spawnHostHelper)(options.path);
  const parse = createHelperLineParser();
  const pending = new Map<
    number,
    {
      readonly op: HelperOp;
      readonly resolve: (value: unknown) => void;
      readonly reject: (error: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();
  let nextId = 1;
  let closed = false;

  return new Promise((resolve, reject) => {
    let ready = false;
    const readyTimer = setTimeout(
      () => fail(new HostHelperError("unsupported", "The host control helper did not start.")),
      READY_TIMEOUT_MS,
    );
    /** These were sent already, so the helper may have done them before it stopped. */
    const failPending = () => {
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        pending.delete(id);
        entry.reject(
          new HostHelperError(
            "outcome_unknown",
            `The helper stopped before it answered ${entry.op}.`,
          ),
        );
      }
    };
    const fail = (error: Error) => {
      if (closed) return;
      closed = true;
      clearTimeout(readyTimer);
      child.kill();
      failPending();
      if (ready) options.onExit(error);
      else reject(error);
    };

    const request = <Op extends HelperOp>(
      message: Extract<HelperRequest, { op: Op }>,
      timeoutMs = DEFAULT_TIMEOUT_MS,
    ): Promise<HelperResult<Op>> => {
      if (closed) {
        return Promise.reject(
          new HostHelperError("unsupported", "The host control helper stopped."),
        );
      }
      const id = nextId++;
      return new Promise((resolveRequest, rejectRequest) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectRequest(new HostHelperError("timeout", `The helper did not answer ${message.op}.`));
        }, timeoutMs);
        pending.set(id, {
          op: message.op,
          resolve: resolveRequest as (value: unknown) => void,
          reject: rejectRequest,
          timer,
        });
        child.writeLine(encodeHelperRequest(id, message));
      });
    };

    child.onStdout((chunk) => {
      for (const line of parse(chunk)) {
        if ("event" in line) {
          if (line.event === "ready") {
            if (ready) continue;
            if (line.protocol !== HOST_HELPER_PROTOCOL_VERSION) {
              fail(
                new HostHelperError(
                  "unsupported",
                  `The host control helper speaks protocol ${line.protocol}, this app ${HOST_HELPER_PROTOCOL_VERSION}.`,
                ),
              );
              return;
            }
            ready = true;
            clearTimeout(readyTimer);
            resolve({
              os: line.os,
              request,
              close: () => {
                if (closed) return;
                closed = true;
                child.kill();
                failPending();
              },
            });
          } else if (ready && !closed) {
            try {
              options.onInput(line.input);
            } catch {}
          }
          continue;
        }
        const entry = pending.get(line.id);
        if (!entry) continue;
        pending.delete(line.id);
        clearTimeout(entry.timer);
        if (!line.ok) {
          entry.reject(new HostHelperError(line.error.code, line.error.message));
          continue;
        }
        // A result that does not match its request is a broken helper, not an answer.
        const schema = HelperResults[entry.op] as Schema.Codec<unknown, unknown> | undefined;
        if (schema === undefined) {
          entry.resolve(line.result);
          continue;
        }
        const decoded = Schema.decodeUnknownOption(schema)(line.result);
        if (decoded._tag === "Some") entry.resolve(decoded.value);
        else
          entry.reject(
            new HostHelperError(
              "outcome_unknown",
              `The helper's ${entry.op} answer was unreadable.`,
            ),
          );
      }
    });
    child.onError((error) => fail(error));
    child.onExit((code) =>
      fail(new HostHelperError("unsupported", `The host control helper exited with code ${code}.`)),
    );
  });
}
