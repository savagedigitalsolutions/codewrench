// Drives Notepad, File Explorer and Edge through the real Windows helper on a signed-in desktop:
//   node native/host-control-win/desktop-test.mjs <helper.exe> [--attempts 5] [--only id,id] [--out folder]
// `--only voice` runs the spoken commands; ../voice-commands/voice-scenarios.mjs says what they need.
// It closes every Notepad and Edge window and types on the screen: run it on the test VM, never on a computer somebody is using.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";
import { main } from "../host-control-protocol/desktop-test.mjs";
import { voiceScenarios } from "../voice-commands/voice-scenarios.mjs";
import { CLOSE_SCENARIOS } from "./close-scenarios.mjs";
import { DETAIL_SCENARIOS } from "./detail-scenarios.mjs";
import { HANDS_SCENARIOS } from "./hands-scenarios.mjs";
import { PAGE_SCENARIOS } from "./page-scenarios.mjs";
import { SAFETY_SCENARIOS } from "./safety-scenarios.mjs";

const apps = { editor: "notepad.exe", browser: "msedge.exe", files: "explorer.exe" };
const place = { x: 200, y: 80, width: 1300, height: 860 };
const edge = NodePath.join(
  process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
  "Microsoft\\Edge\\Application\\msedge.exe",
);

const TEST_WINDOW = "cw-test-window.exe";

let oracle = null;
let testWindow = null;
let profile;

function startOracle() {
  const script = NodeURL.fileURLToPath(new URL("./oracle.ps1", import.meta.url));
  const child = NodeChildProcess.spawn(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines = NodeReadline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  // Not started, or its input closed. With no listener, either would end the whole run.
  const stopped = new Promise((resolve) => {
    for (const part of [child, child.stdin]) part.on("error", () => resolve({ done: true }));
  });
  let broken = false;
  const nextLine = async (timeoutMs) => {
    const line = await Promise.race([
      lines.next(),
      stopped,
      NodeTimersPromises.setTimeout(timeoutMs, null, { ref: false }),
    ]);
    if (line !== null && !line.done) return line.value;
    broken = true;
    child.kill();
    throw new Error(line === null ? "the oracle did not answer" : "the oracle stopped");
  };
  let queue = nextLine(90_000);
  queue.catch(() => {});
  return {
    broken: () => broken,
    /** One request at a time: answers carry no id. */
    ask(request) {
      const answer = queue.then(async () => {
        child.stdin.write(`${JSON.stringify(request)}\n`);
        const message = JSON.parse(await nextLine(15_000));
        if (message.error) throw new Error(`oracle ${request.op}: ${message.error}`);
        return message.result;
      });
      queue = answer.catch((error) => {
        if (broken) throw error;
      });
      queue.catch(() => {});
      return answer;
    },
    stop: () => child.stdin.end(),
  };
}

/** Asks the oracle, starting a new one after a hang. */
function ask(request) {
  if (oracle === null || oracle.broken()) oracle = startOracle();
  return oracle.ask(request);
}

function launch(file, args) {
  const child = NodeChildProcess.spawn(file, args, { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

const kill = (image) =>
  new Promise((resolve) =>
    NodeChildProcess.execFile("taskkill", ["/im", image, "/t", "/f"], () => resolve()),
  );

/** Builds test-window.cs with the compiler that is part of Windows, once for each run. */
async function buildTestWindow() {
  const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cw-window-"));
  const built = NodePath.join(folder, TEST_WINDOW);
  const source = NodeURL.fileURLToPath(new URL("./test-window.cs", import.meta.url));
  await ask({ op: "build", source, built });
  return built;
}

/** The window is found by its title: Store apps and Edge do not keep the process that was started. */
async function opened(appId, title, moves = true) {
  for (let tries = 0; tries < 200; tries++) {
    const window = await ask({ op: "find", exe: appId, title });
    if (window.handle !== 0) {
      if (moves) await ask({ op: "place", handle: window.handle, ...place });
      return { ...window, appId };
    }
    await NodeTimersPromises.setTimeout(150);
  }
  throw new Error(`${appId} opened no window in 30 s`);
}

/** After a failure: what the browser in front describes, at once and after a while. */
async function describedPages() {
  const looks = [];
  try {
    const { handle, class: name } = await ask({ op: "foreground" });
    if (!name.startsWith("Chrome_")) return "";
    for (const pause of [0, 1_000, 3_000]) {
      await NodeTimersPromises.setTimeout(pause);
      const { pages, hidden, inside } = await ask({ op: "pages", handle });
      looks.push(`${pages} (${hidden} hidden) with ${inside} elements`);
      if (inside > 0) break;
    }
  } catch (error) {
    // Asked again it would only take another quarter of a minute.
    looks.push(error.message);
  }
  return `; pages described: ${looks.join(", then ")}`;
}

/** The window of an app with this in its title, or null. */
const find = async (appId, title) => {
  const window = await ask({ op: "find", exe: appId, title });
  return window.handle === 0 ? null : { ...window, appId };
};

/** Notepad reopens yesterday's tabs from here. */
const tabState = NodePath.join(
  process.env.LOCALAPPDATA ?? "",
  "Packages\\Microsoft.WindowsNotepad_8wekyb3d8bbwe\\LocalState\\TabState",
);

const VOICE_SCENARIOS = voiceScenarios({
  editor: "Notepad",
  // PowerShell is there, so only the refusal keeps it closed.
  blocked: ["PowerShell", "1Password", "Bitwarden"],
  helperPath: NodePath.resolve(process.argv[2] ?? ""),
  find,
  async isInFront(appId) {
    const { handle, title } = await ask({ op: "foreground" });
    return title !== "" && (await find(appId, title))?.handle === handle;
  },
  // The browser of the test is running, so this goes to its window.
  openTab: (url) => launch(edge, [`--user-data-dir=${profile}`, url]),
  /** Starts Notepad, with a file or as it was left. Its window with this title, or null. */
  async reopen(title, path) {
    launch("notepad.exe", path ? [path] : []);
    for (let tries = 0; tries < 60; tries++) {
      const window = await find(apps.editor, title);
      if (window) return window;
      await NodeTimersPromises.setTimeout(150);
    }
    return null;
  },
  /** Whether Notepad put these words away for its next start. For the report only. */
  async storeOf(words) {
    const names = await NodeFSP.readdir(tabState).catch(() => null);
    if (names === null) return "Notepad has no folder for open tabs";
    const files = await Promise.all(
      names.map((name) => NodeFSP.readFile(NodePath.join(tabState, name)).catch(() => null)),
    );
    const holds = files.some((file) => file?.includes(Buffer.from(words, "utf16le")));
    return `Notepad put away ${names.length} files, ${holds ? "one with" : "none with"} the words`;
  },
});

const platform = {
  os: "windows",
  primaryModifier: "control",
  renameKey: "f2",
  apps,
  scenarios: [
    ...HANDS_SCENARIOS,
    ...PAGE_SCENARIOS,
    ...CLOSE_SCENARIOS,
    ...DETAIL_SCENARIOS,
    ...SAFETY_SCENARIOS,
    ...VOICE_SCENARIOS,
  ],
  knownFailures: {},
  async start() {
    const { session, width, height } = await ask({ op: "machine" });
    if (session === 0) throw new Error("this is a service session; it has no desktop to test");
    if (width < place.x + place.width || height < place.y + place.height)
      throw new Error(`the ${width}x${height} screen is too small for the test's windows`);
  },
  stop: async () => oracle?.stop(),
  async describe() {
    const { os, session, width, height } = await ask({ op: "machine" });
    return `${os}, session ${session}, ${width}x${height}`;
  },
  async reset() {
    await Promise.all([kill("notepad.exe"), kill("msedge.exe"), kill(TEST_WINDOW)]);
    await ask({ op: "closeFolders" });
    await ask({ op: "closeStart" });
    await NodeFSP.rm(tabState, {
      recursive: true,
      force: true,
      maxRetries: 5,
    }).catch(() => {});
    if (profile) await NodeFSP.rm(profile, { recursive: true, force: true }).catch(() => {});
  },
  openEditor(path) {
    launch("notepad.exe", [path]);
    return opened(apps.editor, NodePath.basename(path, ".txt"));
  },
  async openPage(url, title, flags = []) {
    profile = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cw-edge-"));
    launch(edge, [
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--new-window",
      ...flags,
      url,
    ]);
    return opened(apps.browser, title);
  },
  openFiles(folder, file) {
    launch("explorer.exe", [`/select,${file}`]);
    return opened(apps.files, NodePath.basename(folder));
  },
  /** The test's own window with a classic menu bar, or the message box it opens. */
  async openTestWindow(token, asks = false) {
    testWindow ??= await buildTestWindow();
    const title = `Test Window ${token}`;
    const question = `Test Question ${token}`;
    launch(testWindow, asks ? [title, question] : [title]);
    if (!asks) return { ...(await opened(TEST_WINDOW, title)), title };
    return opened(TEST_WINDOW, question, false);
  },
  async isInMenu({ title }) {
    const { handle } = await ask({ op: "find", exe: TEST_WINDOW, title: `${title} in menu` });
    return handle !== 0;
  },
  openMenu: (window, key = "") => ask({ op: "openMenu", handle: window.handle, key }),
  leaveMenu: (window) => ask({ op: "leaveMenu", handle: window.handle }),
  holdersOf: (window, link) => ask({ op: "holders", handle: window.handle, link }),
  focus: (window) => ask({ op: "front", handle: window.handle }),
  place: (window, at) => ask({ op: "place", handle: window.handle, ...at }),
  putBehind: (window, other) => ask({ op: "behind", handle: window.handle, other: other.handle }),
  foreground: () => ask({ op: "foreground" }),
  windowAt: (point) => ask({ op: "windowAt", ...point }),
  rectOf: (window) => ask({ op: "rect", handle: window.handle }),
  async pageOrigin(window) {
    const view = await ask({
      op: "child",
      handle: window.handle,
      class: "Chrome_RenderWidgetHostHWND",
    });
    if (view.handle === 0) throw new Error("the browser's page area was not found");
    return view;
  },
  windowCount: (pid) => ask({ op: "count", pid }),
  async fileFocused() {
    const { type, exe } = await ask({ op: "focused" });
    return exe === apps.files && type === "ControlType.ListItem";
  },
  async focusedControl() {
    const {
      type,
      class: name,
      framework,
      exe,
      value,
      readOnly,
      text,
    } = await ask({
      op: "focused",
    });
    const patterns = `value pattern ${value ? (readOnly ? "read-only" : "writable") : "no"}, text pattern ${text ? "yes" : "no"}`;
    const focus = `focus in ${exe}: ${type} ${name} (${framework}), ${patterns}`;
    return focus + (await describedPages());
  },
};

/** `--only voice` is every scenario whose id begins with "voice.". */
const idsOf = (part) => (part === "voice" ? VOICE_SCENARIOS.map(({ id }) => id) : [part]);
const argv = process.argv.slice(2);
const only = argv.indexOf("--only") + 1;
if (only > 0 && argv[only]) argv[only] = argv[only].split(",").flatMap(idsOf).join(",");
await main(platform, argv);
