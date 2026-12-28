// Runs the helper's tests on a machine without Rust or this repository, such as the Windows VM:
// `node run-tests.mjs`. The "Windows Host Control Helper Build" job in ci.yml lays out the folder
// this file sits in: `tests/*.exe`, the release helper, and the repository files the tests read.
// Fails when a test fails, an executable is missing, or an executable ran no test.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const folder = import.meta.dirname;
const helper = NodePath.join(folder, "codewrench-host-control.exe");
const repository = NodePath.join(folder, "repository");
// The unit tests (named after the crate) and each file in tests/.
const EXPECTED = ["codewrench-host-control.exe", "stdio.exe"];

const failures = [];
if (!NodeFS.existsSync(helper)) failures.push("the release helper is missing");
const found = NodeFS.readdirSync(NodePath.join(folder, "tests")).filter((name) =>
  name.endsWith(".exe"),
);
for (const name of EXPECTED) if (!found.includes(name)) failures.push(`tests/${name} is missing`);

let total = 0;
for (const name of found) {
  console.log(`\n== ${name}`);
  const run = NodeChildProcess.spawnSync(NodePath.join(folder, "tests", name), [], {
    cwd: folder,
    encoding: "utf8",
    env: {
      ...process.env,
      HOST_CONTROL_TEST_HELPER: helper,
      HOST_CONTROL_TEST_REPOSITORY: repository,
    },
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  });
  process.stdout.write(`${run.stdout ?? ""}${run.stderr ?? ""}`);
  const result = /^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored/m.exec(
    run.stdout ?? "",
  );
  const [passed, failed, ignored] = result ? result.slice(1).map(Number) : [0, 0, 0];
  total += passed;
  if (run.error) failures.push(`${name} did not finish: ${run.error.message}`);
  else if (run.status !== 0) failures.push(`${name} exited with ${run.status}, ${failed} failed`);
  if (passed === 0) failures.push(`${name} ran no passing test`);
  if (ignored > 0) failures.push(`${name} skipped ${ignored} tests`);
}

console.log(`\n${total} tests passed in ${found.length} executables`);
for (const failure of failures) console.error(`FAILED: ${failure}`);
process.exitCode = failures.length > 0 ? 1 : 0;
