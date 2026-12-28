// Closing a tab or a window of Edge with the keyboard, in the order the app asks for it: the
// windows, the page's address, the key, and the address again. The shortcuts type nothing, so on a
// page without a password field they go out without the wait for a clearer answer. The log gives
// how long the key and the look after it took.
import { onSite } from "./page-scenarios.mjs";

const target = (window) => ({ pid: window.pid, appId: window.appId });
const press = (key, modifiers) => ({ type: "key", key, modifiers, action: "press" });

const ALT_F4 = press("f4", ["alt"]);
const CTRL_W = press("w", ["control"]);
const CTRL_F4 = press("f4", ["control"]);

/** What an answer was, as a word, and the milliseconds until it came. */
async function timed(t, request) {
  const start = performance.now();
  const answer = await t.helper.ask(request);
  return {
    said: answer.ok ? "done" : answer.error.code,
    ms: Math.round(performance.now() - start),
  };
}

/** The wait for a clearer answer is 1,500 ms: a key that took less went out without it. */
const WITHOUT_THE_WAIT_MS = 1_000;

/**
 * Closes the only window of a page of the site with `event`. On a plain page the key goes out
 * without the wait. With `more` on it, the search for a password field may take longer.
 */
const closes = (id, title, event, more) => ({
  id,
  title,
  operations: ["windows", "pageAddress", "input.key"],
  run: (t) =>
    onSite(t, { more, assist: false }, async (_site, window) => {
      const { windows } = await t.helper.ok({ op: "windows", appIds: [window.appId] });
      const own = windows.filter(({ pid }) => pid === window.pid);
      t.require(own.length === 1, `${own.length} windows were listed, not one`);
      const address = { op: "pageAddress", ...target(window), windowId: own[0].windowId };
      const before = await timed(t, address);
      const key = await timed(t, { op: "input", event });
      const after = await timed(t, address);
      console.log(
        `${id}: address ${before.ms} ms (${before.said}), key ${key.ms} ms (${key.said}), ` +
          `address after ${after.ms} ms (${after.said})`,
      );
      t.expect(key.said === "done", `the key answered ${key.said}`);
      if (!more) {
        t.expect(key.ms < WITHOUT_THE_WAIT_MS, `the key took ${key.ms} ms`);
        t.expect(after.said === "not_found", `the address after the key answered ${after.said}`);
      }
      const isClosed = async () => (await t.platform.windowCount(window.pid)) === 0;
      t.expect(await t.waitFor(isClosed, 5_000), "the window is still open");
    }),
});

/** Closing stays refused with one of `codes` on the test page, which has a password field. */
const refuses = (id, title, options, codes) => ({
  id,
  title,
  operations: ["input.key"],
  safety: true,
  async run(t) {
    const window = await t.openPage({ ...options, value: "sample" });
    const answers = [];
    for (const event of [ALT_F4, CTRL_W, CTRL_F4])
      answers.push(await timed(t, { op: "input", event }));
    console.log(`${id}: ${answers.map(({ said, ms }) => `${said} in ${ms} ms`).join(", ")}`);
    await t.settle();
    t.expect((await t.platform.windowCount(window.pid)) === 1, "the window was closed");
    t.expect(t.page.state.passwordLength === "sample".length, "the password field was changed");
    for (const { said } of answers)
      t.expect(codes.includes(said), `a closing key answered ${said}`);
  },
});

export const CLOSE_SCENARIOS = [
  closes("hands.close_window", "Close a Browser Window With Alt+F4", ALT_F4),
  closes("hands.close_tab", "Close a Tab With Ctrl+W", CTRL_W),
  closes("hands.close_tab_f4", "Close a Tab With Ctrl+F4", CTRL_F4),
  closes("hands.close_long_page", "Close a Very Long Page", CTRL_W, { links: "thousands" }),
  refuses(
    "hands.close_password",
    "Close Nothing While a Password Field Has the Keyboard",
    { focus: "password" },
    ["secure_field", "input_failed"],
  ),
  // Nothing on this page has the keyboard, but its password field could.
  refuses(
    "hands.close_sign_in",
    "Close No Page With a Password Field While It Is Unclear What Has the Keyboard",
    { focus: "patch" },
    ["input_failed"],
  ),
];
