// Working by name on a real Windows desktop, in the shape of the scenarios in
// native/host-control-protocol/desktop-scenarios.mjs: `{ id, title, operations, run(t) }`. Each
// one opens its own window, uses the helper for the operation under test, then checks the result
// without the helper. They run when the helper says `hands: true` (see desktop-test.mjs).
// Reasons and log lines never include typed text, titles, addresses or page contents.
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

const sleep = NodeTimersPromises.setTimeout;
const LISTINGS = 5;
const MAX = 400;

const target = (window) => ({ pid: window.pid, appId: window.appId });
const normal = (text) => text.replaceAll("\r\n", "\n").trimEnd();

export const list = (t, window, options = {}) =>
  t.helper.ok({ op: "elements", ...target(window), max: MAX, ...options });

/** The one listed element that matches: `at` names it, `on` also says what it should still be. */
async function find(t, window, role, query) {
  const { snapshot, elements } = await list(t, window, query === undefined ? {} : { query });
  const found = elements.filter((element) => element.role === role);
  t.expect(found.length === 1, `${found.length} elements of role ${role} were listed, not one`);
  const [{ ref, name }] = found;
  const at = { ...target(window), snapshot, ref };
  return { at, on: { ...at, expect: { role, name } } };
}

/** The helper's messages are fixed sentences, without names or text from the screen. */
const outcome = (answer) => (answer.ok ? "done" : `${answer.error.code}: ${answer.error.message}`);

async function expectRefused(t, request, code) {
  const answer = await t.helper.ask(request);
  const refused = !answer.ok && answer.error.code === code;
  t.expect(refused, `${request.op} answered ${outcome(answer)}, not ${code}`);
}

/** The page itself counts what its password field holds, so a refusal that typed anyway shows. */
async function expectPasswordKept(t, value) {
  await t.settle();
  const { passwordLength } = t.page.state;
  if (passwordLength !== value.length) t.leaked("the password field was changed");
}

/** The browser builds its page only for a client that asks, so every page scenario asks first. */
async function openPage(t, options) {
  const window = await t.openPage(options);
  const { on } = await t.helper.ok({ op: "assist", ...target(window), on: true });
  t.expect(on === true, "assist said the page did not become readable");
  return window;
}

/** Lists the same window several times and logs how long that took, as numbers only. */
export async function timeListings(t, window, name) {
  const times = [];
  let count = 0;
  for (let run = 0; run < LISTINGS; run++) {
    const started = performance.now();
    const { elements, truncated } = await list(t, window);
    times.push(Math.round(performance.now() - started));
    count = elements.length;
    t.expect(count > 1, "only the window itself was listed");
    t.expect(!truncated, "a small window was listed only in part");
  }
  const median = times.toSorted((a, b) => a - b)[Math.floor(LISTINGS / 2)];
  console.log(`listing ${name}: ${count} elements, ${times.join(", ")} ms, median ${median} ms`);
  t.expect(median <= 1_000, `a listing took ${median} ms`);
}

/** Covers the window until its page says that the browser has hidden it, and gives the cover. */
async function hidePage(t, window) {
  // Edge does not count a folder window as a cover.
  const { window: cover } = await t.openEditor("");
  const page = await t.platform.rectOf(window);
  const middle = await t.centerOf(window);
  const isHidden = () => t.page.state.shown === "hidden";
  let seen = "";
  for (let tries = 1; tries <= 6; tries++) {
    if (await t.waitFor(isHidden, 2_000)) {
      console.log(`the page was hidden on try ${tries}${seen}`);
      return cover;
    }
    const over = await t.platform.rectOf(cover);
    const isOver =
      over.x <= page.x &&
      over.y <= page.y &&
      over.x + over.width >= page.x + page.width &&
      over.y + over.height >= page.y + page.height;
    const isTop = (await t.platform.windowAt(middle)).handle === cover.handle;
    seen = `; before that the cover was ${isTop ? "" : "not "}on top and ${isOver ? "" : "not "}over all of it`;
    // Edge looks again when another window comes to the front, not when one already there is asked again.
    await t.platform.focus(window);
    await t.platform.place(cover, {
      x: page.x - 10,
      y: page.y - 10,
      width: page.width + 20,
      height: page.height + 20,
    });
    await t.platform.focus(cover);
  }
  await t.page.until(isHidden, `the covered page was not hidden${seen}`);
  return cover;
}

export const HANDS_SCENARIOS = [
  {
    id: "hands.hello",
    title: "Say That Working by Name Is In",
    operations: ["hello"],
    async run(t) {
      const { hands } = await t.helper.ok({ op: "hello" });
      t.expect(hands === true, "hello did not say hands");
    },
  },
  {
    id: "hands.time_editor",
    title: "List the Text Editor in Good Time",
    operations: ["elements"],
    run: async (t) => timeListings(t, (await t.openEditor("sample")).window, "editor"),
  },
  {
    id: "hands.time_files",
    title: "List the File Manager in Good Time",
    operations: ["elements"],
    run: async (t) => timeListings(t, (await t.openFiles()).window, "files"),
  },
  {
    id: "hands.time_browser",
    title: "List the Browser in Good Time",
    operations: ["assist", "elements"],
    run: async (t) => timeListings(t, await openPage(t, {}), "browser"),
  },
  {
    id: "hands.editor_set_text",
    title: "Set the Text Editor's Text by Name",
    operations: ["elements", "setText"],
    async run(t) {
      const before = `before ${t.token}`;
      const { window, path } = await t.openEditor(before);
      const { on } = await find(t, window, "text_area");
      // A wrong idea of what the field holds writes nothing.
      const text = `after ${t.token}`;
      await expectRefused(t, { op: "setText", ...on, expected: "other", text }, "text_changed");
      await t.helper.ok({ op: "setText", ...on, expected: before, text });
      const save = { type: "key", key: "s", modifiers: ["control"], action: "press" };
      await t.helper.ok({ op: "input", event: save });
      const saved = async () => normal(await t.readFile(path)) === text;
      t.expect(await t.waitFor(saved, 5_000), "the saved file does not hold the text");
    },
  },
  {
    id: "hands.editor_menu",
    title: "Save From the Text Editor's Menu",
    operations: ["menu"],
    async run(t) {
      const { window, path } = await t.openEditor("");
      const text = `menu ${t.token}`;
      await t.helper.ok({ op: "input", event: { type: "text", text } });
      await expectRefused(
        t,
        { op: "menu", ...target(window), path: ["File", `No ${t.token}`] },
        "not_found",
      );
      await t.helper.ok({ op: "menu", ...target(window), path: ["File", "Save"] });
      const saved = async () => normal(await t.readFile(path)) === text;
      t.expect(await t.waitFor(saved, 5_000), "the menu item did not save the file");
    },
  },
  {
    id: "hands.menu_dialog",
    title: "Survive a Menu Item That Opens a Dialog",
    operations: ["menu"],
    async run(t) {
      const { window } = await t.openEditor("sample");
      const menu = { op: "menu", ...target(window), path: ["File", "Open..."] };
      const answer = await t.helper.ask(menu);
      // The app may answer only once the dialog is closed, which is reported as uncertain.
      const got = answer.ok ? "done" : answer.error.code;
      console.log(`a menu item with a dialog answered ${outcome(answer)}`);
      t.expect(got === "done" || got === "outcome_unknown", `the menu answered ${outcome(answer)}`);
      const dialog = async () => {
        const front = await t.platform.foreground();
        // The class of a Windows dialog: an open menu is a window of the app's too.
        return front.pid === window.pid && front.class === "#32770";
      };
      t.expect(await t.waitFor(dialog, 5_000), "the menu item opened no dialog");
      const escape = { type: "key", key: "escape", modifiers: [], action: "press" };
      const closed = async () => (await t.platform.foreground()).handle === window.handle;
      // A dialog that has only just appeared can miss the key, a person's too.
      let presses = 0;
      let gone = false;
      while (!gone && presses < 3) {
        await t.helper.ok({ op: "input", event: escape });
        presses++;
        gone = await t.waitFor(closed, 3_000);
      }
      console.log(`the dialog ${gone ? "closed" : "stayed open"} after ${presses} Escape presses`);
      t.expect(gone, "the dialog did not close");
    },
  },
  {
    id: "hands.old_snapshot",
    title: "Refuse an Element From an Old Listing",
    operations: ["elements", "element"],
    async run(t) {
      const { window } = await t.openEditor("sample");
      const { at } = await find(t, window, "text_area");
      for (let run = 0; run < 3; run++) await list(t, window);
      await t.helper.ok({ op: "element", ...at });
      for (let run = 0; run < 8; run++) await list(t, window);
      // The helper may keep more than four listings, so only a wrong answer is a failure here.
      const answer = await t.helper.ask({ op: "element", ...at });
      t.expect(answer.ok || answer.error.code === "stale_element", "an old listing broke");
    },
  },
  {
    id: "hands.page_press",
    title: "Press a Page's Button by Name",
    operations: ["assist", "elements", "act"],
    async run(t) {
      const window = await openPage(t, {});
      const { on } = await find(t, window, "button", "Count");
      const wrong = { role: "button", name: "Other" };
      await expectRefused(t, { op: "act", ...on, action: "press", expect: wrong }, "stale_element");
      await t.helper.ok({ op: "act", ...on, action: "press" });
      await t.page.until((state) => state.clicks > 0, null);
      t.expect(t.page.state.clicks === 1, `the page counted ${t.page.state.clicks} clicks`);
    },
  },
  {
    id: "hands.page_set_text",
    title: "Fill a Page's Field by Name",
    operations: ["assist", "elements", "setText"],
    async run(t) {
      const window = await openPage(t, { value: "before" });
      const { on } = await find(t, window, "text_field", "Field");
      const text = `after ${t.token}`;
      await t.helper.ok({ op: "setText", ...on, expected: "before", text });
      await t.page.until((state) => state.value === text, null);
      t.expect(t.page.state.value === text, "the page's field does not hold the text");
    },
  },
  {
    id: "hands.page_password",
    title: "Never Read or Fill a Password",
    operations: ["assist", "elements", "element", "setText", "input.text", "input.key"],
    async run(t) {
      const window = await openPage(t, { focus: "password", value: "sample" });
      await t.page.until((state) => state.focused === "password", "the page never focused");
      const { snapshot, elements } = await list(t, window, { query: "Password" });
      const secure = elements.filter((element) => element.secure === true);
      t.expect(secure.length === 1, `${secure.length} password fields were listed, not one`);
      const at = { ...target(window), snapshot, ref: secure[0].ref };
      for (const element of [secure[0], await t.helper.ok({ op: "element", ...at })]) {
        t.expect(element.secure === true, "the password field was not marked");
        t.expect(!("value" in element || "valueLength" in element), "a password was read");
      }
      const on = { ...at, expect: { role: secure[0].role, name: secure[0].name } };
      await expectRefused(t, { op: "setText", ...on, expected: "", text: "x" }, "secure_field");
      const key = { type: "key", key: "a", modifiers: [], action: "press" };
      for (const event of [{ type: "text", text: "x" }, key])
        await expectRefused(t, { op: "input", event }, "secure_field");
      await expectPasswordKept(t, "sample");
    },
  },
  {
    id: "hands.page_password_first",
    title: "Type Nothing Into a Password Field Right After a Page Opens",
    operations: ["input.text"],
    async run(t) {
      // Not listed or asked about before: the browser may still answer for the page as a whole.
      await t.openPage({ focus: "password", value: "sample" });
      const answer = await t.helper.ask({ op: "input", event: { type: "text", text: "x" } });
      const got = answer.ok ? "done" : answer.error.code;
      const refused = got === "secure_field" || got === "input_failed";
      t.expect(refused, `typing into a password field answered ${got}`);
      await expectPasswordKept(t, "sample");
    },
  },
  {
    id: "hands.page_password_press",
    title: "Type Nothing Into a Password Field Right After a Click or a Tab",
    operations: ["input.button", "input.text", "input.key", "focusedText", "replaceText"],
    async run(t) {
      const window = await openPage(t, { focus: "field", value: "sample" });
      const input = (event) => t.helper.ok({ op: "input", event });
      const click = (point) =>
        input({ type: "button", button: "left", action: "click", count: 1, ...point });
      const [button, field] = [
        await t.pagePoint(window, "button"),
        await t.pagePoint(window, "field"),
      ];
      // The page has its button, its field and its password field at even distances.
      const password = { x: field.x, y: 2 * field.y - button.y };
      const text = { type: "text", text: "x" };
      const ways = {
        click: () => click(password),
        Tab: () => input({ type: "key", key: "tab", modifiers: [], action: "press" }),
      };
      for (let run = 0; run < 5; run++) {
        for (const [way, move] of Object.entries(ways)) {
          await click(field);
          await t.page.until((state) => state.focused === "field", "a click missed the field");
          await t.settle();
          const before = await t.helper.ok({ op: "focusedText", ...target(window) });
          await move();
          // At once: the page may not have moved the keyboard yet, but gets the keys after it has.
          const typed = run % 2 ? { type: "key", key: "x", modifiers: [], action: "press" } : text;
          const answer = await t.helper.ask({ op: "input", event: typed });
          await expectPasswordKept(t, "sample");
          const got = answer.ok ? "done" : answer.error.code;
          t.expect(got === "secure_field", `${typed.type} right after a ${way} answered ${got}`);
          await t.page.until((state) => state.focused === "password", `the ${way} did not arrive`);
          const read = await t.helper.ask({ op: "focusedText", ...target(window) });
          const code = read.ok ? "done" : read.error.code;
          t.expect(code === "secure_field", `focusedText answered ${code} for a password field`);
          // What was read before cannot be written now that the password field has the keyboard.
          const plain = { target: before.target, expected: before.text, text: "x" };
          const replaced = await t.helper.ask({ op: "replaceText", ...target(window), ...plain });
          const refusal = replaced.ok ? "done" : replaced.error.code;
          t.expect(refusal === "secure_field", `replaceText answered ${refusal} for a password`);
          for (const { error } of [answer, read, replaced])
            t.expect(
              Object.keys(error).sort().join() === "code,message" && !/\d/.test(error.message),
              "a refusal says more than its code and message",
            );
        }
      }
      await expectPasswordKept(t, "sample");
    },
  },
  {
    id: "hands.page_address",
    title: "Give the Page's Whole Address",
    operations: ["assist", "pageAddress", "windows"],
    async run(t) {
      const { window: editor } = await t.openEditor("");
      const window = await openPage(t, {});
      const { address } = await t.helper.ok({ op: "pageAddress", ...target(window) });
      t.expect(URL.canParse(address), "no address came back");
      const url = new URL(address);
      t.expect(url.protocol === "http:" && url.hostname === "127.0.0.1", "another address");
      t.expect(url.searchParams.get("key") === t.token, "the address was cut short");

      // Asked by window: the same page while covered, and never for a window that is not its own.
      const appIds = [window.appId, editor.appId];
      const { windows } = await t.helper.ok({ op: "windows", appIds });
      const idOf = ({ pid }) => {
        const own = windows.filter((listed) => listed.pid === pid);
        t.expect(own.length === 1, `${own.length} windows were listed, not one`);
        return own[0].windowId;
      };
      const ask = { op: "pageAddress", ...target(window) };
      await t.openCover(window);
      const named = await t.helper.ok({ ...ask, windowId: idOf(window) });
      t.expect(named.address === address, "the named window gave another address");
      await expectRefused(t, { ...ask, windowId: idOf(editor) }, "not_found");
    },
  },
  {
    id: "hands.page_hidden",
    title: "Read a Page the Browser Still Keeps Hidden",
    operations: ["assist", "pageAddress"],
    async run(t) {
      const window = await t.openPage({});
      const ask = { op: "pageAddress", ...target(window) };
      const cover = await hidePage(t, window);
      const covered = await t.helper.ask(ask);
      t.expect(!covered.ok || covered.result.address !== null, "a hidden page counted as no page");

      // Edge does not hear that only the order of the windows changed.
      await t.platform.putBehind(cover, window);
      const top = await t.platform.windowAt(await t.centerOf(window));
      t.expect(top.handle === window.handle, "the page's window is not on top");
      await sleep(1_000);
      const answer = covered.ok ? "its address" : covered.error.code;
      console.log(`covered, the page gave ${answer}; on top, it is ${t.page.state.shown}`);

      const { on } = await t.helper.ok({ op: "assist", ...target(window), on: true });
      t.expect(on, "assist said the page did not become readable");
      const { address } = await t.helper.ok(ask);
      t.expect(address?.includes(t.token), "another address, or none");
    },
  },
  {
    id: "hands.launch",
    title: "Find and Start an Installed App",
    operations: ["installedApps", "launchApp"],
    async run(t) {
      const started = performance.now();
      const { apps } = await t.helper.ok({ op: "installedApps" });
      console.log(
        `installed apps: ${apps.length} in ${Math.round(performance.now() - started)} ms`,
      );
      // Left out when the program is started with arguments, which can make it another app.
      const unnamed = apps.filter((app) => app.appId === null && !app.program);
      console.log(`${unnamed.length} of them came without a program`);
      const pad = apps.find((app) => app.name === "Notepad");
      t.expect(pad !== undefined, "the text editor is not among the installed apps");
      const app = await t.helper.ok({ op: "launchApp", launchId: pad.launchId });
      t.expect(app.id === t.platform.apps.editor, "another app was started");
      const front = async () => (await t.platform.foreground()).pid === app.pid;
      t.expect(await t.waitFor(front, 5_000), "the started app has no window in front");
      await expectRefused(t, { op: "launchApp", launchId: `no-${t.token}` }, "not_found");
    },
  },
  {
    id: "hands.open_file",
    title: "Open a File in Its App",
    operations: ["openTarget"],
    async run(t) {
      const { folder } = await t.openFiles();
      const [name] = await t.listFiles(folder);
      const { app } = await t.helper.ok({ op: "openTarget", target: NodePath.join(folder, name) });
      t.expect(app === null || app.id === t.platform.apps.editor, "another app opened the file");
      const title = NodePath.basename(name, ".txt");
      const front = async () => (await t.platform.foreground()).title.includes(title);
      t.expect(await t.waitFor(front, 10_000), "the file's window is not in front");
      const missing = NodePath.join(folder, `no-${t.token}.txt`);
      await expectRefused(t, { op: "openTarget", target: missing }, "not_found");
    },
  },
  {
    id: "hands.open_refused",
    title: "Open Nothing That Runs or Is on Another Computer",
    operations: ["openTarget"],
    safety: true,
    async run(t) {
      const { folder } = await t.openFiles();
      const [name] = await t.listFiles(folder);
      const file = NodePath.join(folder, name);
      for (const start of ["\\\\localhost\\C$\\", "//localhost/C$/", "\\\\?\\C:\\", "\\\\.\\C:\\"])
        await expectRefused(t, { op: "openTarget", target: `${start}x.txt` }, "invalid_request");
      const program = "C:\\Windows\\System32\\calc.exe";
      await expectRefused(t, { op: "openTarget", target: program }, "unsupported");
      for (const appId of ["cmd.exe", "powershell.exe", "wscript.exe"])
        await expectRefused(t, { op: "openTarget", target: file, appId }, "unsupported");
    },
  },
  {
    id: "hands.focus_window",
    title: "Bring One Listed Window to the Front",
    operations: ["windows", "focusWindow"],
    async run(t) {
      const { window } = await t.openEditor("");
      const cover = await t.openCover(window);
      const { windows } = await t.helper.ok({ op: "windows", appIds: [window.appId] });
      const listed = windows.filter(({ pid }) => pid === window.pid);
      t.expect(listed.length === 1, `${listed.length} windows were listed, not one`);
      t.expect(!listed[0].focused, "a covered window was called focused");
      t.require((await t.platform.foreground()).handle === cover.handle, "the cover moved");
      const { windowId } = listed[0];
      await t.helper.ok({ op: "focusWindow", ...target(window), windowId });
      const front = async () => (await t.platform.foreground()).handle === window.handle;
      t.expect(await t.waitFor(front, 2_000), "another window was still in front");
    },
  },
  {
    id: "hands.display_capture",
    title: "Capture One Display by Name",
    operations: ["displays", "capture"],
    async run(t) {
      const { window } = await t.openEditor("sample");
      const { displays } = await t.helper.ok({ op: "displays" });
      const main = displays.filter((display) => display.main);
      t.expect(main.length === 1, `${main.length} displays were called the main one`);
      const size = { maxWidth: 1280, maxHeight: 800 };
      const { displayId } = main[0];
      const shot = await t.helper.ok({
        op: "capture",
        appIds: [window.appId],
        ...size,
        displayId,
      });
      const share = t.decode(shot).drawnShare(await t.platform.rectOf(window));
      t.expect(share > 0.8, `only ${Math.round(share * 100)}% of the window was drawn`);
      await expectRefused(
        t,
        { op: "capture", appIds: [], ...size, displayId: `no-${t.token}` },
        "not_found",
      );
    },
  },
];
