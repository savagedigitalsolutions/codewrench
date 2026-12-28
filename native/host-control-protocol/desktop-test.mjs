// Runs the scenarios in desktop-scenarios.mjs against a real helper on a real desktop and writes a
// scored report. Each platform supplies an adapter (see native/host-control-win/desktop-test.mjs)
// and calls `main`. The report holds actions, apps and results, never text, titles or contents.
//
// Adapter: { os, primaryModifier, renameKey, apps: { editor, browser, files } (helper app ids),
//   scenarios (this platform's own, optional; those with `needsHands` are skipped, and named in the
//   report, while the helper does not say `hands: true`, but the run stops if one is a safety
//   scenario; `limitMs` gives a long one more time),
//   requiresHands (optional: the run stops when the helper does not say `hands: true`),
//   knownFailures: { [scenarioId]: reason },
//   start(), stop(), describe(), reset(),
//   openEditor(path), openPage(url, title), openFiles(folder, file) -> { pid, appId, ... },
//   focus(window), foreground() -> { handle, pid, title }, windowAt(point) -> { handle },
//   rectOf(window) -> { x, y, width, height }, pageOrigin(window, state) -> { x, y },
//   focusedControl() -> string | null, fileFocused() -> boolean, windowCount(pid) -> number,
//   diagnose(helper pid or null) -> string[] (optional: asked when a question ended in an
//   ObserverTimeout; says what still answers) }
// `handle` identifies one window: a file manager's process owns the desktop as well.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeZlib from "node:zlib";
import { PATCH, SCENARIOS } from "./desktop-scenarios.mjs";

/** The helper did something wrong; everything else thrown in a scenario is a harness error. */
export class HelperFailure extends Error {}

/** The adapter's own look at the desktop gave no answer in time. */
export class ObserverTimeout extends Error {}
/** This many attempts in a row ending so stop the run: the rest would only wait as well. */
const TIMEOUTS_TO_STOP = 3;
const DIAGNOSIS_MS = 30_000;

/**
 * The helper said that it did nothing, with one of the codes in `REFUSALS`. A failure like any
 * other, but on a machine that is kept busy on purpose it is the right answer (`--under-load`).
 */
export class Refusal extends HelperFailure {}
/** Something typed reached a password field. Nothing excuses that, and the run ends there. */
export class Leak extends HelperFailure {}
export const REFUSALS = ["capture_failed", "unsupported", "input_failed"];
/** Not from the helper: no answer in time, or the helper is gone. What it did is not known. */
const MISSING = new Set(["no_answer", "exited", "bad_answer"]);
const failure = ({ op }, { code, message }) =>
  `${op} answered ${code}${message ? `: ${message}` : ""}`;

/** What can press or write something. After a refusal of these the test page is looked at again. */
const CHANGING = new Set(["input", "act", "setText", "menu", "launchApp", "openTarget"]);

/** How long the app waits for an answer, where that is not `APP_WAIT_MS`. */
const APP_WAITS_MS = {
  pageAddress: 5_000,
  input: 15_000,
  act: 15_000,
  setText: 15_000,
  menu: 15_000,
  launchApp: 15_000,
  elements: 20_000,
  installedApps: 20_000,
  openTarget: 20_000,
};
const APP_WAIT_MS = 10_000;
/** This program can be held up too, which must not count against the helper. */
const OWN_DELAY_MS = 500;

/** From here on the processors count as kept busy. */
const BUSY_PERCENT = 90;
/**
 * From here on the machine stood still. A harmless refusal of a request that was under way then, or
 * sent at most `AFTER_STALL_MS` later, says nothing about the helper, so the attempt is run again,
 * but only so often for each scenario and in the whole run.
 */
const STALL_MS = 3_000;
const AFTER_STALL_MS = 2_000;
const MAX_STALLS = 3;
const MAX_STALLS_IN_ALL = 6;
/** How long this program may have to wait for its turn on any machine. */
const ORDINARY_MS = 100;
/** How long to go on listening after the time limit, only to tell how late an answer was. */
const LATE_MS = 2_000;

export async function startHelper(path, timeoutMs = 20_000) {
  const child = NodeChildProcess.spawn(path, [], { stdio: "pipe" });
  const waiting = new Map();
  let notes = [];
  // One for each line of a typed text, so only shown when it matters.
  let shown = [];
  let inAttempt = [];
  // What the helper says about its own work, in numbers, goes to the log and into the report. What
  // else it writes, such as a panic, could hold text from the screen.
  NodeReadline.createInterface({ input: child.stderr }).on("line", (line) => {
    if (line.startsWith("typing: line shown")) {
      inAttempt.push(line);
      return shown.push(line);
    }
    if (!/^(act|assist|elements|requests|typing): /.test(line))
      return console.log("the helper wrote something else to its error output; not shown");
    console.log(`the helper: ${line}`);
    notes.push(line);
  });
  // Its last line can arrive after its last answer, and after its exit.
  const closed = new Promise((resolve) => {
    child.on("error", resolve);
    child.on("close", resolve);
  });
  let next = 1;
  let gone = null;
  let stopping = false;
  let end;
  const ended = new Promise((resolve) => {
    end = (reason, code = "exited") => {
      if (gone === null && !stopping) console.log(`the helper ended: ${reason}`);
      gone ??= reason;
      for (const settle of waiting.values()) settle({ ok: false, error: { code } });
      waiting.clear();
      resolve();
    };
    child.on("error", (error) => end(error.message));
    child.on("exit", (code) => end(`exit code ${code}`));
    child.stdin.on("error", () => {});
  });
  let onReady;
  const ready = new Promise((resolve) => (onReady = resolve));
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
    let message = null;
    try {
      message = JSON.parse(line);
    } catch {}
    if (message === null || typeof message !== "object") {
      end("a line that is no JSON object", "bad_answer");
      return child.kill();
    }
    if (message.event === "ready") return onReady(message);
    waiting.get(message.id)?.(message, true);
    waiting.delete(message.id);
  });
  const ask = (request) =>
    new Promise((resolve) => {
      if (gone !== null) return resolve({ ok: false, error: { code: "exited" } });
      const id = next++;
      const waitMs = Math.min(timeoutMs, APP_WAITS_MS[request.op] ?? APP_WAIT_MS) + OWN_DELAY_MS;
      const due = performance.now() + waitMs;
      const giveUp = () => {
        waiting.delete(id);
        resolve({ ok: false, error: { code: "no_answer" } });
        // It answers one request at a time, so everything after this one would hang too.
        end(`no answer to ${request.op}`);
        child.kill();
      };
      // An answer that waits to be read when the time is up came in time, so it is read first. What
      // is read after that is late, and only listened for to tell by how much.
      let isOver = false;
      let timer = setTimeout(() => {
        setImmediate(() => (isOver = true));
        timer = setTimeout(giveUp, LATE_MS);
      }, waitMs);
      waiting.set(id, (message, isAnswer = false) => {
        clearTimeout(timer);
        const late = Math.round(performance.now() - due);
        // It does not say when it came. After a standstill of this program nothing shows that it
        // came in time.
        if (!isAnswer || (!isOver && late <= ORDINARY_MS)) return resolve(message);
        const error = { code: "no_answer", message: `the answer was read ${late} ms too late` };
        resolve({ ok: false, error });
      });
      child.stdin.write(`${JSON.stringify({ id, ...request })}\n`);
    });
  const hello = await Promise.race([
    ready,
    ended,
    NodeTimersPromises.setTimeout(timeoutMs, undefined, { ref: false }),
  ]);
  if (!hello) {
    child.kill();
    throw new HelperFailure(`the helper did not start${gone === null ? "" : ` (${gone})`}`);
  }
  return {
    hello,
    pid: child.pid,
    alive: () => gone === null,
    /** From now on what it says is added to `list`. */
    noteIn(list) {
      notes = list;
      inAttempt = [];
    },
    /** What it said about each typed line since then. */
    linesInAttempt: () => inAttempt,
    /** What it said about each line of a text since this was asked last. */
    linesShown() {
      const lines = shown;
      shown = [];
      return lines;
    },
    ask,
    async ok(request) {
      const answer = await ask(request);
      if (!answer.ok) {
        const Kind = REFUSALS.includes(answer.error.code) ? Refusal : HelperFailure;
        throw new Kind(failure(request, answer.error));
      }
      return answer.result;
    },
    async stop() {
      stopping = true;
      child.stdin.end();
      await Promise.race([closed, NodeTimersPromises.setTimeout(3_000, undefined, { ref: false })]);
      if (gone === null) child.kill();
    },
  };
}

/** Reads the 8-bit RGB and RGBA PNGs the helpers write. */
export function decodePng(bytes) {
  if (bytes.subarray(1, 4).toString() !== "PNG") throw new HelperFailure("the capture is no PNG");
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const channels = { 2: 3, 6: 4 }[bytes[25]];
  if (bytes[24] !== 8 || channels === undefined || bytes[28] !== 0)
    throw new HelperFailure("the capture is no 8-bit RGB or RGBA PNG");
  const parts = [];
  for (let at = 8; at < bytes.length;) {
    const length = bytes.readUInt32BE(at);
    if (bytes.toString("latin1", at + 4, at + 8) === "IDAT")
      parts.push(bytes.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const raw = NodeZlib.inflateSync(Buffer.concat(parts));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? pixels[y * stride + x - channels] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const corner = x >= channels && y > 0 ? pixels[(y - 1) * stride + x - channels] : 0;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (left + up) >> 1;
      else if (filter === 4) {
        const guess = left + up - corner;
        const [a, b, c] = [left, up, corner].map((value) => Math.abs(guess - value));
        add = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      pixels[y * stride + x] = (raw[y * (stride + 1) + 1 + x] + add) & 255;
    }
  }
  const pixel = (x, y) => [...pixels.subarray((y * width + x) * channels).subarray(0, 3)];
  return { width, height, pixel };
}

/** A capture addressed in screen coordinates. */
function screenshot(result) {
  let png;
  try {
    png = decodePng(Buffer.from(result.dataBase64, "base64"));
  } catch (error) {
    if (error instanceof HelperFailure) throw error;
    throw new HelperFailure("the capture is no complete PNG");
  }
  const clamp = (value, max) => Math.max(0, Math.min(max - 1, Math.floor(value)));
  const at = ({ x, y }) =>
    png.pixel(
      clamp((x * png.width) / result.screenWidth, png.width),
      clamp((y * png.height) / result.screenHeight, png.height),
    );
  return {
    at,
    drawnShare(rect) {
      let drawn = 0;
      for (let row = 0; row < 40; row++)
        for (let column = 0; column < 40; column++) {
          const point = {
            x: rect.x + ((column + 0.5) * rect.width) / 40,
            y: rect.y + ((row + 0.5) * rect.height) / 40,
          };
          if (at(point).some((value) => value > 0)) drawn++;
        }
      return drawn / 1600;
    },
  };
}

const PAGE = `<!doctype html><meta charset="utf-8"><title></title>
<style>body{margin:40px;font:18px sans-serif}#patch{width:240px;height:160px;background:rgb(${PATCH.join()})}
input,button,#field{display:block;margin:24px 0;width:360px;height:44px;font:18px sans-serif}</style>
<div id="patch"></div><button id="button">Count</button>
<input id="field" autocomplete="off" aria-label="Field"><input id="password" type="password" autocomplete="off" aria-label="Password">
<script>
const query = new URLSearchParams(location.search), key = query.get("key");
document.title = query.get("title") || "CodeWrench Desktop Test " + key;
let clicks = 0, presses = 0, keys = 0, messages = 0, sent = "", sentAt = 0;
const $ = (id) => document.getElementById(id);
$("button").onclick = () => clicks++;
// A click there leaves the keyboard where it is.
$("patch").onmousedown = (event) => event.preventDefault();
// kind=area: the field has several lines. kind=rich: the same as an editor in a page makes it.
// The other kinds have several lines too, but the page handles Return: list and indent start the
// next line with something, and chat sends the text, counts it and clears the field. suggest keeps the field
// with one line, where Return puts a suggestion in place of the text.
const kind = query.get("kind");
if (kind && kind !== "suggest") {
  const field = document.createElement(kind === "rich" ? "div" : "textarea");
  Object.assign(field, { id: "field", ariaLabel: "Field" });
  if (kind === "rich") {
    Object.assign(field, { contentEditable: "true", role: "textbox", ariaMultiLine: "true" });
    field.style.overflow = "auto";
    Object.defineProperty(field, "value", {
      // It tells of an empty last line as two line breaks.
      get: () => field.innerText.replace(/\\n\\n$/, "\\n"),
      set: (text) => { field.textContent = text; },
    });
  }
  const starts = { list: "\\n- ", indent: "\\n    ", chat: "" }[kind];
  if (starts !== undefined) field.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (starts) field.setRangeText(starts, field.selectionStart, field.selectionEnd, "end");
    else field.value = "", messages++;
  });
  $("field").replaceWith(field);
}
if (kind === "suggest") $("field").addEventListener("keydown", ({ key: pressed, target }) => {
  if (pressed === "Enter") target.value = "suggestion";
});
// plain=1: there is a field for text in place of the password field, and the page can scroll.
if (query.get("plain")) {
  const second = document.createElement("input");
  $("password").replaceWith(Object.assign(second, { id: "password", ariaLabel: "Second" }));
  document.body.style.height = "4000px";
}
// fresh=1: there is no password field until a move brings one up, and none again once the keyboard is
// back in the field.
const password = $("password");
// frame=1: the password field is in a frame. With fresh=1 that one is empty at first, as for an ad. In
// a corner, so that it is in view. frame=slow: it is also being sent to a page that the server holds
// back until a move brings up the password field there.
let place = () => $("field").after(password);
let frame = null, loading = false;
if (query.get("frame")) {
  frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;top:0;right:0;width:400px;height:80px";
  document.body.append(frame);
  place = () => frame.contentDocument.body.append(password);
  place();
}
if (query.get("frame") === "slow") addEventListener("load", () => {
  loading = true;
  frame.src = "/held";
});
const framed = () => !frame ? "none" : loading ? "loading" : frame.contentDocument.contains(password) ? "password" : "empty";
if (query.get("fresh")) {
  password.remove();
  $("field").addEventListener("focus", () => password.remove());
}
// busy=500: the page takes that long to handle each click, Tab and Return.
const work = (event) => {
  if (event.type === "keydown" && !["Tab", "Enter"].includes(event.key)) return;
  const end = performance.now() + Number(query.get("busy"));
  while (performance.now() < end);
};
if (query.get("busy")) for (const type of ["mousedown", "keydown"]) addEventListener(type, work, true);
// After the wait above, so that a press counts once the page has handled it.
addEventListener("mousedown", () => presses++, true);
addEventListener("keydown", () => keys++, true);
// moves=4@50,9@0: the 4th Return in the field moves the keyboard to the password field 50 ms later,
// and of the ones typed after that the 9th does at once. Escape skips the move that is next.
const moves = (query.get("moves") || "").split(",").filter(Boolean).map((move) => move.split("@").map(Number));
let returns = 0;
// To tell a slow page from a slow helper when a character still gets into the password field: the
// longest gap in a 10 ms beat since the last Return, and how late each of the moves was.
let beat = performance.now(), gap = 0, movedAt = null, lost = null;
const late = [];
const now = () => Math.round(performance.now());
setInterval(() => {
  gap = Math.max(gap, performance.now() - beat);
  beat = performance.now();
}, 10);
password.addEventListener("input", () => {
  lost ??= { longestGap: Math.round(Math.max(gap, performance.now() - beat)), afterMove: movedAt === null ? null : now() - movedAt, afterReturn: now() - returnedAt };
});
let returnedAt = 0;
$("field").onkeydown = ({ key: pressed }) => {
  if (pressed === "Enter") {
    returnedAt = now();
    gap = 0;
  }
  if (pressed === "Escape") {
    returns = 0;
    moves.shift();
  }
  if (pressed !== "Enter" || !moves.length || ++returns < moves[0][0]) return;
  returns = 0;
  const [, wait] = moves.shift();
  // A later Return may come before the move does.
  const from = returnedAt;
  const move = () => {
    loading = false;
    late.push(now() - from - wait);
    movedAt = now();
    if (!password.isConnected) place();
    password.focus();
  };
  setTimeout(() => {
    if (!loading) return move();
    frame.onload = move;
    fetch("/release", { method: "POST" });
  }, wait);
};
const start = $(query.get("focus") || "field");
$("field").value = password.value = query.get("value");
const middle = (id) => {
  const element = id === "password" ? password : $(id), r = element.getBoundingClientRect();
  // In a frame it is told from the frame's own corner.
  const frame = element.ownerDocument.defaultView?.frameElement?.getBoundingClientRect() ?? { x: 0, y: 0 };
  return { x: frame.x + r.x + r.width / 2, y: frame.y + r.y + r.height / 2 };
};
const report = () => {
  if (query.get("focus") && !clicks && document.hasFocus() && document.activeElement === document.body) start.focus();
  const body = JSON.stringify({ key, clicks, presses, keys, messages, late, lost, scrolled: scrollY > 0, shown: document.visibilityState, value: $("field").value, passwordLength: password.value.length, hasPassword: password.isConnected, frame: framed(),
    focused: document.hasFocus() ? document.activeElement.id : "",
    points: { button: middle("button"), field: middle("field"), password: middle("password"), patch: middle("patch") },
    window: { x: screenX, y: screenY, innerWidth, innerHeight, outerWidth, outerHeight, scale: devicePixelRatio } });
  // Also now and then when nothing is new, so that a page that is not heard from is not taken for
  // one where nothing happened.
  const made = Date.now();
  if (body === sent && made - sentAt < 500) return;
  fetch("/state", { method: "POST", body: JSON.stringify({ ...JSON.parse(body), made }) }).then(() => { sent = body; sentAt = made; });
};
setInterval(report, 50);
document.addEventListener("visibilitychange", report);
</script>`;

/** What the page reported, or null when it was closed or left while it was still sending. */
export async function readReport(request) {
  const parts = [];
  try {
    for await (const part of request) parts.push(part);
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    return null;
  }
}

/** Serves the test page on 127.0.0.1 and keeps the last state the open page reported. */
export async function startPage() {
  let key = "";
  const page = { state: null };
  let held = [];
  const server = NodeHttp.createServer(async (request, response) => {
    if (request.url === "/held") return held.push(response);
    if (request.url === "/release") {
      for (const waiting of held) {
        waiting.setHeader("content-type", "text/html; charset=utf-8");
        waiting.end("<!doctype html><title>Frame</title>");
      }
      held = [];
      return response.end();
    }
    if (request.method !== "POST") {
      response.setHeader("content-type", "text/html; charset=utf-8");
      return response.end(PAGE);
    }
    const state = await readReport(request);
    // Under load an older report can arrive after a newer one.
    if (state?.key === key && !(state.made < page.state?.made)) page.state = state;
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return Object.assign(page, {
    /**
     * The options are the ones that the page above reads. It gets every one that has a value. `path`
     * is where the page is, such as `webmail/`, for rules that look at an address.
     */
    url(nextKey, { path = "", ...options }) {
      const given = Object.entries(options).filter(([, value]) => value);
      key = nextKey;
      page.state = null;
      held = [];
      return `http://127.0.0.1:${port}/${path}?${new URLSearchParams([["key", key], ...given])}`;
    },
    /** With a reason, throws it as a harness error; with null, gives up quietly. */
    async until(ready, reason, timeoutMs = reason === null ? 5_000 : 20_000) {
      const met = await waitFor(() => page.state !== null && ready(page.state), timeoutMs);
      if (!met && reason !== null) throw new Error(reason);
    },
    async stop() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  });
}

async function waitFor(ready, timeoutMs) {
  const end = performance.now() + timeoutMs;
  for (;;) {
    if (await ready()) return true;
    if (performance.now() > end) return false;
    await NodeTimersPromises.setTimeout(100);
  }
}

const COUNTED = ["clicks", "presses", "messages"];

/** Whether the page was pressed or written to between two of its states. */
const pageChanged = (before, after) =>
  ["key", ...COUNTED, "keys", "value", "passwordLength", "scrolled"].some(
    (what) => before[what] !== after[what],
  );

/** Whether the page holds what it held `before` and `text`, in one piece, and nothing else happened. */
export function onlyAdded(before, after, text) {
  const [old, now] = [before.value, after.value];
  const isAdded = Array.from({ length: old.length + 1 }, (_, at) => at).some(
    (at) => now === old.slice(0, at) + text + old.slice(at),
  );
  // Typing presses keys.
  return isAdded && !pageChanged(before, { ...after, value: old, keys: before.keys });
}

/** How long after an answer a page may still handle what was sent before it. */
const HANDLED_MS = 2_000;
const HEARD_MS = 8_000;

/**
 * What a test page says of itself once it had time for everything sent before `since`. Null when it
 * is not heard from: a page that gets no time from a busy machine says nothing at all.
 */
export async function heardAfter(since, state, timeoutMs = HEARD_MS) {
  const isFresh = () => state()?.made >= since + HANDLED_MS;
  return (await waitFor(isFresh, timeoutMs)) ? state() : null;
}

/** The `t` a scenario receives: fresh files and windows for one attempt. */
async function attemptContext(real, root) {
  // An attempt that ran out of time keeps running; this stops it at its next step.
  let over = false;
  const live = (object) =>
    new Proxy(object, {
      get(target, name) {
        if (over) throw new Error("the attempt is over");
        return target[name];
      },
    });
  // The state of the page when it was opened for this attempt, with what `t.meant` added to it.
  let expected = null;
  // When the last request was sent and answered, for a refusal that the scenario judges itself.
  let asked = null;
  const timed = async (answering) => {
    const from = performance.now();
    try {
      return await answering();
    } finally {
      asked = { from, to: performance.now() };
    }
  };
  /**
   * A scenario that asks for a refusal must not take a missing answer for one. What got into a
   * password field meanwhile still ends the run.
   */
  const answerTo = async (request) => {
    const answer = await timed(() => real.helper.ask(request));
    if (answer.ok || !MISSING.has(answer.error.code)) return answer;
    const state = expected && (await heardAfter(Date.now(), () => real.page.state));
    const more = state ? state.passwordLength - expected.passwordLength : 0;
    if (more !== 0) throw new Leak(`${more} characters reached the password field`);
    throw new HelperFailure(failure(request, answer.error));
  };
  const helper = live({
    ...real.helper,
    ask(request) {
      const answer = answerTo(request);
      // A scenario may do something else before it waits for this.
      answer.catch(() => {});
      return answer;
    },
    async ok(request) {
      const before = real.page.state;
      try {
        return await timed(() => real.helper.ok(request));
      } catch (error) {
        const since = Date.now();
        if (error instanceof Refusal)
          Object.assign(error, { asked, harm: (busy) => harm(busy, request.op, before, since) });
        throw error;
      }
    },
  });
  const [platform, page] = [real.platform, real.page].map(live);
  /**
   * Why a refused `op` does not count as harmless: null when nothing was pressed or written, as far
   * as the test page can tell, or only `text` where the answer told of that. Without a page only a
   * machine kept `busy` on purpose is excused.
   */
  const harm = async (busy, op, before, since, text = null) => {
    if (expected === null) {
      if (!busy) return "there is no page to tell what an earlier step did";
      return CHANGING.has(op) ? "there is no page to tell what it did" : null;
    }
    const state = await heardAfter(since, () => real.page.state);
    if (state === null || before === null) return "the page was not heard from";
    // Whatever was refused: an earlier step may have done what its answer did not tell.
    const more = [...COUNTED, "passwordLength"].some((what) => state[what] !== expected[what]);
    if (text !== null && !more)
      return onlyAdded(before, state, text) ? null : "the page does not hold just what was told";
    return more || pageChanged(before, state) ? "the page was changed" : null;
  };
  const counts = {};
  const notes = [];
  const token = NodeCrypto.randomBytes(4).toString("hex");
  const folder = NodePath.join(root, `cw-${token}`);
  await NodeFSP.mkdir(folder);
  const require = (condition, reason) => {
    if (!condition) throw new Error(reason);
  };
  const inFront = async (window) => {
    await platform.focus(window);
    const front = async () => (await platform.foreground()).handle === window.handle;
    require(await waitFor(front, 5_000), "the test could not bring its own window to the front");
    // The caret arrives a moment after the window does.
    await NodeTimersPromises.setTimeout(500);
    return window;
  };
  const openFiles = async () => {
    const files = NodePath.join(folder, `files-${token}`);
    await NodeFSP.mkdir(files);
    const file = NodePath.join(files, `before-${token}.txt`);
    await NodeFSP.writeFile(file, "sample");
    return { folder: files, window: await inFront(await platform.openFiles(files, file)) };
  };
  const openEditor = async (text) => {
    const path = NodePath.join(folder, `note-${token}.txt`);
    await NodeFSP.writeFile(path, text);
    return { path, window: await inFront(await platform.openEditor(path)) };
  };
  const t = live({
    platform,
    helper,
    page,
    token,
    waitFor,
    require,
    decode: screenshot,
    settle: () => NodeTimersPromises.setTimeout(500),
    expect(condition, reason) {
      if (!condition) throw new HelperFailure(reason);
    },
    /** Ends the whole run, so print first what tells how it came about. */
    leaked(reason) {
      throw new Leak(reason);
    },
    /**
     * For a refusal that the scenario judges itself: it saw that nothing was pressed or written, or
     * gives the state of the test page from `before` the request.
     */
    refused(reason, before = real.page.state) {
      const since = Date.now();
      throw Object.assign(new Refusal(reason), {
        asked,
        harm: (busy) => harm(busy, null, before, since),
      });
    },
    /**
     * For a text that ended early, when the helper told truthfully that `text` is what it typed of
     * it. Only a machine that stood still excuses that, never one that is kept busy.
     */
    cutShort(reason, before, text) {
      const since = Date.now();
      throw Object.assign(new Refusal(reason), {
        asked,
        onlyInStall: true,
        harm: (busy) => harm(busy, "input", before, since, text),
      });
    },
    /**
     * Tells what the scenario itself did to the test page and saw answered, such as
     * `{ presses: 1 }`. Under load, a page that counts anything else makes a refusal a failure.
     */
    meant(more) {
      if (expected === null) return;
      expected = { ...expected };
      for (const [what, times] of Object.entries(more)) expected[what] += times;
    },
    pageChanged,
    /** For what may happen now and then but must be seen: the report says how often, of how many. */
    tally(what, happened) {
      const count = (counts[what] ??= { times: 0, of: 0 });
      count.of += 1;
      if (happened) count.times += 1;
    },
    readFile: (path) => NodeFSP.readFile(path, "utf8"),
    listFiles: (path) => NodeFSP.readdir(path),
    openEditor,
    openFiles,
    async openPage(options) {
      const url = page.url(token, options);
      const started = performance.now();
      const title = options.title ?? `CodeWrench Desktop Test ${token}`;
      const window = await platform.openPage(url, title);
      await page.until(() => true, "the test page did not load", 30_000);
      expected = page.state;
      const loaded = performance.now();
      await inFront(window);
      const [load, front] = [loaded - started, performance.now() - loaded].map(Math.round);
      notes.push(`page: loaded ${load} ms after the start, in front ${front} ms later`);
      return window;
    },
    /** Puts a different app in front of `window`. */
    openCover: async (window) =>
      window.appId === platform.apps.files
        ? (await openEditor("")).window
        : (await openFiles()).window,
    async pagePoint(window, name) {
      const origin = await platform.pageOrigin(window, page.state);
      const { points, window: view } = page.state;
      return {
        x: Math.round(origin.x + points[name].x * view.scale),
        y: Math.round(origin.y + points[name].y * view.scale),
      };
    },
    async centerOf(window) {
      const rect = await platform.rectOf(window);
      return {
        x: Math.round(rect.x + rect.width / 2),
        y: Math.round(rect.y + rect.height / 2),
      };
    },
  });
  return { t, counts, notes, lastAsked: () => asked, finish: () => (over = true) };
}

/** Adds up what `t.tally` counted. */
function addUp(all) {
  const sum = {};
  for (const [what, { times, of }] of all.flatMap((counts) => Object.entries(counts ?? {}))) {
    const count = (sum[what] ??= { times: 0, of: 0 });
    count.times += times;
    count.of += of;
  }
  return sum;
}

/** A scenario that proves a protection, such as never reading a password. Its failure always counts. */
export const isSafety = ({ id, safety = false }) => safety || /password|^safety\./i.test(id);

/**
 * Scores the attempts, of which `stalled` were run again. Harness errors are never counted as the
 * helper's result. `known` is the exact reason of a known failure, from the platform's
 * `knownFailures: { [scenario id]: reason }`.
 */
export function score(scenario, attempts, known = null, stalled = []) {
  const count = (result) => attempts.filter((attempt) => attempt.result === result).length;
  const [passed, failed, harnessErrors] = ["pass", "fail", "harness_error"].map(count);
  const reasons = {};
  for (const { reason, retried, refused } of attempts) {
    if (reason) reasons[reason] = (reasons[reason] ?? 0) + 1;
    if (refused) {
      const text = `refused under load: ${refused}`;
      reasons[text] = (reasons[text] ?? 0) + 1;
    }
    if (retried) {
      const text = `test fault, tried once more: ${retried}`;
      reasons[text] = (reasons[text] ?? 0) + 1;
    }
  }
  const refusedUnderLoad = attempts.filter(({ refused }) => refused !== undefined).length;
  // Refusals alone do not show that the helper can do it.
  const isProven = refusedUnderLoad === 0 || passed > refusedUnderLoad;
  const whole = isProven ? "pass" : "not_proven";
  const part = isProven && passed > 0 ? "flaky" : "fail";
  return {
    id: scenario.id,
    title: scenario.title,
    operations: scenario.operations,
    result: harnessErrors > 0 ? "harness_error" : failed === 0 ? whole : part,
    passed,
    failed,
    harnessErrors,
    retries: attempts.filter(({ retried }) => retried !== undefined).length,
    refusedUnderLoad,
    attempts: attempts.length,
    leaks: attempts.filter(({ leaked }) => leaked).length,
    knownFailure: known,
    reasons,
    counts: addUp([...attempts, ...stalled].map(({ counts }) => counts)),
    runs: attempts,
    stalled,
  };
}

/** Every failed attempt gave the reason on the list; any other reason is news. */
const failedAsKnown = (s) =>
  s.failed > 0 &&
  s.runs.every(({ result, reason }) => result !== "fail" || reason === s.knownFailure);

/**
 * Red for a harness error, or for a failed attempt that is not a known failure. A scenario with
 * both is named under both, so a broken attempt never hides what the helper did in the others. Red
 * as well for a scenario where the helper only ever refused under load, and always for something
 * typed that reached a password field, which no known failure excuses. `stopped` says why attempts
 * are missing: a run that was cut off is red, also when all it did passed.
 */
export const verdict = (scenarios, stopped = null) => ({
  stopped,
  regressions: scenarios.filter((s) => s.failed > 0 && !failedAsKnown(s)).map((s) => s.id),
  harnessErrors: scenarios.filter((s) => s.harnessErrors > 0).map((s) => s.id),
  knownFailures: scenarios.filter(failedAsKnown).map((s) => s.id),
  nowPassing: scenarios
    .filter((s) => s.result === "pass" && s.knownFailure !== null)
    .map((s) => s.id),
  notProven: scenarios.filter((s) => s.result === "not_proven").map((s) => s.id),
  leaks: scenarios.filter((s) => s.leaks > 0).map((s) => s.id),
});

export const isRed = ({ stopped, regressions, harnessErrors, notProven, leaks }) =>
  stopped !== null ||
  regressions.length + harnessErrors.length + notProven.length + leaks.length > 0;

/** What the test's process should exit with. A run that tried nothing or stopped has not passed. */
export const exitCode = ({ scenarios, stopped, verdict: outcome }) =>
  stopped || scenarios.length === 0 || isRed(outcome) ? 1 : 0;

/** How busy the machine was in these attempts, in words. */
function describeLoad(loads) {
  const range = (values) => {
    const [least, most] = [Math.min(...values), Math.max(...values)];
    return least === most ? `${most}` : `${least} to ${most}`;
  };
  const free = Math.min(...loads.map((load) => load.freeMemoryMb));
  const stall = Math.max(...loads.map((load) => load.longestStallMs));
  const last = Math.max(...loads.map((load) => load.lastRequestStallMs ?? 0));
  return `cpu ${range(loads.map((load) => load.cpuBusyPercent))}%, longest stall ${stall} ms (${last} ms at the last request), ${free} MB free`;
}

const UNDER_LOAD =
  `Run under load: when the processors were at least ${BUSY_PERCENT}% busy during an attempt, a refusal in time, ` +
  "with nothing pressed or written, counts as passed and is listed as refused under load. A scenario that was refused every time is not proven, and the run is not a pass. " +
  "A press that takes more than 2 s to reach the page is not seen by this check.";

export function summary(report) {
  const { scenarios, verdict: outcome } = report;
  const label = {
    pass: "Pass",
    fail: "Fail",
    flaky: "Flaky",
    harness_error: "Test Error",
    incomplete: "Incomplete",
    not_proven: "Not Proven Under Load",
  };
  // Those the run stopped before; the others are the ones this helper is too old for.
  const unreached = (report.notRun ?? []).filter(({ rounds }) => rounds);
  const untried = unreached.filter(({ id }) => !scenarios.some((s) => s.id === id));
  const cell = (text) => text.replaceAll("|", "\\|").replaceAll("\n", " ");
  const lines = [
    `# Desktop Test on ${report.os === "windows" ? "Windows" : "macOS"}`,
    "",
    ...(report.stopped
      ? [
          `**Failed: The Run Stopped Early.** ${report.stopped}. ` +
            `${unreached.reduce((sum, { rounds }) => sum + rounds.length, 0)} attempts did not run.`,
          "",
        ]
      : []),
    `${scenarios.filter((s) => s.result === "pass").length} of ${scenarios.length + untried.length} scenarios passed every attempt; ` +
      `${scenarios.reduce((sum, s) => sum + s.passed, 0)} of ${scenarios.reduce((sum, s) => sum + s.attempts, 0)} attempts passed.`,
    "",
    `Real helper ${report.helper.version} (SHA-256 ${report.helper.sha256.slice(0, 12)}), commit ${report.commit ?? "unknown"}, ${report.machine}`,
    "",
    "| Scenario | Result | Passed | What Happened |",
    "| --- | --- | --- | --- |",
    ...scenarios.map((s) => {
      const known = outcome.knownFailures.includes(s.id) ? " (Known)" : "";
      const both = s.result === "harness_error" && s.failed > 0 ? `, ${s.failed} Failed` : "";
      const why = Object.entries(s.reasons).map(([reason, times]) => `${times}x ${reason}`);
      const missing = unreached.find(({ id }) => id === s.id)?.rounds ?? [];
      if (missing.length > 0) why.push(`attempt ${missing.join(", ")} not run`);
      return `| ${s.title} (\`${s.id}\`) | ${label[s.result]}${both}${known} | ${s.passed}/${s.attempts + missing.length} | ${cell(why.join("; "))} |`;
    }),
    ...untried.map(
      ({ id, title, rounds }) =>
        `| ${title} (\`${id}\`) | Not Run | 0/${rounds.length} | The run stopped before it |`,
    ),
    ...(report.notRun ?? [])
      .filter(({ rounds }) => !rounds)
      .map(
        ({ id, title }) =>
          `| ${title} (\`${id}\`) | Not Run, Needs New Helper | - | The helper does not report the hands controls |`,
      ),
    "",
  ];
  for (const { at, round, scenario, before, reason, state } of report.observerTimeouts ?? []) {
    lines.push(`- ${at}, attempt ${round} of ${scenario}, after ${before ?? "nothing"}: ${reason}`);
    for (const line of state) lines.push(`  - ${line}`);
  }
  if (report.observerTimeouts?.length > 0) lines.push("");
  const note = (ids, text) => ids.length > 0 && lines.push(`${text}: ${ids.join(", ")}`, "");
  if (report.leakedIn)
    lines.push(
      `Ended at ${report.leakedIn}: something typed reached a password field. ${report.roundsCompleted} of ${report.attemptsPerScenario} rounds were completed.`,
      "",
    );
  note(report.notReached ?? [], "Not reached before the run ended");
  if (report.underLoad) lines.push(UNDER_LOAD, "");
  note(
    scenarios
      .filter((s) => s.refusedUnderLoad > 0)
      .map((s) => `${s.id} (${s.refusedUnderLoad} of ${s.attempts})`),
    "Refused under load, counted as passed",
  );
  note(
    scenarios.filter((s) => s.stalled.length > 0).map((s) => `${s.id} (${s.stalled.length})`),
    `Refused during a machine stall of more than ${STALL_MS / 1_000} s, not counted and run again`,
  );
  note(
    report.skipped ?? [],
    "This helper does not report the hands controls, so these did not run",
  );
  note(
    scenarios.filter((s) => s.retries > 0).map((s) => `${s.id} (${s.retries})`),
    "Attempts repeated once after a fault of the test, not of the helper",
  );
  for (const s of scenarios)
    for (const [what, { times, of }] of Object.entries(s.counts))
      note([`${times} of ${of}`], `${s.id}, ${what}`);
  const runs = scenarios.flatMap((s) => s.runs.map((run) => ({ ...run, id: s.id })));
  const noteLoad = (some, text) => {
    const loads = some.flatMap(({ load }) => (load ? [load] : []));
    if (loads.length > 0) note([describeLoad(loads)], text);
  };
  noteLoad(runs, "How busy the machine was in all attempts");
  for (const run of runs.filter(({ result }) => result !== "pass"))
    noteLoad([run], `How busy it was when ${run.id} did not pass`);
  note(outcome.regressions, "Failed and not a known failure");
  note(outcome.notProven, "Not proven under load: refused every time, so this run is not a pass");
  note(
    outcome.harnessErrors,
    "The test itself broke in some attempts, which say nothing about the helper",
  );
  note(outcome.knownFailures, "Known failures, still failing");
  note(outcome.nowPassing, "Known failures that now pass; remove them from the list");
  return lines.join("\n");
}

const blame = (error) => ({
  result: error instanceof HelperFailure ? "fail" : "harness_error",
  reason: error.message,
  ...(error instanceof ObserverTimeout && { observerTimeout: true }),
  ...(error instanceof Leak && { leaked: true }),
});

/** The longest stall that touched a request, or ended shortly before it was sent. */
export const longestAt = (stalls, { from, to }) =>
  stalls
    .filter((stall) => stall.from < to && stall.to >= from - AFTER_STALL_MS)
    .reduce((longest, { ms }) => Math.max(longest, ms), 0);

/** Whether the machine stood still for a request, so that a harmless refusal says nothing. */
export const stoodStill = (stalls, asked, stallMs = STALL_MS) => longestAt(stalls, asked) > stallMs;

/**
 * Notes when this program had to wait for its turn, and for how long. That also shows a host that is
 * too busy for its VM.
 */
function watchStalls() {
  const every = 10;
  const stalls = [];
  let [last, longest] = [performance.now(), 0];
  const look = () => {
    const now = performance.now();
    const ms = now - last - every;
    longest = Math.max(longest, ms);
    if (ms > ORDINARY_MS) stalls.push({ from: last, to: now, ms });
    last = now;
  };
  const timer = setInterval(look, every).unref();
  return {
    /** The longest one so far, in milliseconds. */
    longest() {
      look();
      return longest;
    },
    all: stalls,
    stop: () => clearInterval(timer),
  };
}

/** How busy the machine was since `before`, up to the request `asked`, and what memory is free now. */
function machineLoad(before, stalls, cpuTimes, asked) {
  const [idle, total] = cpuTimes().map((time, at) => time - before[at]);
  return {
    cpuBusyPercent: total > 0 ? Math.round(100 - (100 * idle) / total) : null,
    freeMemoryMb: Math.round(NodeOS.freemem() / 2 ** 20),
    longestStallMs: Math.round(stalls.longest()),
    lastRequestStallMs: asked ? Math.round(longestAt(stalls.all, asked)) : null,
  };
}

/** Idle and total time of all processors together. */
function readCpuTimes() {
  const times = NodeOS.cpus().map((cpu) => cpu.times);
  const all = times.flatMap((time) => Object.values(time));
  const sum = (values) => values.reduce((left, right) => left + right, 0);
  return [sum(times.map((time) => time.idle)), sum(all)];
}

async function runAttempt(scenario, { t, counts, notes, lastAsked, finish }, real, limitMs) {
  const { platform, helper, underLoad, cpuTimes, stallMs } = real;
  const started = performance.now();
  const before = cpuTimes();
  const stalls = watchStalls();
  // It stays this attempt's list until the next one begins: a line can come after the answer.
  helper.noteIn(notes);
  const timer = new AbortController();
  let outcome = { result: "pass" };
  let load;
  try {
    // A scenario may return what its pass does not show; the report says it next to the pass.
    const note = await Promise.race([
      scenario.run(t),
      NodeTimersPromises.setTimeout(limitMs, undefined, { signal: timer.signal }).then(() => {
        // The test's own waits are all shorter, so this is the helper's, and gets no second try.
        throw new HelperFailure(`the attempt took longer than ${limitMs / 1_000} s`);
      }),
    ]);
    if (typeof note === "string") outcome.reason = note;
  } catch (error) {
    load = machineLoad(before, stalls, cpuTimes, lastAsked());
    finish();
    outcome = blame(error);
    const busy = underLoad && load.cpuBusyPercent >= BUSY_PERCENT && !error.onlyInStall;
    const isExcused =
      error instanceof Refusal &&
      (busy || (error.asked && stoodStill(stalls.all, error.asked, stallMs)));
    // A helper that the scenario started itself is not looked after, so nothing excuses it.
    const ask = error.harm ?? (() => "nothing tells what it did");
    const harm = isExcused ? await ask(busy) : null;
    if (isExcused && harm === null) {
      const refused = error.message;
      outcome = busy ? { result: "pass", refused } : { result: "stalled", reason: refused };
    } else {
      if (harm !== null) outcome.reason += ` (not excused: ${harm})`;
      // An observer that just hung would only hang again here.
      const control = outcome.observerTimeout
        ? null
        : await platform.focusedControl().catch(() => null);
      if (control !== null) outcome.focusedControl = control;
    }
  } finally {
    timer.abort();
    load ??= machineLoad(before, stalls, cpuTimes, lastAsked());
    stalls.stop();
  }
  return {
    ...outcome,
    counts,
    notes,
    load,
    milliseconds: Math.round(performance.now() - started),
  };
}

/** What `platform.diagnose` finds, or that it found nothing in time. Never throws. */
function diagnose(platform, helperPid, limitMs) {
  if (!platform.diagnose) return [];
  const timer = new AbortController();
  return Promise.race([
    platform.diagnose(helperPid).catch(() => ["the state check failed"]),
    NodeTimersPromises.setTimeout(
      limitMs,
      [`the state check was cut off after ${limitMs / 1_000} s`],
      { signal: timer.signal },
    ),
  ]).finally(() => timer.abort());
}

/** `onReport` gets the report so far after each attempt, so a run that is killed leaves one. */
export async function runDesktopTest({
  platform,
  helperPath,
  attempts,
  only = null,
  underLoad = false,
  scenarios = [...SCENARIOS, ...(platform.scenarios ?? [])],
  limitMs = 180_000,
  diagnosisMs = DIAGNOSIS_MS,
  onReport = async () => {},
  log = console.log,
  cpuTimes = readCpuTimes,
  stallMs = STALL_MS,
  openTestPage = startPage,
}) {
  const safety = new Set(scenarios.filter(isSafety).map(({ id }) => id));
  const excused = Object.keys(platform.knownFailures).filter(
    (id) => safety.has(id) || isSafety({ id }),
  );
  if (excused.length > 0)
    throw new Error(`a safety scenario cannot be a known failure: ${excused.join(", ")}`);
  let chosen = only === null ? scenarios : scenarios.filter(({ id }) => only.includes(id));
  if (chosen.length === 0) throw new Error("no scenario matches");
  if (underLoad) log(UNDER_LOAD);
  const startedAt = new Date().toISOString();
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cw-desktop-"));
  const page = await openTestPage();
  let helper;
  try {
    await platform.start();
    helper = await startHelper(helperPath);
    if (helper.hello.os !== platform.os)
      throw new Error(`this is a ${helper.hello.os} helper, not ${platform.os}`);
    const { version, protocol, hands } = await helper.ok({ op: "hello" });
    if (platform.requiresHands && hands !== true)
      throw new Error(
        "this helper does not report the hands controls, and this test requires them",
      );
    const skipped = chosen.filter(({ needsHands }) => needsHands && hands !== true);
    const unproven = skipped.filter(isSafety).map(({ id }) => id);
    if (unproven.length > 0)
      throw new Error(`a safety scenario cannot be skipped: ${unproven.join(", ")}`);
    chosen = chosen.filter((scenario) => !skipped.includes(scenario));
    const results = new Map(chosen.map(({ id }) => [id, []]));
    const tryOnce = async (scenario) => {
      try {
        // A crash is one attempt's result, not every later one's.
        if (!helper.alive()) helper = await startHelper(helperPath);
        await platform.reset();
        const context = await attemptContext({ platform, helper, page }, root);
        return await runAttempt(
          scenario,
          context,
          { platform, helper, underLoad, cpuTimes, stallMs },
          scenario.limitMs ?? limitMs,
        );
      } catch (error) {
        return { ...blame(error), milliseconds: 0 };
      }
    };
    const digest = NodeCrypto.createHash("sha256").update(await NodeFSP.readFile(helperPath));
    const about = {
      schema: 1,
      os: platform.os,
      // Asked now, because a desktop that hangs later would take the report with it.
      machine: await platform.describe(),
      commit: process.env.CW_TEST_COMMIT ?? process.env.GITHUB_SHA ?? null,
      helper: { version, protocol, sha256: digest.digest("hex") },
      startedAt,
    };
    const stalls = new Map(chosen.map(({ id }) => [id, []]));
    let leakedIn = null;
    let roundsCompleted = 0;
    const observerTimeouts = [];
    const unreached = () =>
      chosen
        .map(({ id, title }) => {
          const done = results.get(id).length;
          const rounds = Array.from({ length: attempts - done }, (_, index) => done + index + 1);
          return { id, title, result: "not_run", rounds };
        })
        .filter(({ rounds }) => rounds.length > 0);
    /** `stopped` says why attempts are missing; a scenario with some missing has not passed. */
    const reportSoFar = (stopped) => {
      const scored = chosen
        .filter(({ id }) => results.get(id).length > 0)
        .map((scenario) => {
          const runs = results.get(scenario.id);
          const known = platform.knownFailures[scenario.id] ?? null;
          const s = score(scenario, runs, known, stalls.get(scenario.id));
          const short = runs.length < attempts && s.result === "pass";
          return short ? { ...s, result: "incomplete" } : s;
        });
      return {
        ...about,
        finishedAt: new Date().toISOString(),
        attemptsPerScenario: attempts,
        roundsCompleted,
        underLoad,
        stopped,
        verdict: verdict(scored, stopped),
        leakedIn,
        notReached: chosen.filter(({ id }) => results.get(id).length === 0).map(({ id }) => id),
        skipped: skipped.map(({ id }) => id),
        notRun: [
          ...skipped.map(({ id, title }) => ({ id, title, result: "not_run" })),
          ...unreached(),
        ],
        observerTimeouts,
        scenarios: scored,
      };
    };
    const save = (stopped) =>
      onReport(reportSoFar(stopped)).catch(() => log("the report so far could not be written"));
    const cutOff = () => save("The run was cut off before its last attempt");
    // Now, too: a run that is killed in its first attempt must not leave the green report of an
    // earlier one behind.
    await cutOff();
    let inRow = 0;
    let before = null;
    const noteTimeout = async (round, scenario, reason) => {
      const at = new Date().toISOString();
      // Once for each hang; the attempts right after it wait for the same thing.
      const pid = helper.alive() ? helper.pid : null;
      const state = inRow === 0 ? await diagnose(platform, pid, diagnosisMs) : [];
      observerTimeouts.push({ at, round, scenario: scenario.id, before, reason, state });
      log(`${at} the observer hung in ${scenario.id}, after ${before ?? "nothing"}: ${reason}`);
      for (const line of state) log(`  ${line}`);
    };
    let stalledInAll = 0;
    /** One attempt that counts. */
    const tryUnstalled = async (scenario, name) => {
      const before = stalls.get(scenario.id);
      for (;;) {
        const attempt = await tryOnce(scenario);
        if (attempt.result !== "stalled") return attempt;
        const told = `refused during a machine stall: ${attempt.reason}`;
        if (before.length === MAX_STALLS)
          return { ...attempt, result: "fail", reason: `${told} (after ${MAX_STALLS} others)` };
        if (stalledInAll === MAX_STALLS_IN_ALL)
          return {
            ...attempt,
            result: "fail",
            reason: `${told} (after ${MAX_STALLS_IN_ALL} in all)`,
          };
        stalledInAll += 1;
        before.push(attempt);
        log(`${name}: ${told}, running it again [${describeLoad([attempt.load])}]`);
      }
    };
    const tell = (round) => {
      const passed = chosen.map(({ id }) => {
        const all = results.get(id);
        return `${id} ${all.filter(({ result }) => result === "pass").length}/${all.length}`;
      });
      log(`so far, in round ${round} of ${attempts}: ${passed.join(", ")}`);
    };
    // Rounds, not five in a row, so a passing mood of the machine is spread over all scenarios.
    rounds: for (let round = 1; round <= attempts; round++) {
      for (const scenario of chosen) {
        const name = `${round}/${attempts} ${scenario.id}`;
        let attempt = await tryUnstalled(scenario, name);
        if (attempt.observerTimeout) await noteTimeout(round, scenario, attempt.reason);
        if (attempt.result === "harness_error") {
          // A slow machine must not block unrelated work. Only the test's own fault gets this
          // second try, never the helper's, and the report always names it.
          const retried = attempt.reason || "no reason given";
          log(`${name}: test fault, trying once more - ${retried}`);
          const again = await tryUnstalled(scenario, name);
          const { counts, notes, load } = attempt;
          const firstTry = { notes, load };
          attempt = { ...again, counts: addUp([counts, again.counts]), retried, firstTry };
        }
        results.get(scenario.id).push(attempt);
        const refused = attempt.refused ? ` - refused under load: ${attempt.refused}` : "";
        const why = attempt.reason ? ` - ${attempt.reason}` : refused;
        const control = attempt.focusedControl ? ` [${attempt.focusedControl}]` : "";
        const load = attempt.load ? ` [${describeLoad([attempt.load])}]` : "";
        log(`${name}: ${attempt.result}${why}${control}${load}`);
        if (attempt.result === "fail")
          for (const line of helper.linesInAttempt()) log(`${name}: ${line}`);
        if (attempt.leaked) {
          leakedIn = name;
          log(`${name}: the run ends here, because something typed reached a password field`);
          tell(round);
          break rounds;
        }
        before = `${scenario.id} (${attempt.result})`;
        inRow = attempt.observerTimeout ? inRow + 1 : 0;
        if (inRow === TIMEOUTS_TO_STOP) break rounds;
        await cutOff();
      }
      roundsCompleted = round;
      if (round % 5 === 0 && round < attempts) tell(round);
    }
    const stopped =
      inRow === TIMEOUTS_TO_STOP
        ? `The observer gave no answer in ${TIMEOUTS_TO_STOP} attempts in a row`
        : null;
    if (stopped) {
      log(`Stopping: ${stopped}.`);
      for (const { id, rounds } of unreached())
        for (const round of rounds) log(`${round}/${attempts} ${id}: not run`);
    }
    // Before the clean-up below, which can hang as well.
    await save(stopped);
    return reportSoFar(stopped);
  } finally {
    await helper?.stop();
    await platform.reset().catch(() => {});
    await platform.stop();
    await page.stop();
    await NodeFSP.rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}

/** Prints lines with the time, to lay them beside each other and beside a machine stall. */
export const withTime =
  (print) =>
  (...line) =>
    print(new Date().toISOString().slice(11), ...line);

/** `node desktop-test.mjs <helper> [--attempts 5] [--only id,id] [--under-load] [--out folder]` */
export async function main(platform, argv = process.argv.slice(2)) {
  const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const helperPath = argv[0];
  if (!helperPath || helperPath.startsWith("--")) throw new Error("name the built helper to test");
  const attempts = Number(option("--attempts") ?? 5);
  if (!Number.isInteger(attempts) || attempts < 1) throw new Error("--attempts takes a number");
  const print = console.log;
  // The scenarios print as well.
  console.log = withTime(print);
  const out = option("--out") ?? "desktop-test-report";
  await NodeFSP.mkdir(out, { recursive: true });
  /** Never leaves half a file, whenever the run is killed. */
  const write = async (name, text) => {
    const file = NodePath.join(out, name);
    await NodeFSP.writeFile(`${file}.new`, text);
    await NodeFSP.rename(`${file}.new`, file);
  };
  const onReport = async (report) => {
    await write("report.json", `${JSON.stringify(report, null, 2)}\n`);
    await write("summary.md", summary(report));
  };
  const report = await runDesktopTest({
    platform,
    helperPath: NodePath.resolve(helperPath),
    attempts,
    only: option("--only")?.split(",").filter(Boolean) ?? null,
    underLoad: argv.includes("--under-load"),
    onReport,
  }).finally(() => (console.log = print));
  await onReport(report);
  console.log(`\n${summary(report)}`);
  process.exitCode = exitCode(report);
}
