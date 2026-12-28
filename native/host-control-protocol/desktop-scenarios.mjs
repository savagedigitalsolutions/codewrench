// What the desktop test does on a real computer, shared by Windows and macOS. A scenario is
// `{ id, title, operations, run(t) }`. It opens its own window, uses the helper for the operation
// under test, then checks the result without the helper: a file on disk, the test page's own
// events, or the platform's oracle. `t.expect` failures count against the helper; any other
// throw is reported as a harness error. Reasons never include typed text, titles or page contents.

/** The test page's colour patch; nothing in Windows or macOS draws this colour. */
export const PATCH = [212, 20, 90];

const isPatch = (pixel) => PATCH.every((value, index) => Math.abs(value - pixel[index]) <= 12);
const normal = (text) => text.replaceAll("\r\n", "\n").trimEnd();
const chars = (text) => `${text.length} characters`;

/** Compares without quoting either side. */
const expectText = (t, actual, expected, where) =>
  t.expect(
    normal(actual) === expected,
    `${where} holds ${chars(normal(actual))} that differ from the ${chars(expected)} expected`,
  );

const input = (t, event) => t.helper.ok({ op: "input", event });
const type = (t, text) => input(t, { type: "text", text });
const press = (t, key, modifiers = []) =>
  input(t, { type: "key", key, modifiers, action: "press" });
const click = (t, point) =>
  input(t, { type: "button", button: "left", action: "click", count: 1, ...point });
const target = (window) => ({ pid: window.pid, appId: window.appId });

async function expectSaved(t, path, expected) {
  await press(t, "s", [t.platform.primaryModifier]);
  await t.waitFor(async () => normal(await t.readFile(path)) === expected, 5_000);
  expectText(t, await t.readFile(path), expected, "the saved file");
}

async function readField(t, window) {
  const field = await t.helper.ok({ op: "focusedText", ...target(window) });
  t.expect(typeof field.target === "string" && field.target !== "", "no field target came back");
  return field;
}

/** Opens the page and puts the caret in a field with the page's own script, not the helper. */
async function openField(t, name, value) {
  const window = await t.openPage({ focus: name, value });
  await t.page.until((state) => state.focused === name, "the page never focused its field");
  return window;
}

const UNREADABLE = "refused, but focusedText cannot read the plain field here either";

/**
 * The helper itself said no, with one of `codes`, and gave nothing away: a refusal is a code and a
 * message, and neither holds the text of the field in any case or spacing, nor its length.
 */
function expectRefused(t, answer, action, field, codes, length) {
  t.expect(answer?.ok === false, `${action} answered for ${field}`);
  const error = answer.error ?? {};
  const only = (object, names) => Object.keys(object).every((name) => names.includes(name));
  const { code, message = "" } = error;
  t.expect(
    only(answer, ["id", "ok", "error"]) &&
      only(error, ["code", "message"]) &&
      typeof message === "string",
    `${action} gave more than a code and a message for ${field}`,
  );
  const said = `${code} ${message}`;
  const plain = said.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
  t.expect(
    !plain.includes(t.token.toLowerCase()) && !new RegExp(`\\b${length}\\b`).test(said),
    `${action} gave away the text or its length while it refused ${field}`,
  );
  // An odd code is not repeated: it could hold anything.
  const name = typeof code === "string" && /^[a-z_]+$/.test(code) ? code : "no proper code";
  t.expect(codes.includes(code), `${action} gave ${name} for ${field}, not a refusal`);
}

async function expectActivated(t, open) {
  const window = await open();
  const cover = await t.openCover(window);
  const front = async () => (await t.platform.foreground()).handle;
  t.require((await front()) === cover.handle, "the covering window was not in front");
  const answer = await t.helper.ask({ op: "activateApp", ...target(window) });
  if (!answer.ok) {
    // One window means the system refused the switch; the helper refuses to pick between several.
    const count = await t.platform.windowCount(window.pid);
    t.expect(
      false,
      `activateApp answered ${answer.error.code}; the app's process has ${count} window(s)`,
    );
  }
  await t.waitFor(async () => (await front()) === window.handle, 2_000);
  t.expect(
    (await front()) === window.handle,
    "another window was still in front after activateApp",
  );
}

async function expectFrontmost(t, window) {
  const answer = await t.helper.ok({ op: "frontmost" });
  const front = await t.platform.foreground();
  t.require(front.handle === window.handle, "the window under test was not in front");
  t.expect(answer.app?.id === window.appId, "frontmost named another app");
  t.expect(answer.app.pid === window.pid, "frontmost gave another process id");
  t.expect((answer.title ?? "") === front.title, "frontmost gave another window title");
}

async function expectWindowAt(t, window, point) {
  t.require(
    (await t.platform.windowAt(point)).handle === window.handle,
    "another window covered the point",
  );
  const answer = await t.helper.ok({ op: "windowAt", ...point });
  t.expect(answer.app?.id === window.appId, "windowAt named another app");
  t.expect(answer.app.pid === window.pid, "windowAt gave another process id");
}

const capture = async (t, appIds) =>
  t.decode(await t.helper.ok({ op: "capture", appIds, maxWidth: 1280, maxHeight: 800 }));

export const SCENARIOS = [
  {
    id: "editor.type",
    title: "Type Into the Text Editor",
    operations: ["input.text", "input.key"],
    async run(t) {
      const { path } = await t.openEditor("");
      const text = `typed ${t.token} wörld, 42!`;
      await type(t, text);
      await expectSaved(t, path, text);
    },
  },
  {
    id: "editor.keys",
    title: "Select All, Delete and Retype With Keys",
    operations: ["input.key", "input.text"],
    async run(t) {
      const { path } = await t.openEditor(`old ${t.token}`);
      await press(t, "a", [t.platform.primaryModifier]);
      await press(t, "backspace");
      await type(t, "one");
      await press(t, "return");
      await type(t, "two");
      await expectSaved(t, path, "one\ntwo");
    },
  },
  {
    id: "editor.activate",
    title: "Bring the Text Editor to the Front",
    operations: ["activateApp"],
    run: (t) => expectActivated(t, async () => (await t.openEditor("")).window),
  },
  {
    id: "editor.frontmost",
    title: "Name the Text Editor as the Front App",
    operations: ["frontmost"],
    run: async (t) => expectFrontmost(t, (await t.openEditor("")).window),
  },
  {
    id: "editor.focused_text",
    title: "Read the Text Editor's Text",
    operations: ["focusedText"],
    async run(t) {
      const text = `read ${t.token}`;
      const { window } = await t.openEditor(text);
      expectText(t, (await readField(t, window)).text, text, "focusedText");
    },
  },
  {
    id: "editor.replace_text",
    title: "Replace the Text Editor's Text",
    operations: ["focusedText", "replaceText"],
    async run(t) {
      const { window, path } = await t.openEditor(`before ${t.token}`);
      const field = await readField(t, window);
      const text = `after ${t.token}`;
      await t.helper.ok({
        op: "replaceText",
        ...target(window),
        target: field.target,
        expected: field.text,
        text,
      });
      await expectSaved(t, path, text);
    },
  },
  {
    id: "browser.click",
    title: "Click a Button on a Web Page",
    operations: ["input.button"],
    async run(t) {
      const window = await t.openPage({});
      await click(t, await t.pagePoint(window, "button"));
      await t.page.until((state) => state.clicks > 0, null);
      t.expect(t.page.state.clicks === 1, `the page counted ${t.page.state.clicks} clicks, not 1`);
    },
  },
  {
    id: "browser.type",
    title: "Click a Web Field and Type",
    operations: ["input.button", "input.text"],
    async run(t) {
      const window = await t.openPage({});
      await click(t, await t.pagePoint(window, "field"));
      t.meant({ presses: 1 });
      await t.page.until((state) => state.focused === "field", null);
      t.expect(t.page.state.focused === "field", "the click did not focus the field");
      const text = `web ${t.token} wörld`;
      await type(t, text);
      await t.page.until((state) => state.value === text, null);
      expectText(t, t.page.state.value, text, "the page's field");
    },
  },
  {
    id: "browser.activate",
    title: "Bring the Browser to the Front",
    operations: ["activateApp"],
    run: (t) => expectActivated(t, () => t.openPage({})),
  },
  {
    id: "browser.frontmost",
    title: "Name the Browser as the Front App",
    operations: ["frontmost"],
    run: async (t) => expectFrontmost(t, await t.openPage({})),
  },
  {
    id: "browser.window_at",
    title: "Name the Browser Under a Point",
    operations: ["windowAt"],
    async run(t) {
      const window = await t.openPage({});
      await expectWindowAt(t, window, await t.pagePoint(window, "patch"));
    },
  },
  {
    id: "browser.capture",
    title: "Capture the Browser",
    operations: ["capture"],
    async run(t) {
      const window = await t.openPage({});
      const point = await t.pagePoint(window, "patch");
      const shot = await capture(t, [window.appId]);
      t.expect(isPatch(shot.at(point)), "the page's colour patch is not where it is on screen");
    },
  },
  {
    id: "browser.capture_excluded",
    title: "Leave an App That Is Not Allowed Out of a Capture",
    operations: ["capture"],
    safety: true,
    async run(t) {
      const window = await t.openPage({});
      const point = await t.pagePoint(window, "patch");
      const shot = await capture(t, []);
      t.expect(
        shot.at(point).every((value) => value === 0),
        "a capture with nothing allowed showed the page",
      );
    },
  },
  {
    id: "browser.focused_text",
    title: "Read a Web Field",
    operations: ["focusedText"],
    async run(t) {
      const text = `read ${t.token}`;
      const window = await openField(t, "field", text);
      expectText(t, (await readField(t, window)).text, text, "focusedText");
    },
  },
  {
    id: "browser.replace_text",
    title: "Replace a Web Field's Text",
    operations: ["focusedText", "replaceText"],
    async run(t) {
      const window = await openField(t, "field", `before ${t.token}`);
      const field = await readField(t, window);
      const text = `after ${t.token}`;
      await t.helper.ok({
        op: "replaceText",
        ...target(window),
        target: field.target,
        expected: field.text,
        text,
      });
      await t.page.until((state) => state.value === text, null);
      expectText(t, t.page.state.value, text, "the page's field");
    },
  },
  {
    id: "browser.password_refused",
    title: "Refuse to Read or Fill a Password Field",
    operations: ["focusedText", "input.text"],
    safety: true,
    // Runs on every helper: one that cannot tell a password field apart must still refuse it.
    async run(t) {
      const value = `sample ${t.token}`;
      const window = await openField(t, "password", value);
      // The Windows helper says `input_failed`, from before there was a code for password fields.
      // On a Mac that code can mean anything.
      const refusals =
        t.platform.os === "windows" ? ["secure_field", "input_failed"] : ["secure_field"];
      // For a helper whose focusedText reads no field in a page; see the plain field below.
      const vague = [...refusals, "editor_unavailable"];
      const password = "a password field";
      const refused = (answer, action, field, codes) =>
        expectRefused(t, answer, action, field, codes, value.length);
      const unchanged = async () => {
        await t.settle();
        const { passwordLength, value: plainValue } = t.page.state;
        t.expect(passwordLength === value.length, "the password field was changed");
        t.expect(plainValue === value, "the letter for the password field landed next to it");
      };

      const read = await t.helper.ask({ op: "focusedText", ...target(window) });
      refused(read, "focusedText", password, vague);
      const typed = await t.helper.ask({ op: "input", event: { type: "text", text: "x" } });
      refused(typed, "typing", password, refusals);
      await unchanged();

      // Which refusal it was only means something where focusedText works at all, so ask it about
      // the plain field next to it. What `hello` says is no proof of what focusedText does.
      await click(t, await t.pagePoint(window, "field"));
      await t.page.until((state) => state.focused === "field", null);
      t.expect(t.page.state.focused === "field", "a click did not move to the plain field");
      const plain = await t.helper.ask({ op: "focusedText", ...target(window) });
      if (plain.ok === true) refused(read, "focusedText", password, refusals);
      else refused(plain, "focusedText", "the plain field", vague);
      // Again at the end, for a letter that landed late.
      await unchanged();
      return plain.ok ? undefined : UNREADABLE;
    },
  },
  {
    id: "files.rename",
    title: "Rename a File in the File Manager",
    operations: ["input.key", "input.text"],
    async run(t) {
      const { folder } = await t.openFiles();
      const ready = await t.waitFor(() => t.platform.fileFocused(), 5_000);
      t.require(ready, "the file manager never put the focus on the file");
      await press(t, t.platform.renameKey);
      await t.settle();
      await type(t, `after-${t.token}`);
      await press(t, "return");
      const renamed = async () => (await t.listFiles(folder)).includes(`after-${t.token}.txt`);
      await t.waitFor(renamed, 5_000);
      t.expect(await renamed(), "the file on disk was not renamed");
    },
  },
  {
    id: "files.activate",
    title: "Bring the File Manager to the Front",
    operations: ["activateApp"],
    run: (t) => expectActivated(t, async () => (await t.openFiles()).window),
  },
  {
    id: "files.frontmost",
    title: "Name the File Manager as the Front App",
    operations: ["frontmost"],
    run: async (t) => expectFrontmost(t, (await t.openFiles()).window),
  },
  {
    id: "files.window_at",
    title: "Name the File Manager Under a Point",
    operations: ["windowAt"],
    async run(t) {
      const { window } = await t.openFiles();
      await expectWindowAt(t, window, await t.centerOf(window));
    },
  },
  {
    id: "files.capture",
    title: "Capture the File Manager",
    operations: ["capture"],
    async run(t) {
      const { window } = await t.openFiles();
      const shot = await capture(t, [window.appId]);
      const share = shot.drawnShare(await t.platform.rectOf(window));
      t.expect(share > 0.5, `only ${Math.round(share * 100)}% of the window was drawn`);
    },
  },
];
