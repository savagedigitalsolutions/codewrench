/**
 * Helpers for the Claude config directory, which is the whole account identity:
 * Claude Code keeps one login per directory, and an empty setting falls back to
 * the default `~/.claude`. Two instances that resolve to the same directory use
 * the same subscription, so settings compare resolved paths rather than the
 * text the user typed.
 */

const DEFAULT_CLAUDE_CONFIG_DIR = "~/.claude";

function isWindowsClaudePlatform(platformOs: string | null | undefined): boolean {
  return (platformOs ?? "").toLowerCase().startsWith("win");
}

/**
 * Compares resolved paths from the server. Case and separator differences are
 * not meaningful on Windows, and a trailing separator never changes the folder.
 */
export function normalizeClaudeConfigDirPath(
  value: string,
  platformOs: string | null | undefined,
): string {
  let normalized = value.trim().replace(/\\/g, "/");
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return isWindowsClaudePlatform(platformOs) ? normalized.toLowerCase() : normalized;
}

/** An empty setting is the default Claude directory, not "unset". */
export function effectiveClaudeConfigDir(
  value: string,
  platformOs: string | null | undefined,
): string {
  const trimmed = value.trim();
  return normalizeClaudeConfigDirPath(
    trimmed.length === 0 ? DEFAULT_CLAUDE_CONFIG_DIR : trimmed,
    platformOs,
  );
}

export interface ClaudeInstanceConfigDir {
  readonly instanceId: string;
  readonly displayName: string;
  readonly enabled: boolean;
  /** Resolved `runtimePaths.homePath` from the server, not the raw setting. */
  readonly homePath: string | null;
}

/**
 * The first other enabled Claude instance that resolves to the same directory.
 * A disabled instance cannot spend the account, so it does not count.
 */
export function findSharedClaudeConfigDir(input: {
  readonly instanceId: string;
  readonly homePath: string | null;
  readonly instances: ReadonlyArray<ClaudeInstanceConfigDir>;
  readonly platformOs: string | null | undefined;
}): string | null {
  const { instanceId, homePath, instances, platformOs } = input;
  if (!homePath) return null;
  const own = normalizeClaudeConfigDirPath(homePath, platformOs);
  for (const instance of instances) {
    if (instance.instanceId === instanceId || !instance.enabled || !instance.homePath) continue;
    if (normalizeClaudeConfigDirPath(instance.homePath, platformOs) === own) {
      return instance.displayName;
    }
  }
  return null;
}

/**
 * A directory that no configured instance uses yet. Starting at `.claude-2`
 * keeps the suggestion readable; taking the next free number avoids handing
 * back a directory that is already the account the user is trying to leave.
 */
export function suggestClaudeConfigDir(input: {
  readonly existingDirs: ReadonlyArray<string>;
  readonly platformOs: string | null | undefined;
}): string {
  const taken = new Set(
    input.existingDirs.map((value) => effectiveClaudeConfigDir(value, input.platformOs)),
  );
  for (let index = 2; index < 100; index += 1) {
    const candidate = `~/.claude-${index}`;
    if (!taken.has(normalizeClaudeConfigDirPath(candidate, input.platformOs))) return candidate;
  }
  return "~/.claude-alt";
}

function shellConfigDir(configDir: string, platformOs: string | null | undefined): string {
  const trimmed = configDir.trim() || DEFAULT_CLAUDE_CONFIG_DIR;
  if (!isWindowsClaudePlatform(platformOs)) return trimmed;
  const path = trimmed.replace(/\//g, "\\");
  if (path === "~") return "$HOME";
  if (path.startsWith("~\\")) return `$HOME\\${path.slice(2)}`;
  return path;
}

/**
 * A bare `claude` keeps the command readable. A configured absolute path is
 * quoted, because the CLI is often installed somewhere the user's shell does
 * not have on PATH.
 */
function shellExecutable(
  binaryPath: string | null | undefined,
  platformOs: string | null | undefined,
): string {
  const trimmed = binaryPath?.trim() ?? "";
  if (trimmed.length === 0 || !/[\\/]/.test(trimmed)) return "claude";
  return isWindowsClaudePlatform(platformOs) ? `& "${trimmed}"` : `"${trimmed}"`;
}

/**
 * The command that creates a login in `configDir`. It runs on the environment's
 * machine, in the shell that machine uses.
 */
export function claudeSignInCommand(input: {
  readonly configDir: string;
  readonly platformOs: string | null | undefined;
  readonly binaryPath?: string | null | undefined;
}): string {
  const configDir = shellConfigDir(input.configDir, input.platformOs);
  const executable = shellExecutable(input.binaryPath, input.platformOs);
  return isWindowsClaudePlatform(input.platformOs)
    ? `$env:CLAUDE_CONFIG_DIR="${configDir}"; ${executable} auth login`
    : `CLAUDE_CONFIG_DIR=${configDir} ${executable} auth login`;
}
