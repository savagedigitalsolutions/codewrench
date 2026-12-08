import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts";

const minuteUtc = (iso: string) => {
  const time = Date.parse(iso);
  return Number.isFinite(time)
    ? `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`
    : null;
};

/**
 * Which JavaScript bundle this app is running: the one built into the install, or an
 * over-the-air update by its id and publish time. Shown in Settings so a report can name it.
 */
export function describeAppUpdate(input: {
  readonly updateId: string | null;
  readonly createdAt: Date | null;
  readonly isEmbeddedLaunch: boolean;
}): string {
  if (input.isEmbeddedLaunch || input.updateId === null) return "Built into this install";
  const published = input.createdAt === null ? null : minuteUtc(input.createdAt.toISOString());
  return [input.updateId.slice(0, 8), published].filter(Boolean).join(" · ");
}

/** A server's version and the commit it was built from, e.g. "0.0.21 · 905be72 · 2026-11-10 05:40 UTC". */
export function describeServerBuild(
  environment: Pick<ExecutionEnvironmentDescriptor, "serverVersion" | "serverBuild">,
): string {
  const build = environment.serverBuild;
  if (!build) return environment.serverVersion;
  return [environment.serverVersion, build.commit.slice(0, 7), minuteUtc(build.committedAt)]
    .filter(Boolean)
    .join(" · ");
}
