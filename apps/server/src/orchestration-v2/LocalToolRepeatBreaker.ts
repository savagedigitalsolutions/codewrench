import * as NodeCrypto from "node:crypto";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

/** Consecutive identical settled tool calls (same tool, args, and result) that trip the local breaker. */
export const DEFAULT_LOCAL_TOOL_REPEAT_LIMIT = 5;

/** Higher repeat limit when anything in a streak, or between its repeats, waits or polls. */
const DEFAULT_LOCAL_WAITING_REPEAT_LIMIT = 30;

/** Maximum length for the single command/tool word included in the breaker failure message. */
const MAX_BREAKER_WORD_LENGTH = 64;

const WAIT_AND_STATUS_TOOLS: ReadonlySet<string> = new Set([
  "t3_thread_wait",
  "task_status",
  "preview_wait_for",
  "preview_status",
  "t3_thread_read",
  "t3_thread_list",
  "executor_status",
  "board_status",
  "t3_pending_request_list",
  "taskoutput",
  "bashoutput",
]);

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_WRAPPERS: ReadonlySet<string> = new Set(["sh", "bash", "zsh"]);
const GH_READ_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  pr: new Set(["checks", "view", "status", "list", "diff"]),
  run: new Set(["view", "list", "watch"]),
  workflow: new Set(["view", "list"]),
};

interface LocalToolRepeatTrip {
  readonly count: number;
  readonly command: string;
  readonly reason: string;
}

function basenameToken(token: string): string {
  const slashIndex = token.lastIndexOf("/");
  return slashIndex >= 0 ? token.slice(slashIndex + 1) : token;
}

function stripLeadingEnvWrappers(tokens: ReadonlyArray<string>): ReadonlyArray<string> {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (ENV_ASSIGNMENT_RE.test(token)) {
      index += 1;
      continue;
    }
    if (basenameToken(token).toLowerCase() === "env") {
      index += 1;
      while (index < tokens.length) {
        const flag = tokens[index]!;
        if (flag === "-i" || flag === "--ignore-environment" || flag === "-") {
          index += 1;
        } else if (flag === "-u" || flag === "--unset") {
          index += 2;
        } else if (flag.startsWith("--unset=")) {
          index += 1;
        } else {
          break;
        }
      }
      continue;
    }
    break;
  }
  return tokens.slice(index);
}

/**
 * Split a shell command into control-separated command lists (`;`, `&&`, `||`, newline),
 * each containing pipe-separated stages of tokens with redirections stripped.
 */
function parseShellLists(
  raw: string,
  depth = 0,
): ReadonlyArray<ReadonlyArray<ReadonlyArray<string>>> {
  const lists: Array<Array<Array<string>>> = [];
  let pipeline: Array<Array<string>> = [];
  let tokens: Array<string> = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let skippingRedirectTarget = false;

  const finishToken = () => {
    if (current.length > 0) {
      if (!skippingRedirectTarget) {
        tokens.push(current);
      }
      current = "";
      skippingRedirectTarget = false;
    }
  };
  const finishStage = () => {
    finishToken();
    skippingRedirectTarget = false;
    const stripped = stripLeadingEnvWrappers(tokens);
    if (stripped.length > 0) {
      pipeline.push([...stripped]);
    }
    tokens = [];
  };
  const finishList = () => {
    finishStage();
    if (pipeline.length > 0) {
      lists.push(pipeline);
    }
    pipeline = [];
  };

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const next = raw[i + 1];

    if (quote !== null) {
      if (quote === '"' && ch === "\\" && next !== undefined) {
        current += next;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }

    if (ch === "\\" && next !== undefined) {
      current += next;
      i += 1;
      continue;
    }

    if (ch === "\n" || ch === "\r" || ch === ";") {
      finishList();
      continue;
    }

    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      finishList();
      i += 1;
      continue;
    }

    if (ch === "|") {
      finishStage();
      continue;
    }

    if (ch === "<" || ch === ">" || (ch === "&" && next === ">")) {
      if (ch === "<" && next === "<") {
        // Stop before heredoc bodies so body text is never tokenized as commands.
        if (!/^\d+$/.test(current)) {
          finishToken();
        } else {
          current = "";
        }
        break;
      }
      if (/^\d+$/.test(current)) {
        current = "";
      } else {
        finishToken();
      }
      if (ch === "&" && next === ">") {
        i += 1;
      }
      if (raw[i + 1] === ">" && raw[i] === ">") {
        i += 1;
      }
      if (raw[i + 1] === "&") {
        i += 1;
        while (i + 1 < raw.length && /[0-9-]/.test(raw[i + 1]!)) {
          i += 1;
        }
        continue;
      }
      skippingRedirectTarget = true;
      continue;
    }

    if (/\s/.test(ch)) {
      finishToken();
      continue;
    }

    current += ch;
  }

  finishList();

  if (depth === 0 && lists.length === 1 && lists[0]!.length === 1) {
    const stage = lists[0]![0]!;
    if (
      stage.length === 3 &&
      SHELL_WRAPPERS.has(basenameToken(stage[0]!).toLowerCase()) &&
      (stage[1] === "-c" || stage[1] === "-lc" || stage[1] === "-cl")
    ) {
      return parseShellLists(stage[2]!, 1);
    }
  }

  return lists;
}

function sanitizeBreakerWord(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._+-]/g, "")
    .slice(0, MAX_BREAKER_WORD_LENGTH);
  return cleaned.length > 0 ? cleaned : fallback;
}

function normalizeToolName(toolName: string | null | undefined): string {
  if (!toolName) return "";
  const parts = toolName
    .trim()
    .split(/__|\/|\.|:/g)
    .filter((segment) => segment.length > 0);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

/** Shorter thread waits return fast enough to be a loop. */
const MIN_BLOCKING_WAIT_MS = 10_000;
const SHELL_OPENERS: ReadonlySet<string> = new Set(["(", "{", "do", "then", "else", "!"]);

function isSleepCommand(tokens: ReadonlyArray<string>): boolean {
  const first = tokens[0];
  if (first === undefined) return false;
  const cmd = basenameToken(first).toLowerCase();
  if (cmd === "sleep") return true;
  if (cmd !== "timeout") return false;
  let i = 1;
  while (i < tokens.length && tokens[i]!.startsWith("-")) {
    const flag = tokens[i]!;
    i += flag === "-k" || flag === "--kill-after" || flag === "-s" || flag === "--signal" ? 2 : 1;
  }
  const wrapped = tokens[i + 1];
  return wrapped !== undefined && basenameToken(wrapped).toLowerCase() === "sleep";
}

function isReadOnlyGhApiArgs(args: ReadonlyArray<string>): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (
      arg === "-f" ||
      arg === "-F" ||
      arg === "--field" ||
      arg === "--raw-field" ||
      arg === "--input" ||
      arg.startsWith("-f") ||
      arg.startsWith("-F") ||
      arg.startsWith("--field=") ||
      arg.startsWith("--raw-field=") ||
      arg.startsWith("--input=")
    ) {
      return false;
    }
    if (arg === "-X" || arg === "--method") {
      const method = (args[i + 1] ?? "").toUpperCase();
      if (method !== "GET" && method !== "HEAD") return false;
      i += 1;
      continue;
    }
    if (arg.startsWith("-X") && arg.length > 2) {
      const method = arg.slice(2).toUpperCase();
      if (method !== "GET" && method !== "HEAD") return false;
      continue;
    }
    if (arg.startsWith("--method=")) {
      const method = arg.slice("--method=".length).toUpperCase();
      if (method !== "GET" && method !== "HEAD") return false;
    }
  }
  return true;
}

function isReadOnlyGhCommand(tokens: ReadonlyArray<string>): boolean {
  if (tokens[0] === undefined || basenameToken(tokens[0]).toLowerCase() !== "gh") {
    return false;
  }
  const args: Array<string> = [];
  for (let i = 1; i < tokens.length; i++) {
    const arg = tokens[i]!;
    if (arg === "-R" || arg === "--repo") {
      i += 1;
      continue;
    }
    if (arg.startsWith("-R") || arg.startsWith("--repo=")) {
      continue;
    }
    args.push(arg);
  }
  const sub = args[0]?.toLowerCase();
  if (sub === undefined) return false;
  if (sub === "api") {
    return isReadOnlyGhApiArgs(args.slice(1));
  }
  const action = args[1]?.toLowerCase();
  return action !== undefined && (GH_READ_SUBCOMMANDS[sub]?.has(action) ?? false);
}

function classifyShellCommand(raw: string): {
  readonly firstWord: string;
  readonly isWaitCall: boolean;
  readonly waitsOrPolls: boolean;
} {
  const lists = parseShellLists(raw.trim());
  const firstToken = lists[0]?.[0]?.[0];
  const firstWord =
    firstToken === undefined ? "shell" : sanitizeBreakerWord(basenameToken(firstToken), "shell");
  const isWaitCall = lists.length === 1 && lists[0]!.length === 1 && isSleepCommand(lists[0]![0]!);
  const waitsOrPolls = lists.some((pipeline) =>
    pipeline.some((segment) => {
      const tokens = stripShellOpeners(segment);
      return isSleepCommand(tokens) || isReadOnlyGhCommand(tokens);
    }),
  );
  return { firstWord, isWaitCall, waitsOrPolls };
}

/** Drops a leading `(`, `{`, `do`, `then` and the like, so `(gh pr checks 1` reads as `gh`. */
function stripShellOpeners(tokens: ReadonlyArray<string>): ReadonlyArray<string> {
  let i = 0;
  while (i < tokens.length && SHELL_OPENERS.has(tokens[i]!)) i += 1;
  const first = tokens[i];
  if (first === undefined) return [];
  return [first.replace(/^\(+/, ""), ...tokens.slice(i + 1)];
}

/**
 * A blocking thread wait that ran out its time. Each one takes the whole
 * timeout, so a parent waiting on a long child is not a loop. A wait that
 * returns at once, or asks for under ten seconds, still counts.
 */
function isTimedOutBlockingWait(toolName: string, input: unknown, output: unknown): boolean {
  if (toolName !== "t3_thread_wait") return false;
  if (!/timedOut\\*"\s*:\s*true/.test(canonicalSerialize(output))) return false;
  const timeout = /timeoutMs\\*"\s*:\s*(\d+)/.exec(canonicalSerialize(input));
  return timeout === null || Number(timeout[1]) >= MIN_BLOCKING_WAIT_MS;
}

function canonicalSerialize(value: unknown, seen = new WeakSet<object>(), depth = 0): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  const kind = typeof value;
  if (kind === "string") return JSON.stringify(value);
  if (kind === "number" || kind === "boolean") return String(value);
  if (kind === "bigint") return `${value.toString()}n`;
  if (kind !== "object") return JSON.stringify(String(value));

  const obj = value as object;
  if (seen.has(obj) || depth > 24) {
    return '"[Circular]"';
  }
  seen.add(obj);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((entry) => canonicalSerialize(entry, seen, depth + 1)).join(",")}]`;
    }
    if (value instanceof Date) {
      return JSON.stringify(value.toISOString());
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: Array<string> = [];
    for (const key of keys) {
      const entry = record[key];
      if (entry === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalSerialize(entry, seen, depth + 1)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}

interface ToolObservation {
  readonly label: string;
  readonly isWaitCall: boolean;
  readonly waitsOrPolls: boolean;
  /** Marks the streak as waiting but never counts toward stopping the run. */
  readonly isTimedOutWait?: boolean;
  readonly signaturePayload: unknown;
}

function extractSettledToolObservation(item: OrchestrationV2TurnItem): ToolObservation | null {
  if (item.status !== "completed" && item.status !== "failed") {
    return null;
  }

  switch (item.type) {
    case "command_execution": {
      const classified = classifyShellCommand(item.input);
      return {
        label: `command "${classified.firstWord}"`,
        isWaitCall: classified.isWaitCall,
        waitsOrPolls: classified.waitsOrPolls,
        signaturePayload: {
          type: "command_execution",
          input: item.input,
          status: item.status,
          exitCode: item.exitCode,
          output: item.output,
        },
      };
    }
    case "dynamic_tool": {
      const toolName = normalizeToolName(item.toolName);
      const isWaitTool = WAIT_AND_STATUS_TOOLS.has(toolName);
      return {
        label: `tool "${sanitizeBreakerWord(item.toolName ?? "dynamic_tool", "dynamic_tool")}"`,
        isWaitCall: isWaitTool,
        waitsOrPolls: isWaitTool,
        isTimedOutWait: isTimedOutBlockingWait(toolName, item.input, item.output),
        signaturePayload: {
          type: "dynamic_tool",
          toolName: item.toolName,
          input: item.input,
          status: item.status,
          output: item.output,
        },
      };
    }
    case "file_search":
      return {
        label: "file_search",
        isWaitCall: false,
        waitsOrPolls: false,
        signaturePayload: {
          type: "file_search",
          pattern: item.pattern,
          status: item.status,
          results: item.results,
        },
      };
    case "web_search":
      return {
        label: "web_search",
        isWaitCall: false,
        waitsOrPolls: false,
        signaturePayload: {
          type: "web_search",
          patterns: item.patterns,
          status: item.status,
          results: item.results,
        },
      };
    case "file_change":
      return {
        label: "file_change",
        isWaitCall: false,
        waitsOrPolls: false,
        signaturePayload: {
          type: "file_change",
          fileName: item.fileName,
          additions: item.additions,
          deletions: item.deletions,
          diffStr: item.diffStr,
          oldStr: item.oldStr,
          newStr: item.newStr,
          changes: item.changes,
          status: item.status,
        },
      };
    default:
      return null;
  }
}

/**
 * Per-run circuit breaker for local-model turns.
 *
 * Tracks consecutive settled tool calls in a single root run. Identical calls
 * with identical results trip at 5 by default, or at 30 when anything in the
 * streak or between its repeats waits or polls (wait/status tools, sleep
 * segments, or read-only `gh` status reads). A blocking thread wait that ran
 * out its time never counts.
 */
export class LocalToolRepeatBreaker {
  private readonly limit: number;
  private readonly waitingLimit: number;
  private readonly seenSettledItemIds = new Set<string>();
  private lastDigest: string | null = null;
  private streak = 0;
  private streakWaited = false;
  private waitedSinceLast = false;
  private lastWaitDigest: string | null = null;
  private waitStreak = 0;

  constructor(limit = DEFAULT_LOCAL_TOOL_REPEAT_LIMIT) {
    this.limit = Math.max(2, Math.floor(limit));
    this.waitingLimit = Math.max(this.limit, DEFAULT_LOCAL_WAITING_REPEAT_LIMIT);
  }

  record(item: OrchestrationV2TurnItem): LocalToolRepeatTrip | null {
    const observation = extractSettledToolObservation(item);
    if (observation === null) {
      return null;
    }
    if (this.seenSettledItemIds.has(item.id)) {
      return null;
    }
    this.seenSettledItemIds.add(item.id);

    const digest = NodeCrypto.createHash("sha256")
      .update(canonicalSerialize(observation.signaturePayload))
      .digest("hex");

    if (observation.isWaitCall) {
      this.waitedSinceLast = true;
      if (observation.isTimedOutWait === true) {
        this.lastWaitDigest = null;
        this.waitStreak = 0;
        return null;
      }
      if (digest === this.lastWaitDigest) {
        this.waitStreak += 1;
      } else {
        this.lastWaitDigest = digest;
        this.waitStreak = 1;
      }
      if (this.waitStreak < this.waitingLimit) {
        return null;
      }
      return {
        count: this.waitStreak,
        command: observation.label,
        reason: `Stopped after ${this.waitStreak} identical calls to ${observation.label} with the same result.`,
      };
    }

    this.lastWaitDigest = null;
    this.waitStreak = 0;

    if (digest === this.lastDigest) {
      this.streak += 1;
      if (this.waitedSinceLast || observation.waitsOrPolls) {
        this.streakWaited = true;
      }
    } else {
      this.lastDigest = digest;
      this.streak = 1;
      this.streakWaited = observation.waitsOrPolls;
    }
    this.waitedSinceLast = false;

    const effectiveLimit = this.streakWaited ? this.waitingLimit : this.limit;
    if (this.streak < effectiveLimit) {
      return null;
    }

    return {
      count: this.streak,
      command: observation.label,
      reason: `Stopped after ${this.streak} identical calls to ${observation.label} with the same result.`,
    };
  }
}
