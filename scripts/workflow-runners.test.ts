// @effect-diagnostics nodeBuiltinImport:off - reads the workflow files as plain text.
// Every workflow job in this public repository must run on a GitHub-hosted runner
// (`ubuntu-*`, `macos-*`, or `windows-*`), never on a self-hosted machine.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

const workflowDir = NodePath.join(import.meta.dirname, "..", ".github", "workflows");
const GITHUB_HOSTED = /^(ubuntu|macos|windows)-/i;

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

function labelSets(runsOn: string): string[][] {
  const expression = /^\$\{\{(.*)\}\}$/.exec(runsOn);
  if (expression) {
    const body = expression[1]!.replace(/[\w.]+\s*[!=]=\s*'[^']*'/g, "");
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
  it("finds the public CI workflows", () => {
    expect(workflowFiles).toContain("ci.yml");
    expect(jobs.length).toBeGreaterThan(0);
  });

  it.each(jobs.map((job) => [`${job.file} ${job.name}`, job] as const))(
    "%s runs only on a GitHub-hosted runner",
    (_, job) => {
      const runsOn = jobKey(job, "runs-on");
      if (runsOn === undefined) {
        expect(jobKey(job, "uses"), "a job needs runs-on or uses").toMatch(
          /^\.\/\.github\/workflows\//,
        );
        return;
      }
      const sets = labelSets(runsOn);
      expect(sets.length).toBeGreaterThan(0);
      for (const labels of sets) {
        expect(labels, runsOn).not.toContain("self-hosted");
        for (const label of labels) {
          expect(label, runsOn).toMatch(GITHUB_HOSTED);
        }
      }
    },
  );
});
