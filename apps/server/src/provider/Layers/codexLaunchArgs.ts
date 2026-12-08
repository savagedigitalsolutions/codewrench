import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";

const T3CODE_CODEX_LAUNCH_ARGS_ENV = "T3CODE_CODEX_LAUNCH_ARGS";

/**
 * Top-level `codex` CLI flags that are rejected when placed after the `app-server`
 * subcommand (verified against bundled `codex-cli` 0.156.1–0.169.1:
 * `codex app-server --dangerously-bypass-hook-trust` exits 2, whereas
 * `codex --dangerously-bypass-hook-trust app-server` is accepted).
 *
 * We intentionally do NOT inject `--dangerously-bypass-hook-trust` automatically;
 * only hoist it ahead of `app-server` when explicitly configured in launch args.
 */
const TOP_LEVEL_ONLY_CODEX_FLAGS = new Set(["--dangerously-bypass-hook-trust"]);

export const resolveCodexLaunchArgs = (
  launchArgs?: string,
  environment: NodeJS.ProcessEnv = process.env,
) => environment[T3CODE_CODEX_LAUNCH_ARGS_ENV]?.trim() || launchArgs?.trim() || "";

const codexLaunchArgv = (launchArgs?: string): ReadonlyArray<string> => tokenizeCliArgs(launchArgs);

export const codexAppServerArgs = (launchArgs?: string) => {
  const args = codexLaunchArgv(launchArgs);
  const topLevelArgs: Array<string> = [];
  const subcommandArgs: Array<string> = [];

  for (const arg of args) {
    if (TOP_LEVEL_ONLY_CODEX_FLAGS.has(arg)) {
      topLevelArgs.push(arg);
    } else {
      subcommandArgs.push(arg);
    }
  }

  return [...topLevelArgs, "app-server", ...subcommandArgs];
};

export const codexExecLaunchArgs = (launchArgs?: string) => {
  const args = codexLaunchArgv(launchArgs);
  const execArgs: Array<string> = [];

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) continue;

    if (
      arg === "--strict-config" ||
      arg === "--dangerously-bypass-hook-trust" ||
      arg.startsWith("--config=") ||
      arg.startsWith("-c=")
    ) {
      execArgs.push(arg);
    } else if (arg === "--config" || arg === "-c" || arg === "--enable" || arg === "--disable") {
      const value = args[index + 1];
      if (value !== undefined && !value.startsWith("-")) {
        execArgs.push(arg, value);
        index++;
      }
    } else if (arg.startsWith("--enable=") || arg.startsWith("--disable=")) {
      execArgs.push(arg);
    }
  }

  return execArgs;
};
