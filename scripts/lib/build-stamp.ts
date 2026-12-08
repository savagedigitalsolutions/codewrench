// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Build configs read the checkout's commit before an Effect runtime exists.
import * as NodeChildProcess from "node:child_process";

/**
 * The commit a build was made from and when that commit was made. The web bundle (which the Mac
 * and Windows apps ship) and the server both carry it, so an app can tell that the server it
 * talks to runs a newer build than its own screens (2026-11-03: the Mac kept falling behind).
 */
export interface BuildStamp {
  readonly commit: string;
  /** The commit's committer time, ISO 8601. Orders two builds without needing the git history. */
  readonly committedAt: string;
}

type Environment = Readonly<Record<string, string | undefined>>;
type Git = (args: ReadonlyArray<string>) => string;

const COMMIT = /^[0-9a-f]{40}$/u;

const runGit =
  (cwd: string): Git =>
  (args) =>
    NodeChildProcess.execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();

/**
 * `CODEWRENCH_BUILD_COMMIT` names the commit when the build does not run in a checkout of it;
 * otherwise HEAD. Null when neither can be read (a source archive): such a build stays silent.
 */
export function resolveBuildStamp({
  cwd = process.cwd(),
  env = process.env,
  git = runGit(cwd),
}: {
  readonly cwd?: string;
  readonly env?: Environment;
  readonly git?: Git;
} = {}): BuildStamp | null {
  try {
    const named = env.CODEWRENCH_BUILD_COMMIT?.trim();
    const commit = git(["rev-parse", "--verify", `${named || "HEAD"}^{commit}`])
      .trim()
      .toLowerCase();
    if (!COMMIT.test(commit)) return null;
    const committedAt = git(["show", "-s", "--format=%cI", commit]).trim();
    if (Number.isNaN(Date.parse(committedAt))) return null;
    return { commit, committedAt: new Date(committedAt).toISOString() };
  } catch {
    return null;
  }
}
