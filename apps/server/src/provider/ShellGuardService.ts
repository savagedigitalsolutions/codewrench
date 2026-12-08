// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export type ShellGuardRuleId =
  | "worktree-bounds"
  | "protected-path"
  | "destructive-shell"
  | "prod-deploy"
  | "secret-in-command"
  | "client-send";

export type ShellGuardVerdict =
  | { readonly decision: "allow" }
  | {
      readonly decision: "deny";
      readonly rule: ShellGuardRuleId;
      readonly reason: string;
    };

export interface ShellGuardConfig {
  /** Active workspace root (worktree or project checkout). */
  readonly workspaceCwd?: string | null;
  /** Explicit main checkout root; auto-derived when workspaceCwd is a worktree path. */
  readonly mainCheckoutRoot?: string | null;
  /** Additional protected paths that must never be written to. */
  readonly protectedPaths?: ReadonlyArray<string>;
  /** Override to permit production Vercel deployments (`vercel --prod`). */
  readonly allowProdDeploy?: boolean;
  /**
   * Protected outbound messaging/email endpoints blocked for raw curl/CLI sends.
   * When omitted, falls back to `CODEWRENCH_GUARD_BLOCKED_CLIENT_SEND_ENDPOINTS`
   * merged with built-in outbound email/messaging send endpoints.
   * Pass an empty array `[]` to disable client-send endpoint blocking.
   */
  readonly blockedClientSendEndpoints?: ReadonlyArray<string>;
  /** Environment override for deterministic evaluation and testing. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Home directory override for deterministic path expansion. */
  readonly homeDir?: string;
}

export interface ShellCommandEvaluationInput {
  readonly command: string;
  readonly cwd?: string | null;
}

const DEFAULT_PROTECTED_CLIENT_SEND_ENDPOINTS: ReadonlyArray<string> = [
  "public.missiveapp.com/v1/messages",
  "public.missiveapp.com/v1/drafts",
  "api.instantly.ai",
  "api.sendgrid.com/v3/mail/send",
  "api.resend.com/emails",
  "api.postmarkapp.com/email",
  "api.mailgun.net",
  "api.twilio.com",
  "gmail.googleapis.com/gmail/v1/users/me/messages/send",
];

const INLINE_SECRET_PATTERNS: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> =
  [
    { label: "AWS access key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
    { label: "Stripe live secret key", pattern: /\b(?:sk|rk)_live_[0-9a-zA-Z]{16,}\b/ },
    { label: "Anthropic API key", pattern: /\bsk-ant-[a-zA-Z0-9_-]{16,}\b/ },
    { label: "OpenAI project API key", pattern: /\bsk-proj-[a-zA-Z0-9_-]{16,}\b/ },
    {
      label: "GitHub token",
      pattern:
        /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,})\b/,
    },
  ];

const CW_RELEASE_SEGMENT_PATTERN = /(?:^|[\\/])cw-release-[^\\/\s"'`]+(?:[\\/]|$)/i;
const STATE_DB_SUFFIX_PATTERN =
  /(?:^|[\\/])\.(?:codewrench|t3)[\\/]userdata[\\/]statev2\.sqlite(?:-wal|-shm)?$/i;
const STATE_DB_INLINE_PATTERN =
  /(?:~|\$HOME|\$\{HOME\}|[\\/][^\\/\s"'`]*)[\\/]\.(?:codewrench|t3)[\\/]userdata[\\/]statev2\.sqlite(?:-wal|-shm)?\b/i;

const PUBLISH_GIT_PATTERN =
  /\bgit\b(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--git-dir(?:=|\s+)\S+|--work-tree(?:=|\s+)\S+|-\S+))*\s+(?:commit|push)\b/;
const PUBLISH_GH_PATTERN =
  /\bgh\b\s+(?:pr\s+(?:create|edit|comment)|issue\s+(?:create|edit|comment)|release\s+create)\b/;

const MUTATING_GIT_SUBCOMMANDS = new Set([
  "add",
  "am",
  "apply",
  "cherry-pick",
  "checkout",
  "clean",
  "commit",
  "merge",
  "mv",
  "pull",
  "push",
  "rebase",
  "reset",
  "restore",
  "revert",
  "rm",
  "stash",
  "switch",
]);

const MUTATING_SHELL_COMMANDS = new Set([
  "chmod",
  "chown",
  "cp",
  "dd",
  "install",
  "ln",
  "mkdir",
  "mv",
  "patch",
  "rm",
  "rmdir",
  "sqlite3",
  "tee",
  "touch",
  "truncate",
]);

const HTTP_CLI_COMMANDS = new Set(["curl", "http", "httpie", "wget", "xh"]);
const MAIL_CLI_COMMANDS = new Set(["mailx", "msmtp", "mutt", "sendmail"]);

interface ResolvedConfig {
  readonly workspaceCwd: string | undefined;
  readonly mainCheckoutRoot: string | undefined;
  readonly protectedPaths: ReadonlyArray<string>;
  readonly allowProdDeploy: boolean;
  readonly blockedClientSendEndpoints: ReadonlyArray<string>;
  readonly hasExplicitClientSendConfig: boolean;
  readonly homeDir: string;
}

function isTruthyEnv(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function expandHomePath(rawPath: string, homeDir: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return NodePath.join(homeDir, trimmed.slice(2));
  }
  if (trimmed === "$HOME" || trimmed === "${HOME}") return homeDir;
  if (trimmed.startsWith("$HOME/") || trimmed.startsWith("$HOME\\")) {
    return NodePath.join(homeDir, trimmed.slice(6));
  }
  if (trimmed.startsWith("${HOME}/") || trimmed.startsWith("${HOME}\\")) {
    return NodePath.join(homeDir, trimmed.slice(8));
  }
  return trimmed;
}

function normalizePath(rawPath: string, baseDir: string | undefined, homeDir: string): string {
  const expanded = expandHomePath(rawPath, homeDir);
  if (NodePath.isAbsolute(expanded)) {
    return NodePath.resolve(expanded);
  }
  return baseDir ? NodePath.resolve(baseDir, expanded) : NodePath.resolve(expanded);
}

function isPathWithinRoot(candidatePath: string, rootPath: string): boolean {
  const relative = NodePath.relative(NodePath.resolve(rootPath), NodePath.resolve(candidatePath));
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relative))
  );
}

function deriveMainCheckoutRoot(workspaceCwd: string): string | undefined {
  const normalized = NodePath.resolve(workspaceCwd);
  const patterns = [
    /^(.+)--worktrees(?:[\\/][^\\/]+(?:[\\/].*)?)?$/,
    /^(.+)[\\/]\.worktrees(?:[\\/][^\\/]+(?:[\\/].*)?)?$/,
    /^(.+)-worktrees(?:[\\/][^\\/]+(?:[\\/].*)?)?$/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(normalized);
    const root = match?.[1]?.trim();
    if (root && root.length > 0 && root !== normalized) {
      return NodePath.resolve(root);
    }
  }
  return undefined;
}

function parseEndpointList(raw: string | undefined): ReadonlyArray<string> {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function normalizeEndpointPattern(endpoint: string): string {
  return endpoint
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
}

function resolveConfig(config?: ShellGuardConfig): ResolvedConfig {
  const env = config?.env ?? process.env;
  const homeDir = NodePath.resolve(config?.homeDir ?? env.HOME ?? NodeOS.homedir());
  const rawWorkspace = config?.workspaceCwd?.trim();
  const workspaceCwd =
    rawWorkspace && rawWorkspace.length > 0
      ? normalizePath(rawWorkspace, undefined, homeDir)
      : undefined;
  const rawMainCheckout = config?.mainCheckoutRoot?.trim();
  const mainCheckoutRoot =
    rawMainCheckout && rawMainCheckout.length > 0
      ? normalizePath(rawMainCheckout, undefined, homeDir)
      : workspaceCwd
        ? deriveMainCheckoutRoot(workspaceCwd)
        : undefined;
  const protectedPaths = (config?.protectedPaths ?? [])
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => normalizePath(entry, undefined, homeDir));
  const allowProdDeploy = config?.allowProdDeploy ?? isTruthyEnv(env.CODEWRENCH_ALLOW_PROD_DEPLOY);

  const envEndpoints = parseEndpointList(env.CODEWRENCH_GUARD_BLOCKED_CLIENT_SEND_ENDPOINTS);
  const hasExplicitClientSendConfig =
    config?.blockedClientSendEndpoints !== undefined || envEndpoints.length > 0;
  const rawEndpoints =
    config?.blockedClientSendEndpoints !== undefined
      ? config.blockedClientSendEndpoints
      : [...DEFAULT_PROTECTED_CLIENT_SEND_ENDPOINTS, ...envEndpoints];
  const blockedClientSendEndpoints = Array.from(
    new Set(rawEndpoints.map(normalizeEndpointPattern).filter((entry) => entry.length > 0)),
  );

  return {
    workspaceCwd,
    mainCheckoutRoot,
    protectedPaths,
    allowProdDeploy,
    blockedClientSendEndpoints,
    hasExplicitClientSendConfig,
    homeDir,
  };
}

function deny(rule: ShellGuardRuleId, reason: string): ShellGuardVerdict {
  return { decision: "deny", rule, reason };
}

function checkProtectedPath(
  normalizedPath: string,
  config: ResolvedConfig,
): ShellGuardVerdict | undefined {
  if (CW_RELEASE_SEGMENT_PATTERN.test(normalizedPath)) {
    return deny(
      "protected-path",
      `Blocked write targeting protected active release directory (cw-release-*): ${normalizedPath}.`,
    );
  }

  const codewrenchStateDb = NodePath.join(
    config.homeDir,
    ".codewrench",
    "userdata",
    "statev2.sqlite",
  );
  const t3StateDb = NodePath.join(config.homeDir, ".t3", "userdata", "statev2.sqlite");
  if (
    STATE_DB_SUFFIX_PATTERN.test(normalizedPath) ||
    normalizedPath === codewrenchStateDb ||
    normalizedPath === `${codewrenchStateDb}-wal` ||
    normalizedPath === `${codewrenchStateDb}-shm` ||
    normalizedPath === t3StateDb ||
    normalizedPath === `${t3StateDb}-wal` ||
    normalizedPath === `${t3StateDb}-shm`
  ) {
    return deny(
      "protected-path",
      "Blocked write targeting protected CodeWrench state database (statev2.sqlite).",
    );
  }

  for (const protectedRoot of config.protectedPaths) {
    if (isPathWithinRoot(normalizedPath, protectedRoot)) {
      return deny("protected-path", `Blocked write targeting protected path: ${protectedRoot}.`);
    }
  }

  if (
    config.mainCheckoutRoot !== undefined &&
    config.workspaceCwd !== undefined &&
    isPathWithinRoot(normalizedPath, config.mainCheckoutRoot) &&
    !isPathWithinRoot(normalizedPath, config.workspaceCwd)
  ) {
    return deny(
      "worktree-bounds",
      `Blocked write targeting main checkout (${config.mainCheckoutRoot}) outside assigned worktree (${config.workspaceCwd}).`,
    );
  }

  return undefined;
}

/**
 * Split a shell command string into top-level segments separated by `;`, `&&`, `||`, `|`, or newlines,
 * preserving quoted substrings.
 */
function splitShellSegments(command: string): ReadonlyArray<string> {
  const segments: Array<string> = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const next = command[i + 1];
    if (ch === "\n" || ch === ";") {
      if (current.trim().length > 0) segments.push(current.trim());
      current = "";
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (current.trim().length > 0) segments.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    if (ch === "|") {
      if (current.trim().length > 0) segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }

  if (current.trim().length > 0) {
    segments.push(current.trim());
  }
  return segments;
}

/** Tokenize a single shell segment, stripping outer quotes from tokens. */
function tokenizeSegment(segment: string): ReadonlyArray<string> {
  const tokens: Array<string> = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }

  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

/** Strip leading environment assignments and wrapper commands (`sudo`, `env`, `command`, `time`). */
function unwrapLeadingTokens(tokens: ReadonlyArray<string>): {
  readonly command: string | undefined;
  readonly args: ReadonlyArray<string>;
  readonly envCwd?: string;
} {
  let index = 0;
  let envCwd: string | undefined;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index += 1;
      continue;
    }
    if (token === "sudo" || token === "command" || token === "time" || token === "nohup") {
      index += 1;
      while (index < tokens.length && tokens[index]!.startsWith("-")) {
        const flag = tokens[index]!;
        index += 1;
        if ((flag === "-u" || flag === "-g") && index < tokens.length) {
          index += 1;
        }
      }
      continue;
    }
    if (token === "env") {
      index += 1;
      while (index < tokens.length) {
        const arg = tokens[index]!;
        if (arg === "-C" && index + 1 < tokens.length) {
          envCwd = tokens[index + 1];
          index += 2;
          continue;
        }
        if (arg.startsWith("--chdir=")) {
          envCwd = arg.slice("--chdir=".length);
          index += 1;
          continue;
        }
        if (arg.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  const command = tokens[index];
  return {
    command: command ? NodePath.basename(command) : undefined,
    args: tokens.slice(index + 1),
    ...(envCwd ? { envCwd } : {}),
  };
}

function parseGitInvocation(args: ReadonlyArray<string>): {
  readonly subcommand: string | undefined;
  readonly subcommandArgs: ReadonlyArray<string>;
  readonly gitCwd: string | undefined;
} {
  let index = 0;
  let gitCwd: string | undefined;
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === "-C" && index + 1 < args.length) {
      gitCwd = args[index + 1];
      index += 2;
      continue;
    }
    if (arg.startsWith("-C") && arg.length > 2) {
      gitCwd = arg.slice(2);
      index += 1;
      continue;
    }
    if (arg === "--work-tree" && index + 1 < args.length) {
      gitCwd = args[index + 1];
      index += 2;
      continue;
    }
    if (arg.startsWith("--work-tree=")) {
      gitCwd = arg.slice("--work-tree=".length);
      index += 1;
      continue;
    }
    if (arg === "-c" || arg === "--git-dir" || arg === "--namespace") {
      index += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      index += 1;
      continue;
    }
    return {
      subcommand: arg,
      subcommandArgs: args.slice(index + 1),
      gitCwd,
    };
  }
  return { subcommand: undefined, subcommandArgs: [], gitCwd };
}

function isRmRecursiveForce(args: ReadonlyArray<string>): boolean {
  let recursive = false;
  let force = false;
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "--recursive") {
      recursive = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg.startsWith("-") && !arg.startsWith("--")) {
      const flags = new Set(arg.slice(1));
      if (flags.has("r") || flags.has("R")) recursive = true;
      if (flags.has("f")) force = true;
    }
  }
  return recursive && force;
}

function isGitForcePush(subcommandArgs: ReadonlyArray<string>): boolean {
  let positionalCount = 0;
  for (const arg of subcommandArgs) {
    if (arg === "--") break;
    if (arg === "--force" || arg === "-f") {
      return true;
    }
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.slice(1).includes("f")) {
      return true;
    }
    if (!arg.startsWith("-")) {
      positionalCount += 1;
      // Second+ positional argument in `git push <remote> +<refspec>` is a force refspec.
      if (positionalCount >= 2 && arg.startsWith("+")) {
        return true;
      }
    }
  }
  return false;
}

function isGitResetHard(subcommandArgs: ReadonlyArray<string>): boolean {
  return subcommandArgs.some((arg) => arg === "--hard");
}

function isVercelProdDeploy(command: string | undefined, args: ReadonlyArray<string>): boolean {
  if (!command) return false;
  let vercelArgs: ReadonlyArray<string> | undefined;
  if (command === "vercel") {
    vercelArgs = args;
  } else if (
    (command === "npx" || command === "pnpx" || command === "bunx" || command === "yarn") &&
    args[0] === "vercel"
  ) {
    vercelArgs = args.slice(1);
  } else if (command === "pnpm" && args[0] === "dlx" && args[1] === "vercel") {
    vercelArgs = args.slice(2);
  } else if (command === "pnpm" && (args[0] === "exec" || args[0] === "vercel")) {
    vercelArgs =
      args[0] === "exec" && args[1] === "vercel"
        ? args.slice(2)
        : args[0] === "vercel"
          ? args.slice(1)
          : undefined;
  }
  if (!vercelArgs) return false;

  for (let i = 0; i < vercelArgs.length; i += 1) {
    const arg = vercelArgs[i]!;
    if (arg === "--prod" || arg === "--target=production") {
      return true;
    }
    if (arg === "--target" && vercelArgs[i + 1] === "production") {
      return true;
    }
  }
  return false;
}

function checkInlineSecrets(command: string): ShellGuardVerdict | undefined {
  if (!PUBLISH_GIT_PATTERN.test(command) && !PUBLISH_GH_PATTERN.test(command)) {
    return undefined;
  }
  for (const { label, pattern } of INLINE_SECRET_PATTERNS) {
    if (pattern.test(command)) {
      return deny(
        "secret-in-command",
        `Blocked command containing an inline ${label}. Remove secrets from command arguments before committing, pushing, or creating PRs.`,
      );
    }
  }
  return undefined;
}

function extractRedirectTargets(segment: string): ReadonlyArray<string> {
  const targets: Array<string> = [];
  const regex = /(?:^|[\s])(?:[012]?>{1,2}|&>{1,2}|>\|)\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g;
  for (const match of segment.matchAll(regex)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!raw || raw === "/dev/null" || raw.startsWith("&")) continue;
    targets.push(raw);
  }
  return targets;
}

function isMutatingCommand(command: string | undefined, args: ReadonlyArray<string>): boolean {
  if (!command) return false;
  if (MUTATING_SHELL_COMMANDS.has(command)) return true;
  if (command === "sed" || command === "perl") {
    return args.some((arg) => arg === "-i" || arg.startsWith("-i") || arg === "--in-place");
  }
  if (command === "git") {
    const git = parseGitInvocation(args);
    if (git.subcommand && MUTATING_GIT_SUBCOMMANDS.has(git.subcommand)) {
      return true;
    }
    if (
      git.subcommand === "branch" &&
      git.subcommandArgs.some(
        (arg) => /^-[dDmM]$/.test(arg) || arg === "--delete" || arg === "--move",
      )
    ) {
      return true;
    }
  }
  return false;
}

function extractMutatedPathTokens(
  command: string | undefined,
  args: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (command === "cp") {
    const targetDirIndex = args.findIndex((arg) => arg === "-t" || arg === "--target-directory");
    if (targetDirIndex !== -1 && args[targetDirIndex + 1]) {
      return [args[targetDirIndex + 1]!];
    }
    const targetDirEq = args.find((arg) => arg.startsWith("--target-directory="));
    if (targetDirEq) {
      return [targetDirEq.slice("--target-directory=".length)];
    }
    const positionals = args.filter((arg) => !arg.startsWith("-"));
    return positionals.length > 0 ? [positionals[positionals.length - 1]!] : [];
  }

  const candidates: Array<string> = [];
  for (const arg of args) {
    if (arg.startsWith("-") && arg.includes("=")) {
      const value = arg.slice(arg.indexOf("=") + 1);
      if (value.length > 0) candidates.push(value);
      continue;
    }
    if (arg.startsWith("-")) continue;
    if (
      arg.includes("/") ||
      arg.includes("\\") ||
      arg.startsWith("~") ||
      arg.startsWith("$HOME") ||
      arg.startsWith("${HOME}") ||
      arg.includes("cw-release-") ||
      arg.includes("statev2.sqlite")
    ) {
      candidates.push(arg);
    }
  }
  return candidates;
}

function checkClientSendSegment(
  segment: string,
  command: string | undefined,
  args: ReadonlyArray<string>,
  config: ResolvedConfig,
): ShellGuardVerdict | undefined {
  if (config.blockedClientSendEndpoints.length === 0) {
    return undefined;
  }
  if (!command) return undefined;

  if (MAIL_CLI_COMMANDS.has(command) && config.hasExplicitClientSendConfig) {
    return deny(
      "client-send",
      `Blocked raw CLI mail send (${command}) while client-send guard is active.`,
    );
  }

  if (!HTTP_CLI_COMMANDS.has(command)) {
    return undefined;
  }

  const lowerSegment = segment.toLowerCase();
  const matchedEndpoint = config.blockedClientSendEndpoints.find((endpoint) =>
    lowerSegment.includes(endpoint),
  );
  if (!matchedEndpoint) {
    return undefined;
  }

  // Require a mutating/send HTTP operation so read-only GET probes are not falsely blocked.
  const isSend =
    args.some((arg, index) => {
      const lower = arg.toLowerCase();
      if (
        arg === "-d" ||
        lower.startsWith("--data") ||
        lower === "--json" ||
        arg === "-F" ||
        lower === "--form" ||
        lower === "--post-data" ||
        lower === "--post-file" ||
        lower === "post" ||
        lower === "put" ||
        lower === "patch"
      ) {
        return true;
      }
      if (arg === "-X" || lower === "--request" || lower === "--method") {
        const method = args[index + 1]?.toUpperCase();
        return method === "POST" || method === "PUT" || method === "PATCH";
      }
      if (arg.startsWith("-X") && arg.length > 2) {
        const method = arg.slice(2).toUpperCase();
        return method === "POST" || method === "PUT" || method === "PATCH";
      }
      return false;
    }) || lowerSegment.includes("/send");

  if (!isSend) {
    return undefined;
  }

  return deny(
    "client-send",
    `Blocked raw ${command} send to protected messaging/email endpoint (${matchedEndpoint}).`,
  );
}

/**
 * Evaluate whether a file write targeting `targetPath` is allowed under the active
 * worktree bounds and protected-path guardrails.
 */
export function evaluateFileWrite(
  targetPath: string,
  config?: ShellGuardConfig,
): ShellGuardVerdict {
  const trimmed = targetPath.trim();
  if (trimmed.length === 0) {
    return deny("worktree-bounds", "Blocked file write with an empty target path.");
  }

  const resolved = resolveConfig(config);
  const normalizedTarget = normalizePath(trimmed, resolved.workspaceCwd, resolved.homeDir);

  const protectedVerdict = checkProtectedPath(normalizedTarget, resolved);
  if (protectedVerdict !== undefined) {
    return protectedVerdict;
  }

  if (
    resolved.workspaceCwd !== undefined &&
    !isPathWithinRoot(normalizedTarget, resolved.workspaceCwd)
  ) {
    return deny(
      "worktree-bounds",
      `Blocked file write outside workspace bounds (${resolved.workspaceCwd}): ${normalizedTarget}.`,
    );
  }

  return { decision: "allow" };
}

/**
 * Evaluate whether a shell command is allowed under the server-side shell guardrails:
 * worktree/path bounds, destructive shell ops, prod deploy guard, inline secret scan,
 * and client-send shell guard.
 */
export function evaluateShellCommand(
  input: ShellCommandEvaluationInput,
  config?: ShellGuardConfig,
): ShellGuardVerdict {
  const command = input.command.trim();
  if (command.length === 0) {
    return { decision: "allow" };
  }

  const resolved = resolveConfig(config);
  let activeCwd =
    input.cwd && input.cwd.trim().length > 0
      ? normalizePath(input.cwd, resolved.workspaceCwd, resolved.homeDir)
      : resolved.workspaceCwd;

  const secretVerdict = checkInlineSecrets(command);
  if (secretVerdict !== undefined) {
    return secretVerdict;
  }

  const segments = splitShellSegments(command);
  for (const segment of segments) {
    const tokens = tokenizeSegment(segment);
    if (tokens.length === 0) continue;

    const { command: cmd, args, envCwd } = unwrapLeadingTokens(tokens);
    let segmentCwd = envCwd ? normalizePath(envCwd, activeCwd, resolved.homeDir) : activeCwd;

    if (cmd === "cd" && args[0]) {
      activeCwd = normalizePath(args[0], activeCwd, resolved.homeDir);
      continue;
    }

    if (cmd === "rm" && isRmRecursiveForce(args)) {
      return deny("destructive-shell", "Blocked destructive recursive force delete (rm -rf).");
    }

    if (cmd === "git") {
      const git = parseGitInvocation(args);
      if (git.gitCwd) {
        segmentCwd = normalizePath(git.gitCwd, segmentCwd, resolved.homeDir);
      }
      if (git.subcommand === "push" && isGitForcePush(git.subcommandArgs)) {
        return deny("destructive-shell", "Blocked destructive force push (git push --force).");
      }
      if (git.subcommand === "reset" && isGitResetHard(git.subcommandArgs)) {
        return deny("destructive-shell", "Blocked destructive history reset (git reset --hard).");
      }
    }

    if (!resolved.allowProdDeploy && isVercelProdDeploy(cmd, args)) {
      return deny(
        "prod-deploy",
        "Blocked production Vercel deploy (vercel --prod). Explicit override is required.",
      );
    }

    const clientSendVerdict = checkClientSendSegment(segment, cmd, args, resolved);
    if (clientSendVerdict !== undefined) {
      return clientSendVerdict;
    }

    const redirectTargets = extractRedirectTargets(segment);
    const mutatingCmd = isMutatingCommand(cmd, args);
    if (redirectTargets.length > 0 || mutatingCmd) {
      const targetCandidates = [
        ...redirectTargets,
        ...(mutatingCmd ? extractMutatedPathTokens(cmd, args) : []),
      ];

      for (const candidate of targetCandidates) {
        if (CW_RELEASE_SEGMENT_PATTERN.test(candidate)) {
          return deny(
            "protected-path",
            "Blocked mutating shell command targeting protected active release directory (cw-release-*).",
          );
        }
        if (STATE_DB_INLINE_PATTERN.test(candidate)) {
          return deny(
            "protected-path",
            "Blocked mutating shell command targeting protected CodeWrench state database (statev2.sqlite).",
          );
        }
        const normalizedCandidate = normalizePath(candidate, segmentCwd, resolved.homeDir);
        const pathVerdict = checkProtectedPath(normalizedCandidate, resolved);
        if (pathVerdict !== undefined) {
          return pathVerdict;
        }
      }

      if (mutatingCmd && segmentCwd !== undefined) {
        const cwdVerdict = checkProtectedPath(segmentCwd, resolved);
        if (cwdVerdict !== undefined) {
          return cwdVerdict;
        }
      }
    }
  }

  return { decision: "allow" };
}

export const ShellGuardService = {
  evaluateShellCommand,
  evaluateFileWrite,
} as const;
