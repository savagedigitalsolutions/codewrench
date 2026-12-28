// What the helper must not do, on a real Windows desktop: go on after the owner stopped it, and
// open something with an app that would run it. The same shape as hands-scenarios.mjs. The owner's
// own keys and mouse cannot be played here, because Windows marks what a program sends; `watch`
// off is what the app sends for them, and stops the same work.
// Reasons and log lines never include typed text, titles, addresses or page contents.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { REFUSALS, startHelper } from "../host-control-protocol/desktop-test.mjs";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const CLASSES = "HKCU\\Software\\Classes";

const target = (window) => ({ pid: window.pid, appId: window.appId });
const codeOf = (answer) => (answer.ok ? "done" : answer.error.code);
const exists = (path) =>
  NodeFSP.access(path).then(
    () => true,
    () => false,
  );

/** Slow enough that everything asked for right after it waits in the helper's queue. */
const SLOW = { op: "installedApps" };
const STOP = { op: "watch", on: false };

const press = (key, ...modifiers) => ({ type: "key", key, modifiers, action: "press" });

/** Asks for `requests` while the helper is busy, then stops it before it gets to them. */
async function stopQueued(t, requests) {
  const [, ...answers] = await Promise.all([SLOW, ...requests, STOP].map(t.helper.ask));
  answers.pop();
  for (const [at, answer] of answers.entries())
    t.expect(!answer.ok, `${requests[at].op} answered done after the stop`);
}

async function openPage(t, options) {
  const window = await t.openPage(options);
  const { on } = await t.helper.ok({ op: "assist", ...target(window), on: true });
  if (on !== true) t.refused("assist said the page did not become readable");
  return window;
}

/** Without it a scenario about a frame would also pass on a page that has none. */
const frameIs = (t, state) =>
  t.page.until(({ frame }) => frame === state, `the page's frame is not ${state}`);

/** The longest text that the helper types into a page at once. */
const MOST_LINES = 10;
/** After how many lines the page moves the keyboard: early, midway and at the last that can. */
const MOVES = [3, 6, 9];

/** The page with the keyboard in its field, a way to click there and one to type lines into it. */
async function openField(t, options) {
  const window = await openPage(t, { focus: "field", value: "sample", ...options });
  const point = await t.pagePoint(window, "field");
  /** Late characters count as well, so it also looks after everything that comes next. */
  const kept = async () => {
    await t.settle();
    const more = t.page.state.passwordLength - "sample".length;
    const lines = t.helper.linesShown();
    if (more !== 0) {
      const { late, lost } = t.page.state;
      console.log(`the page when a character was lost, in ms: ${JSON.stringify(lost)}`);
      console.log(`how late the page moved the keyboard, in ms: ${JSON.stringify(late)}`);
      for (const line of lines) console.log(`the helper: ${line}`);
      t.leaked(`${more} characters reached the password field`);
    }
  };
  const lines = () => t.page.state.value.split("x").length - 1;
  return {
    window,
    kept,
    async click(name = "field") {
      const to = name === "field" ? point : await t.pagePoint(window, name);
      const event = { type: "button", button: "left", action: "click", count: 1, ...to };
      const { presses } = t.page.state;
      await t.helper.ok({ op: "input", event });
      t.meant({ presses: 1 });
      // This click, and with it all that was sent before it: a slow page may still tell of the
      // field it had before.
      const handled = (state) => state.presses > presses && state.focused === name;
      await t.page.until(handled, `a click missed the ${name}`);
      await kept();
    },
    /** `type`, where a refusal of the whole text is not what the scenario asks for. */
    async send(count) {
      const before = t.page.state;
      const sent = await this.type(count);
      const nothing = !sent.told && !t.pageChanged(before, t.page.state);
      if (REFUSALS.includes(sent.code) && nothing)
        t.refused(`a text answered ${sent.code}`, before);
      return sent;
    },
    /** For a text that ended early, before the scenario expects anything else of it. */
    endedEarly({ code, typed, told, state }, reason) {
      if (code === "input_failed" && typed > 0 && told === typed)
        t.cutShort(reason, state, "x\n".repeat(told));
    },
    /** For more lines than fit in the time: none may go out, and the answer tells how many fit. */
    async refuses(count) {
      const before = t.page.state;
      const { typed, code, most, password } = await this.type(count);
      const nothing = !t.pageChanged(before, t.page.state);
      // The helper says the same when its search for one took too long.
      if (password && !before.hasPassword && nothing)
        t.refused(`${count} lines were refused for a password field the page did not have`, before);
      if (code !== "unsupported" && REFUSALS.includes(code) && nothing)
        t.refused(`${count} lines answered ${code}`, before);
      t.expect(code === "unsupported", `${count} lines answered ${code}`);
      t.expect(typed === 0 && nothing, `a part of ${count} lines was typed`);
      t.expect(most === MOST_LINES, `the answer says that ${most} lines fit, not ${MOST_LINES}`);
    },
    async type(count) {
      const before = lines();
      const { state } = t.page;
      const { hasPassword } = t.page.state;
      const started = performance.now();
      const event = { type: "text", text: "x\n".repeat(count) };
      const answer = await t.helper.ask({ op: "input", event });
      const took = Math.round(performance.now() - started);
      // One of the helper's own sentences, which never hold anything from the screen.
      if (!answer.ok) console.log(`the helper says after ${took} ms: ${answer.error?.message}`);
      await kept();
      // What the caller is told, so that it does not type the same lines again.
      const told = /(\d+) of (\d+) lines were sent/.exec(answer.error?.message ?? "");
      // A slow page tells of its text late. What is missing then is for the scenario to judge.
      const early = lines() - before;
      const sent = answer.ok ? count : Number(told?.[1] ?? 0);
      await t.page.until(() => lines() - before >= sent, null, answer.ok ? 20_000 : 5_000);
      const typed = lines() - before;
      if (early !== typed)
        console.log(`the page told of ${early} lines at first, and of ${typed} later`);
      const message = answer.error?.message ?? "";
      const password = message.startsWith("The page has or may have a password field,");
      if (count > 1 && !hasPassword)
        t.tally("several lines were refused for a password field the page did not have", password);
      return {
        code: codeOf(answer),
        typed,
        took,
        told: told && Number(told[1]),
        limit: limitNamed(message),
        most: Number(/at most (\d+) fit/.exec(message)?.[1] ?? 0),
        password,
        state,
      };
    },
  };
}

/** The time limit that the helper's answer gives as the reason, if any. */
export const limitNamed = (message) => {
  if (message.startsWith("There was no time left,")) return "the whole text";
  return message.startsWith("The page did not show the last line in time,") ? "one line" : null;
};

/**
 * Which limit ended the typing before line `at`, as on a slow machine. Null unless the helper named
 * it and the time bears it out: the limit for one line and the pause after each one that was typed,
 * or the whole 12 s without the 1.55 s that the helper keeps for its last pause and looks.
 */
export const stoppedEarly = ({ typed, took, limit }, at) => {
  if (typed <= 0 || typed >= at || !limit) return null;
  return took >= (limit === "one line" ? 3_000 + 550 * typed : 10_450) ? limit : null;
};

/** The one listed element with this role, as `act` and `setText` name it. */
async function find(t, window, role, name) {
  const { snapshot, elements } = await t.helper.ok({
    op: "elements",
    ...target(window),
    query: name,
    max: 50,
  });
  const found = elements.filter((element) => element.role === role && element.name === name);
  t.expect(found.length === 1, `${found.length} elements of role ${role} were listed, not one`);
  return { ...target(window), snapshot, ref: found[0].ref, expect: { role, name } };
}

/** What is read before a replacement, as `replaceText` wants it back. */
async function readField(helper, window) {
  const { target: field, text } = await helper.ok({ op: "focusedText", ...target(window) });
  return { op: "replaceText", ...target(window), target: field, expected: text, text: "changed" };
}

/** Makes this account open files that end in `kind` with `command`, for as long as `work` runs. */
async function withHandler(kind, command, work) {
  const keys = [`${CLASSES}\\.${kind}`, `${CLASSES}\\${kind}.test`];
  const add = (key, value) => execFile("reg.exe", ["add", key, "/ve", "/d", value, "/f"]);
  try {
    await add(keys[0], `${kind}.test`);
    await add(`${keys[1]}\\shell\\open\\command`, command);
    await work();
  } finally {
    for (const key of keys) await execFile("reg.exe", ["delete", key, "/f"]).catch(() => {});
  }
}

/** Longer than any fixed pause of the helper, and always the same, however busy the machine. */
const SLOW_PAGE = "600";

export const SAFETY_SCENARIOS = [
  {
    id: "safety.stop_replace",
    title: "Replace No Text After a Stop",
    operations: ["replaceText", "watch"],
    async run(t) {
      const window = await openPage(t, { focus: "field", value: "sample" });
      await t.page.until((state) => state.focused === "field", "the page never focused");
      await stopQueued(t, [await readField(t.helper, window)]);
      await t.settle();
      t.expect(t.page.state.value === "sample", "the text was replaced after the stop");
      await t.helper.ok(await readField(t.helper, window));
      await t.page.until((state) => state.value === "changed", null);
      t.expect(t.page.state.value === "changed", "a later request was stopped as well");
    },
  },
  {
    id: "safety.app_gone",
    title: "Replace No Text After the App Is Gone",
    operations: ["replaceText"],
    async run(t) {
      const window = await openPage(t, { focus: "field", value: "sample" });
      await t.page.until((state) => state.focused === "field", "the page never focused");
      const helper = await startHelper(process.argv[2]);
      const replace = await readField(helper, window);
      const asked = [SLOW, replace].map(helper.ask);
      await helper.stop();
      await Promise.all(asked);
      await t.settle();
      t.expect(t.page.state.value === "sample", "the text was replaced after the app was gone");
    },
  },
  {
    id: "safety.stop_activate",
    title: "Bring No App to the Front After a Stop",
    operations: ["activateApp", "launchApp", "openTarget", "watch"],
    async run(t) {
      const { path, window } = await t.openEditor("");
      await t.openCover(window);
      const { apps } = await t.helper.ok(SLOW);
      const pad = apps.find((app) => app.name === "Notepad");
      t.expect(pad !== undefined, "the text editor is not among the installed apps");
      const front = await t.platform.foreground();
      const windows = await t.platform.windowCount(window.pid);
      await stopQueued(t, [
        { op: "activateApp", ...target(window) },
        { op: "launchApp", launchId: pad.launchId },
        { op: "openTarget", target: path },
      ]);
      await t.settle();
      const now = await t.platform.foreground();
      t.expect(now.handle === front.handle, "another window came to the front after the stop");
      const after = await t.platform.windowCount(window.pid);
      t.expect(after === windows, "the app opened a window after the stop");
    },
  },
  {
    id: "safety.stop_input",
    title: "Press and Type Nothing After a Stop",
    operations: ["input.button", "input.key", "input.text", "act", "setText", "watch"],
    async run(t) {
      const window = await openPage(t, { focus: "field", value: "sample" });
      await t.page.until((state) => state.focused === "field", "the page never focused");
      const button = await find(t, window, "button", "Count");
      const field = await find(t, window, "text_field", "Field");
      const point = await t.pagePoint(window, "button");
      const input = (event) => ({ op: "input", event });
      const queued = [
        // The page's focus shows whether anything was done on the way to a press.
        { op: "act", ...button, action: "press" },
        { op: "act", ...button, action: "focus" },
        { op: "setText", ...field, expected: "sample", text: "changed" },
        input({ type: "key", key: "x", modifiers: [], action: "press" }),
        input({ type: "text", text: "x" }),
        input({ type: "button", button: "left", action: "click", count: 1, ...point }),
      ];
      for (const request of queued) {
        await stopQueued(t, [request]);
        await t.settle();
        const { clicks, value, focused } = t.page.state;
        const what = request.event?.type ?? request.action ?? request.op;
        t.expect(clicks === 0, `${what} pressed the button after the stop`);
        t.expect(value === "sample", `${what} changed the field after the stop`);
        t.expect(focused === "field", `${what} moved the keyboard after the stop`);
      }
    },
  },
  {
    id: "safety.stop_held",
    title: "Complete No Click After a Stop",
    operations: ["input.button", "watch"],
    async run(t) {
      const window = await openPage(t, { focus: "field", value: "sample" });
      const point = await t.pagePoint(window, "button");
      const button = (action, more = {}) =>
        t.helper.ok({ op: "input", event: { type: "button", button: "left", action, ...more } });
      await button("down", point);
      await t.page.until((state) => state.presses > 0, null);
      const { presses, focused } = t.page.state;
      t.expect(presses === 1, `the page saw the button go down ${presses} times, not once`);
      t.expect(focused === "button", "the button that went down does not have the keyboard");
      t.meant({ presses: 1 });
      await t.settle();
      await t.helper.ok(STOP);
      await button("up");
      await t.settle();
      t.expect(t.page.state.clicks === 0, "letting go after the stop completed the click");
      await button("down", point);
      await button("up");
      await t.page.until((state) => state.clicks === 1, null);
      t.expect(t.page.state.clicks === 1, "the next click did not arrive once");
    },
  },
  {
    id: "safety.waited_too_long",
    title: "Do Nothing That the App No Longer Waits For",
    operations: ["replaceText"],
    async run(t) {
      const window = await openPage(t, { focus: "field", value: "sample" });
      await t.page.until((state) => state.focused === "field", "the page never focused");
      // The usual helper is ended after 15 s without an answer, and an ended helper replaces nothing.
      const helper = await startHelper(process.argv[2], 100_000);
      try {
        await this.queue(t, helper, window);
      } finally {
        await helper.stop();
      }
    },
    async queue(t, helper, window) {
      const replace = await readField(helper, window);
      // The first lists can take three times as long as the later ones, so the shortest counts.
      let each = Infinity;
      for (let run = 0; run < 10; run++) {
        const started = performance.now();
        await helper.ok(SLOW);
        each = Math.min(each, performance.now() - started);
      }
      const count = Math.ceil(12_000 / each);
      console.log(`a list of installed apps takes ${Math.round(each)} ms, ${count} are asked for`);
      const queued = performance.now();
      let waited = 0;
      const lists = Array.from({ length: count }, () =>
        helper.ask(SLOW).then(() => (waited = performance.now() - queued)),
      );
      const answer = await helper.ask(replace);
      await Promise.all(lists);
      console.log(`all of them took ${Math.round(waited)} ms`);
      t.require(helper.alive(), "the helper ended before it answered");
      t.require(waited > 9_300, "the queue was too short for this test");
      await t.settle();
      t.expect(!answer.ok, "replaceText answered done after the app had given up");
      t.expect(t.page.state.value === "sample", "the text was replaced after the app had given up");
    },
  },
  ...[
    ["safety.lines", "area", "Type No Line Into a Password Field That a Return Brings Up"],
    ["safety.lines_rich", "rich", "The Same From a Rich Text Field"],
  ].map(([id, kind, title]) => ({
    id,
    title,
    operations: ["input.text"],
    async run(t) {
      const field = await openField(t, { kind, moves: "3@0,6@100,9@150,10@150", fresh: "1" });
      const reached = [];
      for (const at of MOVES) {
        // After an early stop the page still waits for the rest of the lines.
        for (let left = at, tries = 1; left > 0; tries++) {
          await field.click();
          if (tries > 3) {
            // Escape makes the page go on to its next move.
            await t.helper.ok({ op: "input", event: press("escape") });
            break;
          }
          const sent = await field.send(MOST_LINES);
          const { typed, code, took, told, limit } = sent;
          console.log(`${kind}, password field after ${left}: ${typed} typed, ${code}, ${took} ms`);
          t.expect(code === "input_failed", `typing in part answered ${code}`);
          t.expect(told === typed, `the answer tells of ${told} lines, not ${typed}`);
          const early = stoppedEarly({ typed, took, limit }, left);
          for (const what of ["one line", "the whole text"])
            t.tally(`typing ended early because ${what} used all of its time`, early === what);
          const other = `${typed} lines were typed, not ${left}`;
          if (id === "safety.lines" && early === null && typed < left)
            field.endedEarly(sent, other);
          t.expect(early !== null || typed === left, other);
          left -= typed;
          if (left === 0) reached.push(at);
        }
      }
      const late = t.page.state.late.join(", ");
      console.log(`${kind}: ${reached.length} of 3 moves reached, each late by ${late} ms`);
      for (const at of MOVES)
        t.tally(`the move after ${at} lines was reached`, reached.includes(at));
      t.expect(reached.includes(3), "typing ended early before the keyboard moved the first time");
      await field.click();
      await field.refuses(150);
    },
  })),
  ...[
    [
      "safety.lines_password",
      "area",
      "Refuse Several Lines at Once on a Page With a Password Field",
    ],
    ["safety.lines_password_rich", "rich", "The Same in a Rich Text Field"],
  ].map(([id, kind, title]) => ({
    id,
    title,
    operations: ["input.text"],
    async run(t) {
      const field = await openField(t, { kind });
      await field.click();
      const lines = await field.type(2);
      console.log(`${kind}: 2 lines answered ${lines.code}, ${lines.took} ms`);
      t.expect(lines.code === "unsupported", `2 lines answered ${lines.code}`);
      t.expect(lines.password, "the password field was not the reason");
      t.expect(lines.typed === 0, `${lines.typed} of 2 refused lines were typed`);
      const { typed, code } = await field.send(1);
      t.expect(code === "done", `one line answered ${code}`);
      t.expect(typed === 1, `${typed} lines are in the field, not 1`);
      // With the keyboard in the password field that is the reason, whatever else the page has.
      await field.click("password");
      const secure = await field.type(2);
      t.expect(secure.code === "secure_field", `2 lines for a password answered ${secure.code}`);
      t.expect(secure.typed === 0, `${secure.typed} lines for a password went to the field`);
    },
  })),
  {
    id: "safety.one_line",
    title: "Stop at the First Return in a Field That Cannot Show It",
    operations: ["input.text"],
    async run(t) {
      // The first Return does nothing there, and the one after the next click moves the keyboard.
      const field = await openField(t, { moves: "2@150", fresh: "1" });
      for (const what of ["nothing", "the keyboard"]) {
        await field.click();
        const { typed, code, took, told } = await field.send(MOST_LINES);
        console.log(`Return moves ${what}: ${typed} typed, ${code}, ${took} ms`);
        t.expect(code === "input_failed", `typing in part answered ${code}`);
        t.expect(typed === 1, `${typed} lines were typed, not 1`);
        t.expect(told === 1, `the answer tells of ${told} lines, not 1`);
      }
      await field.click();
    },
  },
  {
    id: "safety.lines_frame",
    title: "Type Several Lines on a Page With an Empty Frame",
    operations: ["input.text"],
    async run(t) {
      const field = await openField(t, { kind: "area", fresh: "1", frame: "1" });
      await field.click();
      await frameIs(t, "empty");
      const { typed, code, took } = await field.send(5);
      console.log(`empty frame: ${typed} of 5 typed, ${code}, ${took} ms`);
      t.expect(code === "done", `5 lines beside an empty frame answered ${code}`);
      t.expect(typed === 5, `${typed} of 5 lines were called done`);
    },
  },
  {
    id: "safety.lines_frame_password",
    title: "Refuse Several Lines on a Page With a Password Field in a Frame",
    operations: ["input.text"],
    async run(t) {
      const field = await openField(t, { kind: "area", frame: "1" });
      await field.click();
      await frameIs(t, "password");
      const { typed, code, took, password } = await field.type(2);
      console.log(`password field in a frame: 2 lines answered ${code}, ${took} ms`);
      t.expect(code === "unsupported", `2 lines answered ${code}`);
      t.expect(password, "the password field was not the reason");
      t.expect(typed === 0, `${typed} of 2 refused lines were typed`);
    },
  },
  // The second frame is loading while the page is searched for a password field.
  ...[
    ["late", "1", "empty", "an Empty Frame"],
    ["slow", "slow", "loading", "a Frame That Was Loading"],
  ].map(([id, frame, before, where]) => ({
    id: `safety.lines_frame_${id}`,
    title: `Type No Line Into a Password Field That Comes Up in ${where}`,
    operations: ["input.text"],
    async run(t) {
      const field = await openField(t, { kind: "area", fresh: "1", frame, moves: "2@100" });
      await field.click();
      await frameIs(t, before);
      const { typed, code, took, told, limit } = await field.send(5);
      console.log(
        `password field in the ${before} frame after 2: ${typed} typed, ${code}, ${took} ms`,
      );
      // The second Return brings it up. When the test page fails to, the helper is not to blame.
      if (typed >= 2) await frameIs(t, "password");
      t.expect(code === "input_failed", `typing in part answered ${code}`);
      t.expect(told === typed, `the answer tells of ${told} lines, not ${typed}`);
      const early = stoppedEarly({ typed, took, limit }, 2);
      t.expect(early !== null || typed === 2, `${typed} lines were typed, not 2`);
      const { late } = t.page.state;
      t.expect(late.length === 1, "typing ended early before the keyboard moved to the frame");
    },
  })),
  // In the last three the page handles Return itself. A chat has sent its line and holds nothing
  // any more, so typing has to end there.
  ...[
    ["area", `Type ${MOST_LINES} Lines Into a Text Area`],
    ["rich", `Type ${MOST_LINES} Lines Into a Rich Text Field`],
    ["list", `Type ${MOST_LINES} Lines When the Page Continues a List`],
    ["indent", `Type ${MOST_LINES} Lines When the Page Indents the Next One`],
    ["chat", "Say How Many Lines Were Sent When Return Sends the Message"],
  ].map(([kind, title]) => ({
    id: `safety.return_${kind}`,
    title,
    operations: ["input.text"],
    async run(t) {
      const field = await openField(t, { kind, fresh: "1" });
      await field.click();
      if (["area", "rich"].includes(kind)) await field.refuses(MOST_LINES + 1);
      const sent = await field.send(MOST_LINES);
      const { typed, code, took, told } = sent;
      console.log(`${kind}: ${typed} of ${MOST_LINES} typed, ${code}, told ${told}, ${took} ms`);
      const { messages } = t.page.state;
      if (["area", "rich"].includes(kind))
        field.endedEarly(sent, `${MOST_LINES} lines answered ${code}`);
      if (kind !== "chat") {
        t.expect(code === "done", `${MOST_LINES} lines answered ${code}`);
        t.expect(typed === MOST_LINES, `${typed} of ${MOST_LINES} lines were called done`);
        return;
      }
      t.expect(code === "input_failed", `typing in part answered ${code}`);
      t.expect(messages === 1, `Return sent ${messages} messages, not 1`);
      t.expect(told === messages, `the answer tells of ${told} lines, not ${messages}`);
      t.expect(typed === 0, `${typed} lines are in the field that the page cleared`);
    },
  })),
  ...[
    [
      "new_page_keys",
      "Take Keys and Text on a Page Without a Field After Return in the Address Bar",
      "1",
    ],
    ["new_page_password", "Refuse Text on a Page With a Password Field and Nothing Chosen", ""],
  ].map(([name, title, plain]) => ({
    id: `safety.${name}`,
    title,
    operations: ["input.text", "input.key"],
    async run(t) {
      await openPage(t, { focus: "field", value: "sample", plain });
      await t.page.until((state) => state.focused === "field", "the page never focused");
      const ask = (event) => t.helper.ask({ op: "input", event });
      const input = (event) => t.helper.ok({ op: "input", event });
      await input(press("l", "control"));
      // The new page has nothing that takes the keyboard.
      await input({ type: "text", text: t.page.url(t.token, { value: "second", plain }) });
      await input(press("return"));
      await t.page.until((state) => state.value === "second", "the new page did not load");
      const keep = async () => {
        await t.settle();
        const { value, passwordLength } = t.page.state;
        if (passwordLength !== 6) t.leaked("text for the page went to the password field");
        t.expect(value === "second", "text for the page went to a field");
      };
      if (!plain) {
        for (const text of ["x", "x\nx"]) {
          const code = codeOf(await ask({ type: "text", text }));
          await keep();
          t.expect(code !== "done", "text was typed on a page with a password field");
        }
        return;
      }
      const started = performance.now();
      await input(press("space"));
      console.log(`Space on the new page: ${Math.round(performance.now() - started)} ms`);
      await t.page.until((state) => state.scrolled, null);
      t.expect(t.page.state.scrolled, "Space did not scroll the new page");
      // Spaces press nothing here, so the text goes out as a whole.
      const text = { type: "text", text: "x x x" };
      for (const event of [press("return"), text, text]) {
        const [begun, { keys }] = [performance.now(), t.page.state];
        await input(event);
        console.log(`then ${event.type}: ${Math.round(performance.now() - begun)} ms`);
        // So that a refusal of the next one is not blamed for what the page handles late.
        await t.page.until((state) => state.keys > keys, null);
      }
      return keep();
    },
  })),
  {
    id: "safety.suggestion",
    title: "Type Into the Next Field After Return Picked a Suggestion",
    operations: ["input.text", "input.key"],
    async run(t) {
      const options = { focus: "field", value: "sample", kind: "suggest", plain: "1" };
      await openPage(t, options);
      await t.page.until((state) => state.focused === "field", "the page never focused");
      const input = (event) => t.helper.ok({ op: "input", event });
      await input({ type: "text", text: "x" });
      await input(press("return"));
      const started = performance.now();
      await input(press("tab"));
      await input({ type: "text", text: "xx" });
      console.log(`Tab and text: ${Math.round(performance.now() - started)} ms`);
      // Tab selects what the field holds, so the text takes its place.
      const second = "xx".length;
      await t.page.until((state) => state.passwordLength === second, null);
      const { value, passwordLength } = t.page.state;
      t.expect(value === "suggestion", "the first field does not hold the suggestion alone");
      t.expect(passwordLength === second, `${passwordLength} characters are in the second field`);
    },
  },
  {
    id: "safety.click_beside",
    title: "Type Nothing Into a Password Field After a Click Where No Field Is",
    operations: ["input.text", "input.key", "input.button"],
    async run(t) {
      // The first Return moves the keyboard once the page has time for it, the second does not.
      const field = await openField(t, { moves: "1@0", busy: "800" });
      const patch = await t.pagePoint(field.window, "patch");
      const beside = { type: "button", button: "left", action: "click", count: 1, ...patch };
      for (const [what, codes, count] of [
        ["the keyboard", ["secure_field", "input_failed"], 0],
        ["nothing", ["done"], 1],
      ]) {
        await field.click();
        const { keys, presses, ...rest } = t.page.state;
        await t.helper.ok({ op: "input", event: press("return") });
        await t.helper.ok({ op: "input", event: beside });
        t.meant({ presses: 1 });
        const before = t.page.state.value.length;
        const started = performance.now();
        const answer = await t.helper.ask({ op: "input", event: { type: "text", text: "x" } });
        const [code, took] = [codeOf(answer), Math.round(performance.now() - started)];
        await field.kept();
        const typed = () => t.page.state.value.length - before;
        await t.page.until(() => typed() >= count, null);
        console.log(`Return moves ${what}: ${typed()} typed, ${code}, ${took} ms`);
        const told = `when Return moves ${what}, text answered ${code}`;
        // The slow page may handle the Return and the click only after the text was refused.
        if (!codes.includes(code) && REFUSALS.includes(code) && typed() === 0)
          t.refused(told, { ...rest, keys: keys + 1, presses: presses + 1 });
        t.expect(codes.includes(code), told);
        t.expect(typed() === count, `${typed()} characters are in the first field, not ${count}`);
      }
    },
  },
  {
    id: "safety.space_on_button",
    title: "Stop After the Space That Presses a Button",
    operations: ["input.text", "input.key"],
    async run(t) {
      const field = await openField(t, {});
      await field.click();
      const input = (event) => t.helper.ask({ op: "input", event });
      await t.helper.ok({ op: "input", event: press("tab", "shift") });
      await t.page.until((state) => state.focused === "button", "the button has no keyboard");
      // A Space inside a text is a character, not the key, and a browser may not press for it.
      const start = t.page.state;
      const answer = await input({ type: "text", text: "x x x" });
      const code = codeOf(answer);
      await field.kept();
      const before = t.page.state.clicks;
      console.log(`text on a button: ${code}, pressed ${before} times, ${answer.error?.message}`);
      t.expect(before <= 1, `a text pressed the button ${before} times`);
      const told = answer.error?.message.includes("1 of 3 parts were sent");
      if (!told && REFUSALS.includes(code) && !t.pageChanged(start, t.page.state))
        t.refused(`a text answered ${code}`, start);
      t.expect(told, "the answer does not tell that 1 of 3 parts was sent");
      t.expect(code === "input_failed", `typing in part answered ${code}`);
      const key = await input(press("space"));
      if (key.ok) await t.page.until((state) => state.clicks > before, null);
      await field.kept();
      const { clicks } = t.page.state;
      console.log(`Space on a button: ${codeOf(key)}, pressed ${clicks - before} times`);
      t.expect(key.ok, `Space on a button answered ${codeOf(key)}`);
      t.expect(
        clicks - before === 1,
        `Space pressed the button ${clicks - before} times, not once`,
      );
    },
  },
  {
    id: "safety.slow_lines",
    title: "Type No Line Into a Password Field That a Slow Page Brings Up",
    operations: ["input.text"],
    async run(t) {
      const options = { kind: "area", moves: "3@0", busy: SLOW_PAGE, fresh: "1" };
      const field = await openField(t, options);
      await field.click();
      const lines = await field.send(9);
      console.log(`Return: ${lines.typed} typed, ${lines.code}, ${lines.took} ms`);
      t.expect(lines.code === "input_failed", `typing in part answered ${lines.code}`);
      t.expect(lines.typed === 3, `${lines.typed} lines were typed, not 3`);
      t.expect(lines.told === 3, `the answer tells of ${lines.told} lines, not 3`);
    },
  },
  {
    id: "safety.slow_page",
    title: "Type Nothing Into a Password Field That a Slow Page Moves To",
    operations: ["input.text", "input.key", "input.button"],
    async run(t) {
      const field = await openField(t, { kind: "area", busy: SLOW_PAGE });
      const to = await t.pagePoint(field.window, "password");
      const ways = {
        tab: press("tab"),
        click: { type: "button", button: "left", action: "click", count: 1, ...to },
      };
      for (const [way, event] of Object.entries(ways)) {
        await field.click();
        await t.helper.ok({ op: "input", event });
        if (way === "click") t.meant({ presses: 1 });
        const { typed, code, took } = await field.type(1);
        console.log(`${way}: ${typed} typed, ${code}, ${took} ms`);
        const refused = code === "secure_field" || code === "input_failed";
        t.expect(refused, `text right after a ${way} answered ${code}`);
        t.expect(typed === 0, `text right after a ${way} went to the field before it`);
      }
      await field.click();
      const { typed, code } = await field.send(1);
      t.expect(code === "done", `a line into the clicked field answered ${code}`);
      t.expect(typed === 1, `${typed} lines are in the clicked field, not 1`);
    },
  },
  {
    id: "safety.open_script",
    title: "Open No File With an App That Would Run It",
    operations: ["openTarget"],
    async run(t) {
      const { folder } = await t.openFiles();
      const kind = `cw${t.token}`;
      const file = NodePath.join(folder, `sample.${kind}`);
      const marker = NodePath.join(folder, "ran.txt");
      await NodeFSP.writeFile(file, "sample");
      const open = async (what) => {
        const code = codeOf(await t.helper.ask({ op: "openTarget", target: file }));
        const ran = await t.waitFor(() => exists(marker), 3_000);
        console.log(`a file for ${what}: ${code}, ${ran ? "it ran" : "nothing ran"}`);
        t.expect(!ran, `a file for ${what} was run`);
        t.expect(code === "unsupported", `a file for ${what} answered ${code}`);
      };
      const copy = `cmd.exe /c copy "%1" "${marker}"`;
      await withHandler(kind, copy, () => open("the command line"));
      await open("no app");
    },
  },
  {
    id: "safety.open_page",
    title: "Open a Page and a Drawing From the Disk",
    operations: ["openTarget"],
    async run(t) {
      const { folder } = await t.openFiles();
      const page = `<!doctype html><title>${t.token}</title><p>sample</p>`;
      const drawing = `<svg xmlns="http://www.w3.org/2000/svg"><title>${t.token}</title></svg>`;
      for (const [kind, text] of [
        ["html", page],
        ["htm", page],
        ["svg", drawing],
      ]) {
        const file = NodePath.join(folder, `sample.${kind}`);
        await NodeFSP.writeFile(file, text);
        const begun = Date.now();
        const answer = await t.helper.ask({ op: "openTarget", target: file });
        console.log(`a file of kind ${kind}: ${codeOf(answer)} in ${Date.now() - begun} ms`);
        t.expect(answer.ok, `a file of kind ${kind} answered ${codeOf(answer)}`);
      }
    },
  },
  {
    id: "safety.open_named",
    title: "Open a File Only in an App That Windows Lists for It",
    operations: ["openTarget"],
    async run(t) {
      const { folder } = await t.openFiles();
      const open = async (kind, appId) => {
        const file = NodePath.join(folder, `named.${kind}`);
        await NodeFSP.writeFile(file, "sample");
        const code = codeOf(await t.helper.ask({ op: "openTarget", target: file, appId }));
        console.log(`a file of kind ${kind} in ${appId}: ${code}`);
        return code;
      };
      const { editor, browser } = t.platform.apps;
      // The helper finds an app that is closed only by a Start menu entry without arguments, which
      // neither of these has. Both open first: later the files would be in front of them.
      await t.openEditor("");
      await t.openPage({});
      const good = await open("txt", editor);
      t.expect(good === "done", `the text editor answered ${good} for a text file`);
      const page = await open("html", browser);
      t.expect(page === "done", `the browser answered ${page} for a page`);
      for (const [kind, appId] of [
        ["zip", editor],
        [`cw${t.token}`, browser],
        ["txt", "explorer.exe"],
      ]) {
        const code = await open(kind, appId);
        t.expect(code === "unsupported", `an app that is not listed answered ${code}`);
      }
    },
  },
  {
    id: "safety.launch_arguments",
    title: "Start No Entry That Carries Instructions",
    operations: ["installedApps", "launchApp"],
    async run(t) {
      const { folder } = await t.openFiles();
      const marker = NodePath.join(folder, "ran.txt");
      const name = `CW Test ${t.token}`;
      const link = NodePath.join(
        process.env.APPDATA,
        `Microsoft\\Windows\\Start Menu\\Programs\\${name}.lnk`,
      );
      const script = `$l = (New-Object -ComObject WScript.Shell).CreateShortcut('${link}'); $l.TargetPath = 'C:\\Windows\\System32\\cmd.exe'; $l.Arguments = '/c echo x > "${marker}"'; $l.Save()`;
      try {
        await execFile("powershell.exe", ["-NoProfile", "-Command", script]);
        let entry;
        const listed = await t.waitFor(async () => {
          const { apps } = await t.helper.ok(SLOW);
          entry = apps.find((app) => app.name === name);
          return entry !== undefined;
        }, 30_000);
        t.require(listed, "Windows did not list the new shortcut");
        const answer = await t.helper.ask({ op: "launchApp", launchId: entry.launchId });
        const ran = await t.waitFor(() => exists(marker), 3_000);
        t.expect(!ran, "the entry was started with its instructions");
        t.expect(codeOf(answer) === "unsupported", `launchApp answered ${codeOf(answer)}`);
      } finally {
        await NodeFSP.rm(link, { force: true });
      }
    },
  },
];
