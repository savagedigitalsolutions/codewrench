// Drives TextEdit, Finder, Safari and Notes through the real Mac helper on a signed-in desktop:
//   node desktop-test.mjs <helper> --oracle <binary> [--attempts 5] [--only id,id] [--out folder]
// It quits those apps and types on the screen, so it refuses to run outside a virtual machine;
// ../guest/guest.sh runs it in one. The scenarios and the report are shared with Windows.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { SCENARIOS } from "../../host-control-protocol/desktop-scenarios.mjs";
import {
  exitCode,
  ObserverTimeout,
  runDesktopTest,
  summary,
} from "../../host-control-protocol/desktop-test.mjs";
import { blameSystemDialogs } from "./excuse.mjs";
import { HANDS_SCENARIOS } from "./hands-scenarios.mjs";
import { enterEmptyNote, quitByItself } from "./notes.mjs";
import { diagnoser, observer, run } from "./observer.mjs";
import { putBackAddressField, safariSettings } from "./safari-settings.mjs";

const argv = process.argv.slice(2);
const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const oraclePath = option("--oracle");
const out = option("--out") ?? "desktop-test-report";
const attempts = Number(option("--attempts") ?? 5);
if (
  !argv[0] ||
  argv[0].startsWith("--") ||
  !oraclePath ||
  !Number.isInteger(attempts) ||
  attempts < 1
) {
  console.error("usage: desktop-test.mjs <helper> --oracle <binary> [--attempts 5] [--only id,id]");
  process.exit(2);
}

const inVirtualMachine = await run("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"]).catch(
  () => "",
);
if (inVirtualMachine.trim() !== "1") {
  console.error("Refusing to run: this test takes over the desktop. Use guest/guest.sh.");
  process.exit(3);
}

const oracle = observer(oraclePath);

const apps = {
  editor: "com.apple.TextEdit",
  browser: "com.apple.Safari",
  files: "com.apple.finder",
  notes: "com.apple.Notes",
};
// Clear of the notification banners at the top right.
const place = [20, 60, 1200, 840];

/** The app window with this title, once it is open. */
async function opened(appId, title) {
  for (let tries = 0; tries < 200; tries++) {
    const window = await oracle("find", [appId, title]);
    if (window !== null) {
      await oracle("place", [window.pid, title, ...place]);
      // The first window found can belong to the opening animation; keep the one that moved.
      const [x, y] = place;
      let placed = null;
      for (let checks = 0; checks < 20 && placed === null; checks++) {
        await NodeTimersPromises.setTimeout(100);
        const found = await oracle("find", [appId, title]);
        const rect =
          found &&
          (await oracle("rect", [found.id]).catch((error) => {
            if (error instanceof ObserverTimeout) throw error;
            return null;
          }));
        if (rect?.x === x && rect.y === y) placed = found;
      }
      if (placed === null) throw new Error(`${appId} did not move its window`);
      return { ...placed, handle: placed.id, appId };
    }
    await NodeTimersPromises.setTimeout(150);
  }
  throw new Error(`${appId} opened no window in 30 s`);
}

/**
 * macOS asks whether the guest's own agent may record the guest's screen, in a dialog that takes
 * the focus. This allows it, in the guest.
 */
const allowCapture = () => oracle("press", ["com.apple.UserNotificationCenter", "Allow"]);

/** Notes and Safari greet a new user with sheets; this closes them. */
const closeSheets = async (appId) => {
  for (const title of ["Continue", "Cancel"]) await oracle("press", [appId, title]);
};

// The approved plan retires focusedText and replaceText for setText, so this one is not fixed.
// focusedText takes a field whose facts are incomplete from TextEdit only, so it refuses a note.
// This is the exact answer on macOS 27.3; any other failure of that scenario is a regression.
const NO_NOTE = "focusedText answered editor_unavailable: Mac could not verify editor access.";

let failures = 0;
let hangs = 0;
// What the attempt last did, for the note a failure leaves.
let lastPoint = null;
let editorFile = null;

const quit = (name) => run("/usr/bin/killall", [name]).catch(() => {});

// Safari's settings from before a scenario typed into its address field, until they are put back.
let beforeAddressField = null;

const platform = {
  os: "mac",
  primaryModifier: "meta",
  renameKey: "return",
  apps,
  requiresHands: true,
  knownFailures: { "notes.replace_text": NO_NOTE },
  async start() {
    const { accessibility, screenRecording } = await oracle("machine");
    if (!accessibility || !screenRecording)
      throw new Error("the guest has not granted Accessibility and Screen Recording");
    // The first picture brings the dialog up, some seconds later.
    await run("/usr/sbin/screencapture", ["-x", NodePath.join(out, "screens", "start.png")]);
    for (let tries = 0; tries < 20 && !(await allowCapture()); tries++)
      await NodeTimersPromises.setTimeout(500);
    await quit("Terminal");
    // Notes asks its first-run questions some seconds after its window opens.
    await run("/usr/bin/open", ["-b", apps.notes]);
    for (let tries = 0; tries < 15; tries++) {
      await closeSheets(apps.notes);
      await NodeTimersPromises.setTimeout(1_000);
    }
  },
  stop: async () => {},
  async describe() {
    const { width, height, scale } = await oracle("machine");
    const version = (await run("/usr/bin/sw_vers", ["-productVersion"])).trim();
    return `macOS ${version} in a virtual machine, ${width}x${height} at ${scale}x`;
  },
  async reset() {
    await allowCapture();
    [lastPoint, editorFile] = [null, null];
    // Safari and Finder would open these again.
    await oracle("close", [apps.browser]);
    await oracle("close", [apps.files]);
    // The signal below would leave its last note open and empty.
    await quitByItself(() => oracle("quit", [apps.notes]), NodeTimersPromises.setTimeout);
    // Finder comes back by itself.
    await Promise.all(["TextEdit", "Safari", "Notes", "Finder"].map(quit));
    for (let tries = 0; tries < 50; tries++) {
      if ((await oracle("find", [apps.files, ""])) === null) break;
      await NodeTimersPromises.setTimeout(100);
    }
    await NodeTimersPromises.setTimeout(500);
    if (beforeAddressField) {
      const names = await putBackAddressField(beforeAddressField, run);
      beforeAddressField = null;
      console.log(`  Safari's settings put back: ${names.join(", ") || "none had changed"}`);
    }
  },
  /** For a scenario about to type into Safari's address field. The next reset undoes what that sets. */
  async willUseAddressField() {
    beforeAddressField ??= await safariSettings(run);
  },
  async openEditor(path) {
    editorFile = path;
    // -F: without the windows of the last run.
    await run("/usr/bin/open", ["-F", "-b", apps.editor, path]);
    return opened(apps.editor, NodePath.basename(path, ".txt"));
  },
  async openPage(url, title) {
    await run("/usr/bin/open", ["-F", "-b", apps.browser, url]);
    return opened(apps.browser, title);
  },
  async openFiles(folder, file) {
    await run("/usr/bin/open", ["-R", file]);
    return opened(apps.files, NodePath.basename(folder));
  },
  async fileFocused() {
    const front = await oracle("foreground");
    const control = await oracle("focused");
    const lists = ["AXList", "AXOutline", "AXTable", "AXBrowser"];
    return front.appId === apps.files && lists.includes(control?.role) && control.selected > 0;
  },
  diagnose(helperPid) {
    hangs += 1;
    const picture = NodePath.join(out, "screens", `hang-${hangs}.jpg`);
    return diagnoser({ oraclePath, picture })(helperPid);
  },
  windowCount: (pid) => oracle("count", [pid]),
  // LaunchServices, not the activation call the helper uses.
  focus: (window) => run("/usr/bin/open", ["-b", window.appId]),
  foreground: () => oracle("foreground"),
  windowAt: (point) => {
    lastPoint = point;
    return oracle("window-at", [point.x, point.y]);
  },
  rectOf: (window) => oracle("rect", [window.id]),
  // Safari's toolbar is above the page and nothing is below it.
  pageOrigin: async (_window, { window: view }) => ({
    x: view.x + view.outerWidth - view.innerWidth,
    y: view.y + view.outerHeight - view.innerHeight,
  }),
  // Asked after a failure, so this is also the moment to keep the screen.
  async focusedControl() {
    failures += 1;
    const picture = NodePath.join(out, "screens", `failure-${failures}.jpg`);
    await run("/usr/sbin/screencapture", ["-x", "-t", "jpg", picture]);
    const notes = [];
    const front = await oracle("foreground");
    const control = await oracle("focused");
    if (control === null) notes.push(`focus in ${front.appId}: none`);
    else {
      const { role, subrole, value, valueSettable, selectionSettable } = control;
      const access = `value ${value ? "yes" : "no"}, settable ${valueSettable}, selection settable ${selectionSettable}`;
      notes.push(`focus in ${front.appId}: ${role} ${subrole}, ${access}`);
    }
    if (lastPoint) {
      const over = await oracle("over", [lastPoint.x, lastPoint.y]);
      notes.push(`over the point: ${over.map(({ app, layer }) => `${app} ${layer}`).join(", ")}`);
    }
    if (editorFile) {
      if (front.appId === apps.editor) {
        const length = await oracle("length", [front.pid]);
        notes.push(length === null ? "the editor hangs" : `the editor holds ${length} characters`);
        // Where it hangs. A sample names functions, never text.
        const file = NodePath.join(out, "screens", `editor-${failures}.txt`);
        if (length === null) await run("/usr/bin/sample", ["TextEdit", "2", "-file", file]);
      }
      // Tells a late save from none.
      const failedAt = Date.now();
      const savedAt = async () => (await NodeFSP.stat(editorFile)).mtimeMs;
      const before = await savedAt();
      let saved = before;
      for (let tries = 0; tries < 20 && saved === before; tries++) {
        await NodeTimersPromises.setTimeout(500);
        saved = await savedAt();
      }
      const wait = ((saved - failedAt) / 1000).toFixed(1);
      notes.push(saved === before ? "no save in the next 10 s" : `a save came ${wait} s later`);
    }
    return notes.join("; ");
  },
};

// --- Notes, which Windows has no counterpart for ---------------------------------------------------

async function openNotes(t) {
  await run("/usr/bin/open", ["-F", "-b", apps.notes]);
  let window = null;
  const ready = async () => (window = await oracle("find", [apps.notes, ""])) !== null;
  t.require(await t.waitFor(ready, 30_000), "Notes opened no window");
  await t.settle();
  await closeSheets(apps.notes);
  await platform.focus({ appId: apps.notes });
  const front = async () => (await platform.foreground()).pid === window.pid;
  t.require(await t.waitFor(front, 5_000), "Notes did not come to the front");
  await t.settle();
  return { ...window, handle: window.id, appId: apps.notes };
}

/** A new note with the caret in it, made with the helper's keys. */
async function newNote(t) {
  const window = await openNotes(t);
  const event = { type: "key", key: "n", modifiers: ["meta"], action: "press" };
  await t.helper.ok({ op: "input", event });
  const inNote = async () => (await oracle("focused"))?.role === "AXTextArea";
  const entered = !(await t.waitFor(inNote, 5_000)) && (await enterEmptyNote(t, window));
  t.tally("an empty note was already open", entered);
  t.expect(await t.waitFor(inNote, 5_000), "Command-N did not put the caret in a new note");
  const empty = () => oracle("contains", [window.pid], "");
  t.expect(await t.waitFor(empty, 5_000), "the new note is not empty");
  await t.settle();
  return window;
}

const noteHolds = async (t, window, text) => {
  const holds = () => oracle("contains", [window.pid], text);
  t.expect(await t.waitFor(holds, 5_000), "the note does not hold the expected text");
};

const notes = [
  {
    id: "notes.type",
    title: "Write a New Note",
    operations: ["input.key", "input.text"],
    async run(t) {
      const window = await newNote(t);
      const text = `note ${t.token} wörld`;
      await t.helper.ok({ op: "input", event: { type: "text", text } });
      await noteHolds(t, window, text);
    },
  },
  {
    id: "notes.replace_text",
    title: "Replace a Note's Text",
    operations: ["focusedText", "replaceText"],
    async run(t) {
      const window = await newNote(t);
      const process = { pid: window.pid, appId: window.appId };
      await t.helper.ok({ op: "input", event: { type: "text", text: `before ${t.token}` } });
      const field = await t.helper.ok({ op: "focusedText", ...process });
      const text = `after ${t.token}`;
      const change = { target: field.target, expected: field.text, text };
      await t.helper.ok({ op: "replaceText", ...process, ...change });
      await noteHolds(t, window, text);
    },
  },
  {
    id: "notes.frontmost",
    title: "Name Notes as the Front App",
    operations: ["frontmost"],
    async run(t) {
      const window = await openNotes(t);
      const { app } = await t.helper.ok({ op: "frontmost" });
      t.expect(app?.pid === window.pid && app.id === apps.notes, "frontmost named another app");
    },
  },
];

/** The app that holds the focus when the test did not open it: a system dialog, most often. */
const strangerInFront = async () => {
  const { appId } = await oracle("foreground");
  return Object.values(apps).includes(appId) ? null : appId;
};

/**
 * TextEdit in the guest hangs when Command-S comes right after a document's first change, whoever
 * posts the keys. Saving is only how the test reads the text back, so give the change time first.
 */
const settleBeforeSave = (scenario) => ({
  ...scenario,
  async run(t) {
    const ok = async (request) => {
      const { type, key, modifiers } = request.event ?? {};
      const saves = type === "key" && key === "s" && modifiers?.includes(platform.primaryModifier);
      if (saves) await NodeTimersPromises.setTimeout(2_000);
      return t.helper.ok(request);
    };
    // Proxies, so the attempt's own checks on both objects still apply.
    const replace = (object, own, value) =>
      new Proxy(object, { get: (target, name) => (name === own ? value : target[name]) });
    return scenario.run(replace(t, "helper", replace(t.helper, "ok", ok)));
  },
});

await NodeFSP.mkdir(NodePath.join(out, "screens"), { recursive: true });
/** Never leaves half a file: the host copies them out while the test runs. */
const write = async (name, text) => {
  const file = NodePath.join(out, name);
  await NodeFSP.writeFile(`${file}.new`, text);
  await NodeFSP.rename(`${file}.new`, file);
};
const report = await runDesktopTest({
  platform,
  helperPath: NodePath.resolve(argv[0]),
  attempts,
  only: option("--only")?.split(",").filter(Boolean) ?? null,
  scenarios: [...SCENARIOS, ...notes, ...HANDS_SCENARIOS]
    .map(settleBeforeSave)
    .map(blameSystemDialogs(strangerInFront)),
  async onReport(soFar) {
    await write("report.json", `${JSON.stringify(soFar, null, 2)}\n`);
    await write("summary.md", summary(soFar));
  },
});
console.log(`\n${summary(report)}`);
// 4 tells inside.sh that macOS stopped answering, so that nothing more is tried on it.
process.exitCode = report.stopped ? 4 : exitCode(report);
