// Starts the built Windows host control helper and checks its answers. Run by CI on a Windows
// runner after `cargo build --release`: `node native/host-control-win/smoke.mjs <exe>`.
// It sends no input: nothing on the machine is clicked or typed.
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";
import * as NodeAssert from "node:assert/strict";

const exe = process.argv[2] ?? "native/host-control-win/target/release/codewrench-host-control.exe";
// Something with a window to list and capture.
const notepad = NodeChildProcess.spawn("notepad.exe", [], { detached: true, stdio: "ignore" });
await new Promise((resolve) => setTimeout(resolve, 2_000));

const helper = NodeChildProcess.spawn(exe, [], { stdio: ["pipe", "pipe", "inherit"] });
const lines = NodeReadline.createInterface({ input: helper.stdout });
const waiting = new Map();
let ready;
const readyLine = new Promise((resolve) => (ready = resolve));
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.event === "ready") return ready(message);
  if ("id" in message) waiting.get(message.id)?.(message);
});
let next = 1;
const ask = (request) =>
  new Promise((resolve, reject) => {
    const id = next++;
    const timer = setTimeout(() => reject(new Error(`no answer to ${request.op}`)), 15_000);
    waiting.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    helper.stdin.write(`${JSON.stringify({ id, ...request })}\n`);
  });
const ok = async (request) => {
  const answer = await ask(request);
  NodeAssert.equal(answer.ok, true, `${request.op}: ${JSON.stringify(answer.error)}`);
  return answer.result;
};

try {
  NodeAssert.deepEqual(await readyLine, { event: "ready", protocol: 1, os: "windows" });
  const hello = await ok({ op: "hello" });
  NodeAssert.equal(hello.protocol, 1);
  NodeAssert.equal(hello.os, "windows");
  NodeAssert.deepEqual(await ok({ op: "configure", ignorePids: [process.pid] }), {});
  NodeAssert.deepEqual(await ok({ op: "permissions" }), {
    accessibility: true,
    screenRecording: true,
  });
  const { apps } = await ok({ op: "apps" });
  console.log("apps:", apps.map((app) => `${app.name} (${app.id})`).join(", "));
  const pad = apps.find((app) => app.id === "notepad.exe");
  NodeAssert.ok(pad, "notepad is listed");
  const front = await ok({ op: "frontmost" });
  NodeAssert.ok("app" in front && "title" in front);
  const cursor = await ok({ op: "cursor" });
  NodeAssert.equal(typeof cursor.x, "number");
  const under = await ok({ op: "windowAt", x: cursor.x, y: cursor.y });
  NodeAssert.ok("app" in under);

  const capture = await ask({ op: "capture", appIds: [pad.id], maxWidth: 1280, maxHeight: 800 });
  if (capture.ok) {
    const shot = capture.result;
    NodeAssert.equal(shot.mimeType, "image/png");
    NodeAssert.ok(shot.width <= 1280 && shot.height <= 800);
    NodeAssert.ok(shot.screenWidth > 0 && shot.screenHeight > 0);
    NodeAssert.equal(Buffer.from(shot.dataBase64, "base64").subarray(1, 4).toString(), "PNG");
    console.log(
      `captured notepad: ${shot.width}x${shot.height} of ${shot.screenWidth}x${shot.screenHeight}`,
    );
  } else {
    // A runner without Windows.Graphics.Capture says so plainly rather than crashing.
    NodeAssert.equal(capture.error.code, "capture_failed", JSON.stringify(capture.error));
    console.warn(`capture unavailable on this runner: ${capture.error.message}`);
  }
  // Nothing allowed: an all-black screen, never the desktop.
  const empty = await ok({ op: "capture", appIds: [], maxWidth: 64, maxHeight: 64 });
  NodeAssert.equal(empty.mimeType, "image/png");

  NodeAssert.deepEqual(await ok({ op: "watch", on: true }), {});
  NodeAssert.deepEqual(await ok({ op: "watch", on: false }), {});

  const unknown = await ask({ op: "teleport" });
  NodeAssert.equal(unknown.error.code, "invalid_request");
  const bad = await ask({ op: "windowAt", x: "a", y: 0 });
  NodeAssert.equal(bad.error.code, "invalid_request");

  helper.stdin.end();
  const code = await new Promise((resolve) => helper.on("exit", resolve));
  NodeAssert.equal(code, 0, "exits cleanly when stdin closes");
  console.log("host-control-win smoke passed");
} finally {
  helper.kill();
  NodeChildProcess.spawnSync("taskkill", ["/pid", String(notepad.pid), "/t", "/f"], {
    stdio: "ignore",
  });
}
