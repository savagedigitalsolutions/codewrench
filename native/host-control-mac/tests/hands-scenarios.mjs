// Working by name on a real Mac desktop, for desktop-test.mjs in the macOS guest, which adds this
// list to its own scenarios. The rules are those of host-control-protocol/desktop-scenarios.mjs:
// the helper does the operation under test and the result is checked without it. Reasons and
// output never include typed text, titles, names or addresses.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const of = (window) => ({ pid: window.pid, appId: window.appId });
const list = (t, window, more = {}) =>
  t.helper.ok({ op: "elements", ...of(window), max: 400, ...more });

/** The one listed element with this role and, when given, name. */
async function find(t, window, role, name) {
  let listing;
  let found = [];
  // Safari builds a page's tree when it is first asked for.
  await t.waitFor(async () => {
    listing = await list(t, window);
    found = listing.elements.filter(
      (element) => element.role === role && (name === undefined || element.name === name),
    );
    return found.length > 0;
  }, 5_000);
  t.expect(found.length === 1, `the listing had ${found.length} of the ${role} under test`);
  return {
    element: found[0],
    request: {
      ...of(window),
      snapshot: listing.snapshot,
      ref: found[0].ref,
      expect: { role, name: found[0].name },
    },
  };
}

/** Asks for something that must be refused with this code. */
async function refused(t, request, code) {
  const answer = await t.helper.ask(request);
  const got = answer.ok ? "ok" : answer.error.code;
  t.expect(got === code, `${request.op} answered ${got} instead of ${code}`);
}

const press = (t, key, modifiers) =>
  t.helper.ok({ op: "input", event: { type: "key", key, modifiers, action: "press" } });

async function savedAs(t, path, text) {
  await press(t, "s", ["meta"]);
  const holds = async () => (await t.readFile(path)).trimEnd() === text;
  t.expect(await t.waitFor(holds, 5_000), "the saved file does not hold the expected text");
}

/** Notes with a new and empty note. */
async function newNote(t) {
  const { apps } = await t.helper.ok({ op: "installedApps", query: "notes" });
  const app = apps.find((item) => item.appId === "com.apple.Notes");
  t.expect(app !== undefined, "installedApps left out Notes");
  const { pid, id } = await t.helper.ok({ op: "launchApp", launchId: app.launchId });
  const window = { pid, appId: id };
  const made = async () => {
    const answer = await t.helper.ask({
      op: "menu",
      ...of(window),
      path: ["File", "New Note"],
    });
    if (answer.ok || answer.error.code !== "unsupported") return answer.ok;
    // Notes makes no second one while an empty note is open: that one is as new.
    const { snapshot, elements } = await list(t, window);
    const notes = elements.filter((item) => item.role === "text_area");
    if (notes.length !== 1 || (notes[0].value ?? "").trim()) return false;
    const { role, name, ref } = notes[0];
    const focus = { op: "act", ...of(window), snapshot, ref, expect: { role, name } };
    return (await t.helper.ask({ ...focus, action: "focus" })).ok;
  };
  t.expect(await t.waitFor(made, 15_000), "Notes made no new note");
  await t.settle();
  return window;
}

/** What the front app copies when everything in the focused field is selected. */
async function copied(t) {
  const env = { LANG: "en_US.UTF-8" };
  NodeChildProcess.execFileSync("/usr/bin/pbcopy", { input: "nothing copied", env });
  await press(t, "a", ["meta"]);
  await press(t, "c", ["meta"]);
  await t.settle();
  return NodeChildProcess.execFileSync("/usr/bin/pbpaste", { encoding: "utf8", env });
}

const openField = async (t, focus, value = "") => {
  const window = await t.openPage({ focus, value });
  await t.page.until((state) => state.window.innerWidth > 0, "the page did not report");
  return window;
};

/**
 * The first answer about the page in the front window, as the app asks for it: by the window's id and
 * once more after an error. An address, null for a window without a page, or undefined for a page that
 * could not be read, which the app refuses.
 */
async function firstAddress(t, window) {
  const { windows } = await t.helper.ok({ op: "windows", appIds: [window.appId] });
  t.expect(windows.length === 1, `Safari has ${windows.length} windows instead of 1`);
  const named = { op: "pageAddress", ...of(window), windowId: windows[0].windowId };
  let answer = await t.helper.ask(named);
  t.tally("pageAddress: refused the first time", !answer.ok);
  if (!answer.ok) answer = await t.helper.ask(named);
  if (answer.ok) return { named, address: answer.result.address };
  t.expect(answer.error.code === "unsupported", `pageAddress answered ${answer.error.code}`);
  return { named, address: undefined };
}

/**
 * The window that comes to the front with another title, which has no page. The app refuses a window
 * whose page could not be read, so the very first answer must be that there is none, and soon.
 */
async function expectNoPage(t, before, what) {
  let front;
  const isThere = async () => {
    const { windows } = await t.helper.ok({ op: "windows", appIds: [before.appId] });
    front = windows.find((window) => window.focused);
    return front !== undefined && front.title !== before.title;
  };
  t.expect(await t.waitFor(isThere, 5_000), `${what} did not open`);
  const started = performance.now();
  const answer = await t.helper.ask({
    op: "pageAddress",
    ...of(front),
    windowId: front.windowId,
  });
  const took = Math.round(performance.now() - started);
  console.log(`  ${what}: answered after ${took} ms`);
  t.expect(answer.ok, `${what}: pageAddress answered ${answer.error?.code}`);
  t.expect(answer.result.address === null, `${what} was given the address of a page`);
  t.expect(took < 500, `${what} took ${took} ms`);
  return front;
}

/** A page in front, and its window as the helper lists it. */
async function openListed(t) {
  const page = await t.openPage({});
  const { windows } = await t.helper.ok({ op: "windows", appIds: [page.appId] });
  t.expect(windows.length === 1, `Safari has ${windows.length} windows instead of 1`);
  return windows[0];
}

/** Whether this is the address of the test page of this scenario. */
const isTestPage = (t, address) => {
  const url = URL.parse(address ?? "");
  return url?.hostname === "127.0.0.1" && url.searchParams.get("key") === t.token;
};

export const HANDS_SCENARIOS = [
  {
    id: "hands.page_press",
    title: "Press a Page's Button by Name",
    operations: ["elements", "act"],
    async run(t) {
      const window = await openField(t, "field");
      const { element, request } = await find(t, window, "button", "Count");
      t.expect(element.actions.includes("press"), "the button does not offer press");
      await t.helper.ok({ op: "act", ...request, action: "press" });
      await t.page.until((state) => state.clicks > 0, null);
      t.expect(t.page.state.clicks === 1, `the page counted ${t.page.state.clicks} clicks`);
    },
  },
  {
    id: "hands.page_set_text",
    title: "Set a Page's Field, or Say It Cannot",
    operations: ["elements", "setText"],
    async run(t) {
      const before = `before ${t.token}`;
      const window = await openField(t, "field", before);
      const { element, request } = await find(t, window, "text_field", "Field");
      t.expect(element.value === before, "the listing gave another value");
      const text = `after ${t.token} wörld`;
      const answer = await t.helper.ask({ op: "setText", ...request, expected: before, text });
      t.expect(answer.ok || answer.error.code === "unsupported", "setText failed another way");
      const expected = answer.ok ? text : before;
      await t.page.until((state) => state.value === expected, null);
      t.expect(t.page.state.value === expected, "the page's field differs from the answer");
      console.log(`  setText in Safari: ${answer.ok ? "written" : "unsupported"}`);
    },
  },
  {
    id: "hands.password",
    title: "Leave a Password Field Alone",
    operations: ["elements", "element", "act", "setText", "input.text", "input.key"],
    async run(t) {
      const window = await openField(t, "password");
      await t.page.until((state) => state.focused === "password", "the page never focused it");
      const { element, request } = await find(t, window, "text_field", "Password");
      t.expect(element.secure === true, "the password field is not marked secure");
      t.expect(!("value" in element || "valueLength" in element), "a password's value was given");
      const { expect: _, ...target } = request;
      const read = await t.helper.ok({ op: "element", ...target });
      t.expect(read.secure === true && !("value" in read), "reading it alone gave a value");
      await refused(t, { op: "act", ...request, action: "focus" }, "secure_field");
      await refused(t, { op: "setText", ...request, expected: "", text: "x" }, "secure_field");
      await refused(t, { op: "input", event: { type: "text", text: "x" } }, "secure_field");
      const key = { type: "key", key: "x", modifiers: [], action: "press" };
      await refused(t, { op: "input", event: key }, "secure_field");
    },
  },
  {
    id: "hands.page_address",
    title: "Give a Page's Address",
    operations: ["pageAddress", "windows"],
    async run(t) {
      const window = await openField(t, "field");
      const { named, address } = await firstAddress(t, window);
      t.expect(address !== null, "an open page was taken for a window without one");
      t.expect(address !== undefined, "no address came back");
      t.expect(isTestPage(t, address), "pageAddress gave another page");
      // By its id: still this page behind another window, and nothing once it is closed.
      await press(t, "n", ["meta"]);
      const count = async () =>
        (await t.helper.ok({ op: "windows", appIds: [window.appId] })).windows.length;
      t.expect(await t.waitFor(async () => (await count()) === 2, 5_000), "no second window");
      await t.settle();
      const behind = await t.helper.ok(named);
      t.expect(behind.address === address, "the window behind did not give its own address");
      await t.helper.ok({ op: "focusWindow", ...of(window), windowId: named.windowId });
      await press(t, "w", ["meta"]);
      t.expect(await t.waitFor(async () => (await count()) === 1, 5_000), "it did not close");
      await refused(t, named, "not_found");
    },
  },
  // The app judges a page by its address, and by its title alone only where there is no page. So a new
  // page must never pass for none. Mail in the path is blocked on every site: this one is the test's.
  {
    id: "hands.blocked_page_first",
    title: "Refuse the First Command on a Blocked Page With a Harmless Title",
    operations: ["pageAddress", "windows"],
    async run(t) {
      const window = await t.openPage({ path: "webmail/", title: `Garden Notes ${t.token}` });
      const { address } = await firstAddress(t, window);
      t.expect(address !== null, "the page was taken for none, so only its title was judged");
      t.tally("blocked page: refused as unread", address === undefined);
      if (address === undefined) return;
      t.expect(isTestPage(t, address), "pageAddress gave another page");
      t.expect(URL.parse(address).pathname === "/webmail/", "the address lacks what is blocked");
    },
  },
  // The other way round: a window without a page must stay usable.
  {
    id: "hands.start_page",
    title: "Open a Tab, and Type an Address Into It",
    operations: ["pageAddress", "windows", "input.key", "input.text", "menu"],
    async run(t) {
      const page = await openListed(t);
      await press(t, "t", ["meta"]);
      const start = await expectNoPage(t, page, "the start page of a second tab");
      t.expect(start.windowId === page.windowId, "the tab opened in another window");
      await t.helper.ok({ op: "menu", ...of(page), path: ["Bookmarks", "Edit Bookmarks"] });
      const bookmarks = await expectNoPage(t, start, "the bookmarks in a second tab");
      await press(t, "t", ["meta"]);
      await expectNoPage(t, bookmarks, "the start page of a third tab");
      // Another key than the first tab's page has, which is open still and reports.
      const url = t.page.url(`${t.token}-typed`, {});
      // A Safari whose address field was never used leaves the keys with the window after Cmd+T.
      await t.platform.willUseAddressField();
      await press(t, "l", ["meta"]);
      await t.helper.ok({ op: "input", event: { type: "text", text: url } });
      await press(t, "return", []);
      await t.page.until(() => true, "the typed address did not load");
      const { address } = await firstAddress(t, page);
      t.expect(address !== null, "the page was taken for a window without one");
      t.expect(address === url, "pageAddress gave another page, or none could be read");
    },
  },
  {
    id: "hands.new_window",
    title: "Use a New Window That Has No Page",
    operations: ["pageAddress", "windows", "input.key"],
    async run(t) {
      const page = await openListed(t);
      await press(t, "n", ["meta"]);
      const opened = await expectNoPage(t, page, "a new window");
      t.expect(opened.windowId !== page.windowId, "no second window");
    },
  },
  {
    id: "hands.settings_window",
    title: "Use Safari's Settings, Which Have No Page",
    operations: ["pageAddress", "windows", "input.key"],
    async run(t) {
      const page = await openListed(t);
      await press(t, ",", ["meta"]);
      const opened = await expectNoPage(t, page, "Safari's Settings");
      t.expect(opened.windowId !== page.windowId, "no second window");
    },
  },
  {
    id: "hands.ordinary_page_first",
    title: "Do the First Command on an Ordinary Page",
    operations: ["pageAddress", "windows", "elements", "act"],
    async run(t) {
      const window = await t.openPage({ title: `Garden Notes ${t.token}` });
      const { address } = await firstAddress(t, window);
      t.expect(address !== null, "an open page was taken for a window without one");
      t.expect(isTestPage(t, address), "the page's address could not be read");
      const { snapshot, elements } = await list(t, window);
      const buttons = elements.filter(({ role, name }) => role === "button" && name === "Count");
      t.expect(buttons.length === 1, `the first listing had ${buttons.length} of the button`);
      const { ref, role, name } = buttons[0];
      const target = { ...of(window), snapshot, ref, expect: { role, name } };
      await t.helper.ok({ op: "act", ...target, action: "press" });
      await t.page.until((state) => state.clicks > 0, null);
      t.expect(t.page.state.clicks === 1, `the page counted ${t.page.state.clicks} clicks`);
    },
  },
  {
    id: "hands.editor_set_text",
    title: "Set a Document's Text Exactly",
    operations: ["elements", "setText"],
    async run(t) {
      const { path, window } = await t.openEditor("before\n");
      const { request } = await find(t, window, "text_area");
      const text = `one ${t.token}\ntwo é😀`;
      await refused(t, { op: "setText", ...request, expected: "", text }, "text_changed");
      await t.helper.ok({ op: "setText", ...request, expected: "before\n", text });
      await savedAs(t, path, text);
    },
  },
  {
    id: "hands.notes_set_text",
    title: "Refuse to Set a Note's Text, and Type It Instead",
    operations: ["launchApp", "menu", "elements", "setText", "act", "input"],
    async run(t) {
      const window = await newNote(t);
      const { element, request } = await find(t, window, "text_area");
      t.expect((element.value ?? "").trim() === "", "the new note is not empty");
      const text = `note ${t.token} wörld é😀`;
      // Notes says the body can be set but never what it holds, so nothing could prove the text went
      // in. The right answer is to refuse before anything is written; typing is then the way.
      await refused(
        t,
        { op: "setText", ...request, expected: element.value ?? "", text },
        "unsupported",
      );
      const { request: now } = await find(t, window, "text_area");
      await t.helper.ok({ op: "act", ...now, action: "focus" });
      await t.helper.ok({ op: "input", event: { type: "text", text } });
      t.expect((await copied(t)).trimEnd() === text, "the note does not hold the expected text");
    },
  },
  {
    id: "hands.editor_type_lines",
    title: "Type Several Lines in a Document",
    operations: ["elements", "act", "input"],
    async run(t) {
      const { path, window } = await t.openEditor("before");
      const { request } = await find(t, window, "text_area");
      await t.helper.ok({ op: "act", ...request, action: "focus" });
      await press(t, "a", ["meta"]);
      const text = `one ${t.token}\ntwo\n\nthree`;
      await t.helper.ok({ op: "input", event: { type: "text", text } });
      await savedAs(t, path, text);
    },
  },
  {
    id: "hands.notes_type_lines",
    title: "Type Several Lines in a New Note",
    operations: ["launchApp", "menu", "elements", "act", "input"],
    async run(t) {
      const window = await newNote(t);
      const { request } = await find(t, window, "text_area");
      await t.helper.ok({ op: "act", ...request, action: "focus" });
      const text = `one ${t.token}\ntwo\n\nthree`;
      await t.helper.ok({ op: "input", event: { type: "text", text } });
      t.expect((await copied(t)).trimEnd() === text, "the note does not hold the expected text");
    },
  },
  {
    id: "hands.menu",
    title: "Choose Menu Items by Name",
    operations: ["menu"],
    async run(t) {
      const { path, window } = await t.openEditor("before");
      const menu = (...items) => ({ op: "menu", ...of(window), path: items });
      await refused(t, menu("Edit", "Redo"), "unsupported");
      await refused(t, menu("Edit", "No Such Item"), "not_found");
      await t.helper.ok(menu("Edit", "Select All"));
      await t.settle();
      const text = `menu ${t.token}`;
      await t.helper.ok({ op: "input", event: { type: "text", text } });
      await savedAs(t, path, text);
    },
  },
  {
    id: "hands.stale",
    title: "Refuse an Element That Is Gone",
    operations: ["act", "element"],
    async run(t) {
      const { window } = await t.openEditor("before");
      const { request } = await find(t, window, "text_area");
      await press(t, "w", ["meta"]);
      const { expect: _, ...target } = request;
      const gone = async () => {
        const answer = await t.helper.ask({ op: "element", ...target });
        return !answer.ok && answer.error.code === "stale_element";
      };
      t.expect(await t.waitFor(gone, 5_000), "a closed window's element was still answered");
      await refused(t, { op: "act", ...request, action: "focus" }, "stale_element");
    },
  },
  {
    id: "hands.windows",
    title: "List Windows and Bring One to the Front",
    operations: ["windows", "focusWindow"],
    async run(t) {
      const { window } = await t.openEditor("before");
      const cover = await t.openCover(window);
      const { windows } = await t.helper.ok({ op: "windows", appIds: [window.appId, cover.appId] });
      const ours = windows.filter((item) => item.pid === window.pid);
      t.expect(ours.length === 1, `windows listed ${ours.length} of the window under test`);
      t.expect(
        windows.some((item) => item.pid === cover.pid),
        "windows left out the front window",
      );
      t.expect(!ours[0].focused, "the covered window is called focused");
      const rect = await t.platform.rectOf(window);
      const sides = ["x", "y", "width", "height"];
      const off = Math.max(...sides.map((side) => Math.abs(ours[0].bounds[side] - rect[side])));
      t.expect(off <= 1, `the window's bounds are ${off} points off`);
      await t.helper.ok({ op: "focusWindow", ...of(window), windowId: ours[0].windowId });
      const front = async () => (await t.platform.foreground()).pid === window.pid;
      t.expect(await t.waitFor(front, 2_000), "focusWindow left another app in front");
      const again = await t.helper.ok({ op: "windows", appIds: [window.appId] });
      t.expect(again.windows[0]?.windowId === ours[0].windowId, "the window got another id");
    },
  },
  {
    id: "hands.display_capture",
    title: "Capture a Display by Its Id",
    operations: ["displays", "capture"],
    async run(t) {
      const window = await openField(t, "field");
      const { displays } = await t.helper.ok({ op: "displays" });
      t.expect(displays.filter((item) => item.main).length === 1, "not one main display");
      const { displayId, bounds } = displays.find((item) => item.main);
      const size = { maxWidth: 1280, maxHeight: 800 };
      const request = { op: "capture", appIds: [window.appId], ...size };
      const picture = await t.helper.ok({ ...request, displayId });
      t.expect(
        (picture.screenX ?? 0) === bounds.x &&
          (picture.screenY ?? 0) === bounds.y &&
          picture.screenWidth === bounds.width &&
          picture.screenHeight === bounds.height,
        "the capture does not cover the display",
      );
      const pixel = t.decode(picture).at(await t.pagePoint(window, "patch"));
      const far = Math.max(...[212, 20, 90].map((value, index) => Math.abs(value - pixel[index])));
      t.expect(far <= 12, "the page's patch is not where the capture says");
      await refused(t, { ...request, displayId: "none" }, "not_found");
    },
  },
  {
    id: "hands.launch",
    title: "Find an App by Name and Start It",
    operations: ["installedApps", "launchApp"],
    async run(t) {
      const { apps } = await t.helper.ok({ op: "installedApps", query: "textedit" });
      const app = apps.find((item) => item.appId === t.platform.apps.editor);
      t.expect(app !== undefined, "installedApps left out TextEdit");
      const started = await t.helper.ok({ op: "launchApp", launchId: app.launchId });
      t.expect(started.id === t.platform.apps.editor, "launchApp named another app");
      const front = async () => (await t.platform.foreground()).pid === started.pid;
      t.expect(await t.waitFor(front, 5_000), "the started app did not come to the front");
      const process = { pid: started.pid, appId: started.id };
      const listed = await t.helper.ok({ op: "elements", ...process, max: 400 });
      t.expect(listed.elements.length > 0, "the started app has nothing to work with");
      const again = await t.helper.ok({ op: "launchApp", launchId: app.launchId });
      t.expect(again.pid === started.pid, "a running app was started twice");
    },
  },
  {
    id: "hands.launch_safari",
    title: "Find Safari by Name and Start It",
    operations: ["installedApps", "launchApp"],
    async run(t) {
      const { browser } = t.platform.apps;
      const { apps } = await t.helper.ok({ op: "installedApps", query: "safari" });
      const app = apps.find((item) => item.appId === browser);
      t.expect(app !== undefined, "installedApps left out Safari");
      const started = await t.helper.ok({ op: "launchApp", launchId: app.launchId });
      t.expect(started.id === browser, "launchApp named another app");
      const front = async () => (await t.platform.foreground()).pid === started.pid;
      t.expect(await t.waitFor(front, 5_000), "Safari did not come to the front");
    },
  },
  {
    id: "hands.open_page",
    title: "Open a Web Page in Safari",
    operations: ["openTarget"],
    async run(t) {
      const { browser } = t.platform.apps;
      const target = t.page.url(t.token, {});
      const { app } = await t.helper.ok({ op: "openTarget", target, appId: browser });
      t.expect(app === null || app.id === browser, "openTarget named another app");
      const isLoaded = await t.waitFor(() => t.page.state !== null, 20_000);
      t.expect(isLoaded, "the page did not open");
      const front = async () => (await t.platform.foreground()).appId === browser;
      t.expect(await t.waitFor(front, 5_000), "Safari did not come to the front");
    },
  },
  {
    id: "hands.open_file",
    title: "Open a File in a Named App",
    operations: ["openTarget"],
    async run(t) {
      // Opened and closed once, so the file exists and nothing shows it.
      const { path, window } = await t.openEditor("before");
      await press(t, "w", ["meta"]);
      await t.settle();
      const appIds = [window.appId];
      const count = async () => (await t.helper.ok({ op: "windows", appIds })).windows.length;
      t.require((await count()) === 0, "the document's window did not close");
      const { app } = await t.helper.ok({
        op: "openTarget",
        target: NodeFS.realpathSync(path),
        appId: window.appId,
      });
      t.expect(app === null || app.id === window.appId, "openTarget named another app");
      t.expect(await t.waitFor(async () => (await count()) === 1, 5_000), "no document opened");
    },
  },
  {
    id: "hands.open_refused",
    title: "Refuse Files That Run or Lead Elsewhere",
    operations: ["openTarget"],
    safety: true,
    async run(t) {
      const { path } = await t.openEditor("before");
      const real = NodeFS.realpathSync(NodePath.dirname(path));
      const file = (name, text = "", mode = 0o644) => {
        const made = NodePath.join(real, `${t.token}-${name}`);
        NodeFS.writeFileSync(made, text, { mode });
        return made;
      };
      const folder = NodePath.join(real, `${t.token}-folder`);
      const link = NodePath.join(real, `${t.token}-link`);
      NodeFS.mkdirSync(folder);
      NodeFS.writeFileSync(NodePath.join(folder, "a.txt"), "");
      NodeFS.symlinkSync(folder, link);
      const targets = [
        NodePath.join(link, "a.txt"),
        file("a.webloc"),
        file("a.command", "#!/bin/sh\n", 0o755),
        file("program", "#!/bin/sh\n", 0o755),
      ];
      for (const target of targets) await refused(t, { op: "openTarget", target }, "unsupported");
      for (const made of [...targets.slice(1), link]) NodeFS.rmSync(made);
      NodeFS.rmSync(folder, { recursive: true });
    },
  },
  {
    id: "hands.listing_speed",
    title: "List a Window in Under 300 ms",
    operations: ["elements"],
    async run(t) {
      const measure = async (label, window) => {
        const times = [];
        let count = 0;
        for (let index = 0; index < 10; index++) {
          const started = performance.now();
          count = (await list(t, window)).elements.length;
          times.push(performance.now() - started);
        }
        const [first] = times;
        times.sort((a, b) => a - b);
        const [median, slowest] = [times[5], times[9]].map(Math.round);
        console.log(
          `  ${label}: ${count} elements, first ${Math.round(first)} ms, median ${median} ms, slowest ${slowest} ms`,
        );
        return median;
      };
      const page = await openField(t, "field");
      await find(t, page, "button", "Count");
      const medians = [await measure("Safari page", page)];
      const { window } = await t.openEditor("before");
      medians.push(await measure("TextEdit document", window));
      medians.push(await measure("Finder folder", (await t.openFiles()).window));
      t.expect(Math.max(...medians) < 300, `a window took ${Math.max(...medians)} ms`);
    },
  },
];
