// Runs install.sh as an ordinary user, in a folder of its own, with stand-ins for systemd and curl.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

const WORKER = "cw-listening-worker.service";
const PHONON = "cw-phonon-worker.service";
const ROUTE = "cw-voice-route.service";
const MODEL = "parakeet/encoder.int8.onnx";
let dir;

// "faults" lists what goes wrong. A gateway is known by the text of its file.
const STAND_INS = {
  systemctl: `echo "systemctl $*" >> "$SIM/log"
if [ "$*" = "restart ${ROUTE}" ]; then cp "$SIM/opt/gateway.mjs" "$SIM/running"; fi
if [ "$*" = "restart ${WORKER}" ] && fault hangup; then kill -HUP "$PPID"; fi
if [ "$*" = "restart ${ROUTE}" ] && fault hangup-late && grep -q hear "$SIM/running"; then kill -HUP "$PPID"; fi`,
  curl: `case "$*" in
  *worker/health) ! fault no-worker ;;
  *8881/health) ! { fault bad-gateway && grep -q hear "$SIM/running"; } ;;
  *speech) echo "X-Voice-Model: phonon" ;;
  *worker/v1/audio/transcriptions) fault deaf || echo '{"text": "The old portrait."}' ;;
  *transcriptions)
    if fault whisper-only; then echo "X-Listening-Model: whisper"; else echo "X-Listening-Model: parakeet"; fi
    echo '{"text": "The old portrait."}' ;;
  *turn-end) cat > /dev/null; echo '{"probability": 0.9}' ;;
esac`,
  python3: `mkdir -p "$3/bin"
printf '#!/bin/sh\\nexit 0\\n' > "$3/bin/pip"; chmod +x "$3/bin/pip"
if fault swapped-model; then echo changed > "$SIM/models/${MODEL}"; fi`,
  ss: "",
  sleep: "",
  journalctl: "",
};

const at = (...parts) => NodePath.join(dir, ...parts);
const read = (...parts) => NodeFSP.readFile(at(...parts), "utf8");
const exists = (...parts) =>
  NodeFSP.access(at(...parts)).then(
    () => true,
    () => false,
  );
async function write(path, text, mode = 0o644) {
  await NodeFSP.mkdir(NodePath.dirname(at(path)), { recursive: true });
  await NodeFSP.writeFile(at(path), text, { mode });
}
async function run(command, ...faults) {
  await write("faults", faults.join("\n"));
  await write("log", "");
  const child = NodeChildProcess.spawn("bash", [at("copy/install.sh"), ...command.split(" ")], {
    env: { ...process.env, SIM: dir, PATH: `${at("bin")}:${process.env.PATH}` },
  });
  let said = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (text) => (said += text));
  const code = await new Promise((done) => child.on("close", done));
  return { code, said, did: await read("log") };
}
const speak = (...faults) => run(`install ${at("models")}`, ...faults);
const listen = (...faults) => run(`install-listening ${at("models")}`, ...faults);

// The gateway and its unit always change together.
async function gatewayIs(kind) {
  NodeAssert.equal((await read("opt/gateway.mjs")).trim(), `gateway: ${kind}`);
  NodeAssert.equal((await read("running")).trim(), `gateway: ${kind}`);
  NodeAssert.equal((await read("units", ROUTE)).trim(), `unit: ${kind}`);
}
async function nothingHalfDone() {
  const left = (await NodeFSP.readdir(at("opt"))).filter((name) => name.includes("."));
  NodeAssert.deepEqual(left, ["gateway.mjs"]);
}

NodeTest.beforeEach(async () => {
  dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-install-"));
  // As on the server: Phonon speaks, and the gateway of that time cannot listen.
  await write("opt/gateway.mjs", "gateway: speech only\n");
  await write("running", "gateway: speech only\n");
  await write(`units/${ROUTE}`, "unit: speech only\n");
  await write(`units/${PHONON}`, "phonon\n");
  await write("opt/before-phonon/gateway.mjs", "gateway: original\n");
  await write(`opt/before-phonon/${ROUTE}`, "unit: original\n");
  await write(`models/${MODEL}`, "model\n");
  await write("models/check.wav", "sound\n");
  for (const [name, code] of Object.entries(STAND_INS))
    await write(
      `bin/${name}`,
      `#!/usr/bin/env bash\nfault() { grep -qx "$1" "$SIM/faults"; }\n${code}\n`,
      0o755,
    );

  await NodeFSP.mkdir(at("copy"), { mode: 0o700 });
  const source = new URL(".", import.meta.url).pathname;
  for (const name of await NodeFSP.readdir(source))
    if (/\.(service|py|txt|sha256)$/.test(name))
      await NodeFSP.copyFile(NodePath.join(source, name), at("copy", name));
  await write("copy/gateway.mjs", "gateway: can hear\n");
  await write(`copy/${ROUTE}`, "unit: can hear\n");
  const sum = (text) => NodeCrypto.createHash("sha256").update(text).digest("hex");
  await write(
    "copy/listening.sha256",
    `${sum("model\n")}  ${MODEL}\n${sum("sound\n")}  check.wav\n`,
  );
  await write("copy/model.sha256", `${sum("model\n")}  ${MODEL}\n`);
  let script = await NodeFSP.readFile(NodePath.join(source, "install.sh"), "utf8");
  for (const [name, path, own] of [
    ["opt", "/opt/cw-voice", at("opt")],
    ["units", "/etc/systemd/system", at("units")],
    ["run", "/run", at("run")],
  ]) {
    NodeAssert.ok(script.includes(`\n${name}=${path}\n`));
    script = script.replace(`\n${name}=${path}\n`, `\n${name}=${own}\n`);
  }
  await write("copy/install.sh", script);
});
NodeTest.afterEach(() => NodeFSP.rm(dir, { recursive: true, force: true }));

NodeTest.test("listening installs, and each undo returns to what it says", async () => {
  const { code, said, did } = await listen();
  NodeAssert.equal(code, 0, said);
  await gatewayIs("can hear");
  await nothingHalfDone();
  NodeAssert.ok(did.indexOf(`restart ${WORKER}`) < did.indexOf(`restart ${ROUTE}`));
  NodeAssert.equal(await read("opt/listening", MODEL), "model\n");

  // Whisper hears: only the worker goes, and no call is cut off.
  const whisper = await run("undo-listening");
  NodeAssert.equal(whisper.code, 0, whisper.said);
  NodeAssert.ok(!whisper.did.includes(ROUTE));
  NodeAssert.equal(await exists("units", WORKER), false);
  await gatewayIs("can hear");

  // The gateway of before, with Phonon still speaking.
  NodeAssert.equal((await listen()).code, 0);
  const before = await run("undo-listening --gateway");
  NodeAssert.equal(before.code, 0, before.said);
  await gatewayIs("speech only");
  await nothingHalfDone();
  NodeAssert.equal(await exists("units", WORKER), false);
  NodeAssert.equal(await exists("units", PHONON), true);
  NodeAssert.ok(!before.did.includes(PHONON));
  NodeAssert.equal((await run("undo-listening --gateway")).code, 1);

  // And from there all the way back.
  NodeAssert.equal((await run("undo")).code, 0);
  await gatewayIs("original");
  NodeAssert.equal(await exists("units", PHONON), false);
});

// A computer that never had these services: no folder, no unit, nothing running.
async function neverHadThem() {
  for (const path of ["opt", "running", `units/${ROUTE}`, `units/${PHONON}`])
    await NodeFSP.rm(at(path), { recursive: true });
}
async function hasNone() {
  for (const path of ["opt/gateway.mjs", `units/${ROUTE}`, `units/${PHONON}`, `units/${WORKER}`])
    NodeAssert.equal(await exists(path), false, path);
}

NodeTest.test(
  "a computer that never had it gets everything, and can go back to nothing",
  async () => {
    await neverHadThem();
    const early = await listen();
    NodeAssert.equal(early.code, 1);
    NodeAssert.match(early.said, /Run install first/);
    const checked = await run(`check-listening ${at("models")}`);
    NodeAssert.equal(checked.code, 0, checked.said);
    await hasNone();

    const first = await speak();
    NodeAssert.equal(first.code, 0, first.said);
    await gatewayIs("can hear");
    await nothingHalfDone();
    NodeAssert.ok(first.did.includes(`enable -q ${ROUTE}`));
    // Updating keeps the way back to nothing.
    NodeAssert.equal((await speak()).code, 0);
    NodeAssert.equal((await listen()).code, 0);

    // Without Phonon the gateway from before listening has no voice, so the order matters.
    const wrong = await run("undo");
    NodeAssert.equal(wrong.code, 1);
    NodeAssert.match(wrong.said, /undo-listening --gateway first/);
    NodeAssert.equal(await exists("units", PHONON), true);
    NodeAssert.equal((await run("undo-listening --gateway")).code, 0);
    await gatewayIs("can hear");
    const last = await run("undo");
    NodeAssert.equal(last.code, 0, last.said);
    NodeAssert.ok(last.did.includes(`disable --now ${ROUTE}`));
    await hasNone();
    NodeAssert.equal((await speak()).code, 0);
  },
);

NodeTest.test("a failed first install leaves no service behind", async () => {
  await neverHadThem();
  for (const fault of ["no-worker", "bad-gateway"]) {
    const { code, said } = await speak(fault);
    NodeAssert.equal(code, 1, said);
    await hasNone();
    NodeAssert.equal(await exists("opt/before-phonon"), false);
  }
  NodeAssert.equal((await speak()).code, 0);
});

NodeTest.test("a gateway that was there is never taken for a first install", async () => {
  const { code, said, did } = await speak();
  NodeAssert.equal(code, 0, said);
  NodeAssert.ok(!did.includes(`enable -q ${ROUTE}`));
  NodeAssert.equal((await run("undo")).code, 0);
  await gatewayIs("original");
  // Half of one is a fault to look at, not a computer without one.
  await NodeFSP.rm(at("units", ROUTE));
  NodeAssert.equal((await speak()).code, 1);
  NodeAssert.equal(await exists("opt/gateway.mjs"), true);
});

NodeTest.test("removing Phonon first keeps the gateway that listens", async () => {
  NodeAssert.equal((await listen()).code, 0);
  NodeAssert.equal((await run("undo")).code, 0);
  await gatewayIs("can hear");
  NodeAssert.equal(await exists("units", PHONON), false);
  NodeAssert.equal((await run("undo-listening --gateway")).code, 0);
  NodeAssert.equal((await run("undo")).code, 0);
  await gatewayIs("original");
});

NodeTest.test("a failure before the swap never touches the gateway", async () => {
  for (const fault of ["no-worker", "deaf", "hangup"]) {
    const { code, said, did } = await listen(fault);
    NodeAssert.equal(code, fault === "hangup" ? 129 : 1, said);
    NodeAssert.ok(!did.includes(ROUTE), fault);
    await gatewayIs("speech only");
    await nothingHalfDone();
    NodeAssert.equal(await exists("units", WORKER), false);
    NodeAssert.equal(await exists("opt/before-listening"), false);
  }
});

NodeTest.test("a failure after the swap brings back the gateway of before", async () => {
  for (const fault of ["bad-gateway", "whisper-only", "hangup-late"]) {
    const { code, said } = await listen(fault);
    NodeAssert.equal(code, fault === "hangup-late" ? 129 : 1, said);
    await gatewayIs("speech only");
    await nothingHalfDone();
    NodeAssert.equal(await exists("units", WORKER), false);
    NodeAssert.equal(await exists("opt/before-listening"), false);
  }
  NodeAssert.equal((await listen()).code, 0);
});

NodeTest.test("a failed second install keeps the way back and lets Whisper hear", async () => {
  NodeAssert.equal((await listen()).code, 0);
  NodeAssert.equal((await listen("whisper-only")).code, 1);
  await gatewayIs("can hear");
  await nothingHalfDone();
  NodeAssert.equal(await exists("units", WORKER), false);
  NodeAssert.equal((await run("undo-listening --gateway")).code, 0);
  await gatewayIs("speech only");
});

NodeTest.test("check-listening tries the service alone and removes it", async () => {
  const { code, said, did } = await run(`check-listening ${at("models")}`);
  NodeAssert.equal(code, 0, said);
  NodeAssert.ok(did.includes(`restart ${WORKER}`) && !did.includes(ROUTE));
  NodeAssert.equal(await exists("units", WORKER), false);
  NodeAssert.equal(await exists("opt/before-listening"), false);
  await nothingHalfDone();
  NodeAssert.equal((await run(`check-listening ${at("models")}`, "deaf")).code, 1);
  NodeAssert.equal(await exists("units", WORKER), false);
  // With calls depending on it, the check would take it away.
  NodeAssert.equal((await listen()).code, 0);
  NodeAssert.equal((await run(`check-listening ${at("models")}`)).code, 1);
  NodeAssert.equal(await exists("units", WORKER), true);
});

NodeTest.test("only the models that were checked are installed", async () => {
  // Changed after the check, while Python packages install.
  NodeAssert.equal((await listen("swapped-model")).code, 0);
  NodeAssert.equal(await read("models", MODEL), "changed\n");
  NodeAssert.equal(await read("opt/listening", MODEL), "model\n");
  // Changed before it.
  NodeAssert.equal((await listen()).code, 1);
  NodeAssert.equal(await read("opt/listening", MODEL), "model\n");
  // Nothing was replaced, so the service that was running still is.
  NodeAssert.equal(await exists("units", WORKER), true);
  // A link, even to the right file.
  await write("elsewhere", "model\n");
  await NodeFSP.rm(at("models", MODEL));
  await NodeFSP.symlink(at("elsewhere"), at("models", MODEL));
  const linked = await listen();
  NodeAssert.equal(linked.code, 1);
  NodeAssert.match(linked.said, /is a link/);
  await nothingHalfDone();
});

NodeTest.test("it refuses to run from a folder others can change", async () => {
  await NodeFSP.chmod(at("copy"), 0o755);
  NodeAssert.equal((await listen()).code, 1);
  await NodeFSP.chmod(at("copy"), 0o700);
  await NodeFSP.symlink(at("elsewhere"), at("copy/notes"));
  const { code, did } = await listen();
  NodeAssert.deepEqual([code, did], [1, ""]);
});
