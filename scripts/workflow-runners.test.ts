// @effect-diagnostics nodeBuiltinImport:off - reads the workflow files as plain text.
// Every workflow job runs on a machine of our own: `workbench-ci` on the server, or a
// self-hosted Mac, Windows or full Linux runner that waits for its repository variable.
// No job may name a GitHub-hosted (ubuntu-*, macos-*, windows-*) or Blacksmith machine.
// The one exception to the variable gate is the dispatch-only Mac app build on the owner's
// MacBook (label codewrench-mac); its release script checks the runner is online instead.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

const workflowDir = NodePath.join(import.meta.dirname, "..", ".github", "workflows");
const HOSTED = /^(ubuntu|macos|windows|blacksmith)-/i;
const RUNNER_GATE = /vars\.CW_[A-Z0-9_]+_RUNNER == 'true'/;
// The MacBook's label, and the only workflow allowed to use it.
const MACBOOK_LABEL = "codewrench-mac";
const MACBOOK_WORKFLOW = "codewrench-mac.yml";

interface Job {
  readonly file: string;
  readonly name: string;
  readonly lines: readonly string[];
}

const workflowFiles = NodeFS.readdirSync(workflowDir).filter((name) => /\.ya?ml$/.test(name));

// Jobs are the two-space keys under the top-level `jobs:` key.
function jobsOf(file: string): Job[] {
  const lines = NodeFS.readFileSync(NodePath.join(workflowDir, file), "utf8").split("\n");
  const start = lines.findIndex((line) => line === "jobs:");
  if (start < 0) return [];
  const jobs: Job[] = [];
  let current: { name: string; lines: string[] } | undefined;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const key = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (key) {
      current = { name: key[1]!, lines: [] };
      jobs.push({ file, name: current.name, lines: current.lines });
    } else if (current) {
      current.lines.push(line);
    }
  }
  return jobs;
}

// A job-level key's value: the rest of its line plus any deeper-indented lines after it.
function jobKey(job: Job, key: string): string | undefined {
  const index = job.lines.findIndex((line) => line.startsWith(`    ${key}:`));
  if (index < 0) return undefined;
  const value = [job.lines[index]!.slice(`    ${key}:`.length).trim()];
  for (const line of job.lines.slice(index + 1)) {
    if (line.trim() !== "" && !line.startsWith("     ")) break;
    value.push(line.trim());
  }
  return value
    .filter((part) => part !== "" && !part.startsWith("#"))
    .join(" ")
    .replace(/\s#.*$/, "");
}

// Every label set a `runs-on` value can resolve to. An expression may only pick between
// string literals: once its `x == 'y'` comparisons are removed, no context may remain.
function labelSets(runsOn: string): string[][] {
  const expression = /^\$\{\{(.*)\}\}$/.exec(runsOn);
  if (expression) {
    const body = expression[1]!.replace(/[\w.]+\s*[!=]=\s*'[^']*'/g, "");
    if (/\b(inputs|matrix|vars|github|env|needs|steps|secrets)\./.test(body)) {
      throw new Error(`runs-on is not chosen from literals: ${runsOn}`);
    }
    return [...body.matchAll(/'([^']*)'/g)].map(([, literal]) => {
      const parsed: unknown = JSON.parse(literal!);
      return Array.isArray(parsed) ? parsed.map(String) : [String(parsed)];
    });
  }
  const list = /^\[(.*)\]$/.exec(runsOn);
  if (list) return [list[1]!.split(",").map((label) => label.trim().replace(/^["']|["']$/g, ""))];
  if (runsOn.startsWith("- ")) return [runsOn.split(/\s*-\s+/).filter(Boolean)];
  return [[runsOn.replace(/^["']|["']$/g, "")]];
}

const jobs = workflowFiles.flatMap(jobsOf);

describe("workflow runners", () => {
  it("finds the workflows", () => {
    expect(workflowFiles).toContain("ci.yml");
    expect(jobs.length).toBeGreaterThan(40);
  });

  it.each(jobs.map((job) => [`${job.file} ${job.name}`, job] as const))(
    "%s runs only on a machine of our own",
    (_, job) => {
      const runsOn = jobKey(job, "runs-on");
      if (runsOn === undefined) {
        // A job that calls a reusable workflow has its runner checked in that file.
        expect(jobKey(job, "uses"), "a job needs runs-on or uses").toMatch(
          /^\.\/\.github\/workflows\//,
        );
        return;
      }
      const sets = labelSets(runsOn);
      expect(sets.length).toBeGreaterThan(0);
      for (const labels of sets) {
        for (const label of labels) expect(label, runsOn).not.toMatch(HOSTED);
        if (labels.length === 1 && labels[0] === "workbench-ci") continue;
        expect(labels, runsOn).toContain("self-hosted");
        // release-desktop.yml's callers carry the gate; see the next test.
        if (job.file === "release-desktop.yml") continue;
        // Started only by hand or by the release script; see the MacBook test.
        if (job.file === MACBOOK_WORKFLOW) continue;
        expect(
          jobKey(job, "if") ?? "",
          `${job.file} ${job.name} needs a runner variable gate`,
        ).toMatch(RUNNER_GATE);
      }
    },
  );

  it("gates each release-desktop.yml call that needs a machine other than workbench-ci", () => {
    const releaseDesktop = NodeFS.readFileSync(
      NodePath.join(workflowDir, "release-desktop.yml"),
      "utf8",
    );
    expect(releaseDesktop).not.toMatch(/^ {6}runner:/m);
    const callers = jobs.filter(
      (job) => jobKey(job, "uses") === "./.github/workflows/release-desktop.yml",
    );
    expect(callers.length).toBeGreaterThan(0);
    for (const job of callers) {
      const input = (name: string) =>
        job.lines
          .find((line) => line.startsWith(`      ${name}:`))
          ?.split(":")[1]
          ?.trim();
      const platform = input("platform");
      const arch = input("arch");
      expect(input("runner"), `${job.file} ${job.name} passes a runner`).toBeUndefined();
      const variable =
        platform === "mac"
          ? "CW_MAC_RUNNER"
          : platform === "win"
            ? arch === "arm64"
              ? "CW_WINDOWS_ARM64_RUNNER"
              : "CW_WINDOWS_RUNNER"
            : arch === "arm64"
              ? "CW_LINUX_ARM64_RUNNER"
              : undefined;
      if (variable)
        expect(jobKey(job, "if"), `${job.file} ${job.name}`).toContain(
          `vars.${variable} == 'true'`,
        );
    }
  });

  it("lets ci.yml's Check job accept a skip from every runner-gated job it needs", () => {
    const ciJobs = jobs.filter((job) => job.file === "ci.yml");
    const gated = ciJobs
      .filter((job) => RUNNER_GATE.test(jobKey(job, "if") ?? ""))
      .map((job) => job.name);
    expect(gated.length).toBeGreaterThan(0);
    const check = ciJobs.find((job) => job.name === "check")!;
    const allowed = /IN\(([^)]*)\)/.exec(check.lines.join("\n"))?.[1] ?? "";
    for (const name of gated) expect(allowed, name).toContain(`"${name}"`);
  });

  it("keeps the owner's MacBook to the dispatch-only Mac app build", () => {
    const source = NodeFS.readFileSync(NodePath.join(workflowDir, MACBOOK_WORKFLOW), "utf8");
    const triggers = /^on:\n((?: {2}.*\n|\n)*)/m.exec(source)?.[1] ?? "";
    expect(
      [...triggers.matchAll(/^ {2}([a-z_]+):/gm)].map(([, name]) => name),
      MACBOOK_WORKFLOW,
    ).toEqual(["workflow_dispatch"]);
    for (const job of jobs) {
      const runsOn = jobKey(job, "runs-on");
      if (runsOn === undefined) continue;
      const usesMacBook = labelSets(runsOn).some((labels) => labels.includes(MACBOOK_LABEL));
      expect(usesMacBook, `${job.file} ${job.name}`).toBe(job.file === MACBOOK_WORKFLOW);
    }
  });

  it("builds the Windows installer on the server, where the release script looks for a runner", () => {
    const build = jobs.find(
      (job) => job.file === "codewrench-windows.yml" && job.name === "build",
    )!;
    expect(jobKey(build, "runs-on")).toBe("workbench-ci");
    const release = NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "codewrench-windows-release.py"),
      "utf8",
    );
    expect(release).toMatch(/^RUNNER_LABEL = "workbench-ci"/m);
  });

  it("has no switch back to GitHub-hosted machines", () => {
    for (const file of workflowFiles) {
      expect(NodeFS.readFileSync(NodePath.join(workflowDir, file), "utf8"), file).not.toContain(
        "CI_ON_GITHUB",
      );
    }
  });
});
