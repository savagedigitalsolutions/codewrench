const DISABLE_GIT_AUTO_MAINTENANCE_CONFIG: ReadonlyArray<readonly [key: string, value: string]> = [
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
];

export function isGitCommand(command: string): boolean {
  return /^git(?:\.exe)?$/i.test(command.replace(/^.*[\\/]/, ""));
}

/**
 * Append `gc.auto=0` and `maintenance.auto=false` via Git's `GIT_CONFIG_COUNT`
 * environment mechanism so every CodeWrench-spawned Git subprocess disables
 * background/auto GC and maintenance without mutating argv or clobbering any
 * existing `GIT_CONFIG_*` overrides.
 */
export function withDisabledGitAutoMaintenanceEnv(
  overrideEnv?: NodeJS.ProcessEnv,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const rawCount =
    overrideEnv !== undefined && "GIT_CONFIG_COUNT" in overrideEnv
      ? overrideEnv.GIT_CONFIG_COUNT
      : baseEnv.GIT_CONFIG_COUNT;
  const parsedCount =
    rawCount !== undefined && /^\d+$/.test(rawCount.trim()) ? Number.parseInt(rawCount, 10) : 0;
  const existingCount = Number.isSafeInteger(parsedCount) && parsedCount >= 0 ? parsedCount : 0;

  const result: NodeJS.ProcessEnv = {
    ...overrideEnv,
    GIT_CONFIG_COUNT: String(existingCount + DISABLE_GIT_AUTO_MAINTENANCE_CONFIG.length),
  };

  for (const [index, [key, value]] of DISABLE_GIT_AUTO_MAINTENANCE_CONFIG.entries()) {
    result[`GIT_CONFIG_KEY_${existingCount + index}`] = key;
    result[`GIT_CONFIG_VALUE_${existingCount + index}`] = value;
  }

  return result;
}
