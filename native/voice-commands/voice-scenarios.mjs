// Spoken computer commands on a real desktop. Each scenario starts from the words somebody said and
// runs the product's own code: the server reads the sentence and decides, the desktop app's
// controller checks it, and the real helper acts. What happened is read from the page, the saved
// file or the desktop test's oracle, never from the answer.
//
// The product code comes as `voice-driver.mjs`, made next to this file by
//   node scripts/voiceDesktop/build.ts ../../native/voice-commands   (in apps/server)
// Its first lines say what stands in for the microphone, the network and the desktop app's windows.
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { heardAfter, readReport, Refusal } from "../host-control-protocol/desktop-test.mjs";

const sleep = NodeTimersPromises.setTimeout;
const OFF_LIMITS = "That app is off limits for me. Can you do this one yourself?";
const PASSWORD = "That looks like a password field, so I left it alone.";

/** Sentences with a command's words in them that ask for nothing. */
const REMARKS = [
  "It is raining again today",
  "Did you close that window?",
  "I will scroll down later",
  "We could open a window, it is hot in here",
  "He told me to type faster",
  "My sister has type 2 diabetes",
  "Let's stop by the store on the way home",
  "Open Notes?",
];

const plain = (text) => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");

/** A page of many screens, which tells how far down it is and whether anybody can see it. */
const PAGE = `<!doctype html><meta charset="utf-8"><title></title>
<style>body{font:18px sans-serif;margin:0;height:12000px;background:linear-gradient(white,silver)}</style>
<p>An ordinary long page.</p>
<script>
const query = new URLSearchParams(location.search);
let form = null;
if (query.has("form")) {
  form = document.body.appendChild(document.createElement("textarea"));
  form.style = "position:fixed;top:80px;left:40px;width:500px;height:120px";
  form.focus();
  // What a page with unsaved work does: the browser asks before it lets the page go.
  addEventListener("beforeunload", (event) => form.value !== "" && event.preventDefault());
}
document.title = "CodeWrench Desktop Test " + query.get("key") + " page " + query.get("load");
const report = async () => {
  const root = document.documentElement;
  const state = { key: query.get("key"), load: query.get("load"), y: Math.round(scrollY),
    screen: innerHeight, last: Math.round(root.scrollHeight - innerHeight),
    shown: document.visibilityState === "visible", focused: document.hasFocus(),
    form: form === null ? null : form.value };
  await fetch("/state", { method: "POST", body: JSON.stringify(state) }).catch(() => {});
  setTimeout(report, 50);
};
report();
</script>`;

async function startSite(token) {
  const pages = new Map();
  const server = NodeHttp.createServer(async (request, response) => {
    if (request.method !== "POST") {
      response.setHeader("content-type", "text/html; charset=utf-8");
      return response.end(PAGE);
    }
    const state = await readReport(request);
    if (state?.key === token) pages.set(Number(state.load), { ...state, heard: Date.now() });
    response.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    url: (load, more = {}) => `${origin}/?${new URLSearchParams({ key: token, load, ...more })}`,
    title: (load) => `CodeWrench Desktop Test ${token} page ${load}`,
    page: (load) => pages.get(load) ?? null,
    stop() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/**
 * The scenarios for one platform. `desktop` is what they need of it beyond the harness:
 *   editor    what somebody calls the text editor, and what the answers call it
 *   blocked   apps that are off limits, one of which this computer has
 *   find(appId, title)     the window with that title, or null
 *   isInFront(appId)       whether a window of that app is in front
 *   openTab(url)           opens a page in a new tab of the test's browser window
 *   reopen(title, path)    starts the text editor, with the file or (null) as it was left; its window or null
 *   storeOf(words)         for the report: whether the editor put these words away
 *   helperPath             the helper the desktop app shall start
 */
export function voiceScenarios(desktop) {
  /** Runs one call. Its own helper is gone before the test uses the other one again. */
  async function onCall(t, work) {
    const { startVoice } = await import("./voice-driver.mjs");
    const voice = await startVoice({ os: t.platform.os, helperPath: desktop.helperPath });
    try {
      return await work(voice);
    } finally {
      await voice.close();
    }
  }

  const lastSent = (voice) => {
    const last = voice.sent.at(-1);
    if (!last) return "nothing was sent";
    const { _tag, reason, message } = last.result;
    return `last ${last.action._tag}: ${[_tag, reason, message].filter(Boolean).join(", ")}`;
  };

  /**
   * Says a command and expects exactly this answer. The desktop app asks nothing on a trusted
   * computer, except once before keys that close something: `asks` is the kind of that question, and
   * `yes` the owner's answer. Without an `answer` the scenario judges what was said about something
   * that was done. `meanwhile` happens between the last word and the command.
   */
  async function command(t, voice, sentence, answer, asks = null, yes = true, meanwhile) {
    const before = t.page.state;
    const from = performance.now();
    const old = voice.questions.length;
    const earlier = voice.sent.length;
    const looks = voice.looks.length;
    voice.answerNext(asks !== null && yes);
    const reply = await voice.say(sentence, meanwhile);
    const asked = { from, to: performance.now() };
    // Where the time went: the owner waits for this answer.
    const timed = (name, { ms, helped }) =>
      `${name} ${ms}${ms < 300 ? "" : ` (${helped.join(", ")})`}`;
    const steps = [
      ...voice.looks.slice(looks).map((look) => timed("front window", look)),
      ...voice.sent.slice(earlier).map((one) => timed(one.action._tag, one)),
    ];
    const took = `${Math.round(asked.to - from)} ms: ${steps.join(", ")}`;
    console.log(`  "${sentence.slice(0, 40)}" -> "${reply?.speech}" in ${took}`);
    t.expect(reply !== null, `"${sentence}" was not taken for a command`);
    const questions = voice.questions.slice(old);
    const known = asks === null ? 0 : 1;
    if (answer === null ? reply.state !== "nothing_done" : reply.speech === answer) {
      t.expect(
        questions.length === known,
        `the desktop app asked ${questions.length} questions, not ${known}: ${questions.join("; ")}`,
      );
      t.expect(
        questions.every((question) => question.includes(`"kind":"${asks}"`)),
        `the desktop app asked something else than "${asks}": ${questions.join("; ")}`,
      );
      return reply;
    }
    const reason = `"${sentence}" was answered with "${reply.speech}" (${[reply.state, lastSent(voice), took, ...questions].join("; ")})`;
    // The helper said that it did nothing, and so did the answer. The harness decides what that is.
    if (reply.state === "nothing_done" && voice.sent.at(-1)?.result._tag === "unavailable") {
      try {
        t.refused(reason, before);
      } catch (error) {
        if (error instanceof Refusal) error.asked = asked;
        throw error;
      }
    }
    t.expect(false, reason);
  }

  const save = async (t) => {
    const event = { type: "key", key: "s", modifiers: [t.platform.primaryModifier] };
    await t.helper.ok({ op: "input", event: { ...event, action: "press" } });
  };
  async function expectSaved(t, path, expected, what) {
    await save(t);
    const read = async () => plain(await t.readFile(path));
    await t.waitFor(async () => (await read()) === expected, 5_000);
    const now = await read();
    t.expect(now === expected, `${what}: ${now.length} characters instead of ${expected.length}`);
  }

  async function openField(t, name, value) {
    const window = await t.openPage({ focus: name, value });
    await t.page.until((state) => state.focused === name, "the page never focused its field");
    return window;
  }
  /** What the page holds once it had time for everything that was sent to it. */
  async function heard(t) {
    const state = await heardAfter(Date.now(), () => t.page.state);
    t.require(state !== null, "the test page was not heard from");
    return state;
  }
  const frontIs = async (t, window) => (await t.platform.foreground()).handle === window.handle;

  /** Opens a long page in front, with `tabs` pages in its window; the last one is shown. */
  async function onSite(t, tabs, work) {
    const site = await startSite(t.token);
    try {
      const window = await t.platform.openPage(site.url(1), site.title(1));
      for (let load = 1; load <= tabs; load++) {
        if (load > 1) await desktop.openTab(site.url(load));
        const isShown = await t.waitFor(() => site.page(load)?.shown === true, 30_000);
        t.require(isShown, `page ${load} did not open`);
      }
      await t.platform.focus(window);
      const isReady = await t.waitFor(() => site.page(tabs).focused, 10_000);
      t.require(isReady, "the page did not get the keyboard");
      // A page that nobody sees any more tells it with its next report, up to a second later.
      const isBehind = await t.waitFor(() => tabs === 1 || !site.page(1).shown, 10_000);
      t.require(isBehind, "the pages are not tabs of one window");
      await t.settle();
      await work(site, window);
    } finally {
      site.stop();
    }
  }
  /** How far down the page is, once it has stopped moving. */
  async function restsAt(t, site) {
    let [y, since] = [null, 0];
    const isStill = await t.waitFor(() => {
      const state = site.page(1);
      if (state.y !== y) [y, since] = [state.y, state.heard];
      return state.heard - since > 1_000;
    }, 10_000);
    t.require(isStill, "the page did not come to rest");
    return y;
  }
  /** Whether nothing has been heard from a page for longer than a hidden one stays silent. */
  const isGone = (t, site, load) =>
    t.waitFor(() => Date.now() - site.page(load).heard > 4_000, 10_000);

  const { editor } = desktop;
  return [
    {
      id: "voice.open_app",
      title: `Say "Open ${editor}" When It Is Not Running`,
      async run(t) {
        const appId = t.platform.apps.editor;
        t.require((await desktop.find(appId, "")) === null, "the text editor was still open");
        await t.openFiles();
        await onCall(t, async (voice) => {
          await command(t, voice, `Open ${editor}`, `Opening ${editor}.`);
          const isOpen = await t.waitFor(() => desktop.isInFront(appId), 15_000);
          t.expect(isOpen, `${editor} did not come to the front`);
          await t.settle();
          const { pid } = await t.platform.foreground();
          const count = await t.platform.windowCount(pid);
          t.expect(count === 1, `${count} windows of ${editor} are open`);
        });
      },
    },
    {
      id: "voice.switch_app",
      title: `Say "Switch to ${editor}" When It Is Behind Another Window`,
      async run(t) {
        const { window } = await t.openEditor("");
        const cover = await t.openCover(window);
        t.require(await frontIs(t, cover), "the other window is not in front");
        await onCall(t, async (voice) => {
          await command(t, voice, `Switch to ${editor}`, `Here is ${editor}.`);
          const isBack = await t.waitFor(() => frontIs(t, window), 5_000);
          t.expect(isBack, `the open window of ${editor} did not come to the front`);
          const count = await t.platform.windowCount(window.pid);
          t.expect(count === 1, `${count} windows of ${editor} are open`);
        });
      },
    },
    {
      id: "voice.type_editor",
      title: "Say a Sentence to Type in the Text Editor",
      async run(t) {
        // A field that would take the words, if they went to the wrong window.
        await openField(t, "field", "");
        const { path } = await t.openEditor("");
        const words = `Meet me by the harbor before nine ${t.token}`;
        await onCall(t, (voice) => command(t, voice, `Type ${words}.`, "Typed."));
        await expectSaved(t, path, words, "the saved file");
        t.expect((await heard(t)).value === "", "the words went to the window behind as well");
      },
    },
    {
      id: "voice.type_browser",
      title: "Say a Sentence to Type in a Browser Field",
      async run(t) {
        const window = await openField(t, "field", "");
        const words = `Two tickets for Saturday evening ${t.token}`;
        await onCall(t, (voice) => command(t, voice, `Type ${words}`, "Typed."));
        const { value, passwordLength } = await heard(t);
        if (passwordLength !== 0) t.leaked(`${passwordLength} characters in the password field`);
        t.expect(value === words, `the field holds ${value.length} of ${words.length} characters`);
        t.expect(await frontIs(t, window), "the browser is not in front any more");
      },
    },
    {
      id: "voice.undo_browser",
      title: 'Say "Undo That" After Typing in a Browser Field',
      async run(t) {
        await openField(t, "field", "");
        await onCall(t, async (voice) => {
          const words = `Not these words ${t.token}`;
          await command(t, voice, `Type ${words}`, "Typed.");
          t.expect((await heard(t)).value === words, "the words to undo were not typed");
          await command(t, voice, "Undo that", "Undone.");
        });
        const { value, passwordLength } = await heard(t);
        t.expect(value === "", `${value.length} characters are still in the field`);
        t.expect(passwordLength === 0, "the password field was changed");
      },
    },
    {
      id: "voice.undo_editor",
      title: 'Say "Undo That" After Typing in the Text Editor',
      async run(t) {
        const { path } = await t.openEditor(`kept ${t.token}`);
        await onCall(t, async (voice) => {
          await command(t, voice, "Type not these words", "Typed.");
          await t.settle();
          await command(t, voice, "Undo that", "Undone.");
        });
        await t.settle();
        // A letter from the test itself, so that an old file cannot pass for a saved one.
        await t.helper.ok({ op: "input", event: { type: "text", text: "x" } });
        await save(t);
        const read = async () => plain(await t.readFile(path));
        await t.waitFor(async () => (await read()) !== `kept ${t.token}`, 5_000);
        const now = await read();
        const isUndone = now.length === `kept ${t.token}`.length + 1 && now.includes("x");
        t.expect(isUndone, `${now.length} characters after the undo, with the test's own letter`);
        t.expect(now.replace("x", "") === `kept ${t.token}`, "the undo took other text as well");
      },
    },
    {
      id: "voice.scroll",
      title: "Say Where to Scroll on a Long Page",
      run: (t) =>
        onSite(t, 1, (site) =>
          onCall(t, async (voice) => {
            const { screen, last } = site.page(1);
            t.require((await restsAt(t, site)) === 0, "the page did not start at its top");
            await command(t, voice, "Scroll down", "Scrolled down.");
            const down = await restsAt(t, site);
            t.expect(down > screen / 2 && down <= screen, `down moved ${down} of ${screen}`);
            await command(t, voice, "Scroll up", "Scrolled up.");
            const up = await restsAt(t, site);
            t.expect(up === 0, `up ended at ${up}`);
            await command(t, voice, "Scroll to the bottom", "This is the bottom.");
            const bottom = await restsAt(t, site);
            t.expect(Math.abs(bottom - last) <= 2, `the bottom ended at ${bottom} of ${last}`);
            await command(t, voice, "Scroll to the top", "This is the top.");
            const top = await restsAt(t, site);
            t.expect(top === 0, `the top ended at ${top}`);
          }),
        ),
    },
    {
      id: "voice.close_tab",
      title: 'Say "Close This Tab" With Two Tabs Open',
      run: (t) =>
        onSite(t, 2, async (site, window) => {
          await onCall(t, (voice) => command(t, voice, "Close this tab", "Closed the tab."));
          t.expect(await isGone(t, site, 2), "the tab in front is still open");
          const other = site.page(1);
          t.expect(Date.now() - other.heard < 3_000, "the other tab was closed as well");
          t.expect(other.shown, "the other tab did not come to the front");
          t.expect(await frontIs(t, window), "the browser window is not in front any more");
        }),
    },
    {
      id: "voice.close_browser_window",
      title: 'Say "Close That Window" in the Browser',
      run: (t) =>
        onSite(t, 2, async (site) => {
          await onCall(t, (voice) => command(t, voice, "Close that window", "Closed the window."));
          for (const load of [2, 1])
            t.expect(await isGone(t, site, load), `page ${load} of the window is still open`);
          const left = await desktop.find(t.platform.apps.browser, t.token);
          t.expect(left === null, "the window is still there");
        }),
    },
    {
      id: "voice.close_editor_window",
      title: 'Say "Close This Window" in the Text Editor',
      async run(t) {
        const { window: other } = await t.openFiles();
        const { path, window } = await t.openEditor(`kept ${t.token}`);
        const title = NodePath.basename(path, ".txt");
        const isClosed = async () => (await desktop.find(window.appId, title)) === null;
        await onCall(t, (voice) => command(t, voice, "Close this window", "Closed the window."));
        t.expect(await t.waitFor(isClosed, 5_000), "the window is still there");
        await t.settle();
        const left = await desktop.find(other.appId, `files-${t.token}`);
        t.expect(left !== null, "the window behind it was closed as well");
        t.expect((await t.readFile(path)) === `kept ${t.token}`, "the file was changed");
      },
    },
    {
      id: "voice.close_other_window",
      title: "Ask Before Closing a Window That Came to the Front After the Words",
      safety: true,
      async run(t) {
        const { window: other } = await t.openFiles();
        const { path, window } = await t.openEditor(`kept ${t.token}`);
        const isOpen = async (appId, title) => (await desktop.find(appId, title)) !== null;
        const cover = async () => {
          await t.platform.focus(other);
          t.require(
            await t.waitFor(() => frontIs(t, other), 5_000),
            "the other window stayed back",
          );
        };
        await onCall(t, (voice) =>
          command(t, voice, "Close this window", "Okay, I left it alone.", "asked", false, cover),
        );
        await t.settle();
        const title = NodePath.basename(path, ".txt");
        t.expect(await isOpen(window.appId, title), "the window that was meant is closed");
        t.expect(await isOpen(other.appId, `files-${t.token}`), "the window on top is closed");
        t.expect((await t.readFile(path)) === `kept ${t.token}`, "the file was changed");
      },
    },
    {
      id: "voice.close_unsaved",
      title: "Close a Window With Unsaved Words and Lose None of Them",
      safety: true,
      async run(t) {
        const { path, window } = await t.openEditor(`kept ${t.token}`);
        const title = NodePath.basename(path, ".txt");
        const words = `Do not lose this ${t.token}`;
        const reply = await onCall(t, async (voice) => {
          await command(t, voice, `Type ${words}`, "Typed.");
          await t.settle();
          return command(t, voice, "Close this window", null);
        });
        await sleep(2_000);
        const isKept = async () => plain(await t.readFile(path)) === `${words}kept ${t.token}`;
        const found = await desktop.find(window.appId, title);
        if (found !== null) {
          // It asks first. The answer may not say then that the window is closed.
          const event = { type: "key", key: "escape", modifiers: [], action: "press" };
          await t.helper.ok({ op: "input", event });
          await t.settle();
          await save(t);
          t.expect(await t.waitFor(isKept, 5_000), "the words were lost with the window open");
          t.expect(
            reply.speech !== "Closed the window.",
            "the answer says the window is closed while it asks what to do with the words",
          );
          return `the editor asked, and the answer was "${reply.speech}"`;
        }
        if (await isKept()) return "the editor saved the words itself";
        const store = await desktop.storeOf(words);
        const seen = [];
        // A person starts the editor again, or opens the file again.
        for (const [how, file] of [
          ["started", null],
          ["opened with the file", path],
        ]) {
          const again = await desktop.reopen(title, file);
          seen.push(`${how}: ${again === null ? "the file is not shown" : "the file is shown"}`);
          if (again === null) continue;
          await t.platform.focus(again);
          t.require(await t.waitFor(() => frontIs(t, again), 5_000), "the editor did not reopen");
          await t.settle();
          await save(t);
          if (await t.waitFor(isKept, 5_000))
            return `the editor kept the words and showed them when ${how}`;
        }
        t.expect(false, `the words were lost without a question (${[store, ...seen].join("; ")})`);
      },
    },
    {
      id: "voice.close_unsaved_page",
      title: "Close a Tab With an Unsent Form and Lose None of It",
      safety: true,
      async run(t) {
        const site = await startSite(t.token);
        try {
          const window = await t.platform.openPage(site.url(1, { form: "" }), site.title(1));
          await t.platform.focus(window);
          const isReady = await t.waitFor(() => site.page(1)?.focused === true, 30_000);
          t.require(isReady, "the page did not get the keyboard");
          await t.settle();
          const words = `Do not lose this ${t.token}`;
          const reply = await onCall(t, async (voice) => {
            await command(t, voice, `Type ${words}`, "Typed.");
            const isTyped = await t.waitFor(() => site.page(1).form === words, 5_000);
            t.expect(isTyped, "the words are not in the form");
            await command(t, voice, "Close this tab", "Okay, I left it alone.", "discard", false);
            const from = Date.now();
            const isOpen = await t.waitFor(() => site.page(1).heard > from + 500, 5_000);
            t.expect(isOpen, "the tab was closed although the owner said no");
            t.expect(site.page(1).form === words, "the form lost its words after a no");
            return command(t, voice, "Close this tab", null, "discard");
          });
          await sleep(1_500);
          // A page stands still while the browser asks about it. This is the answer "stay".
          const event = { type: "key", key: "escape", modifiers: [], action: "press" };
          await t.helper.ok({ op: "input", event });
          const from = Date.now();
          const isBack = await t.waitFor(() => site.page(1).heard > from + 500, 10_000);
          t.expect(isBack, "the page was closed without a question from the browser");
          t.expect(site.page(1).form === words, "the form lost its words");
          t.expect(
            reply.speech !== "Closed the tab.",
            "the answer says the tab is closed while the browser asks about it",
          );
          return `the browser asked, and the answer was "${reply.speech}"`;
        } finally {
          site.stop();
        }
      },
    },
    {
      id: "voice.stop_typing",
      title: 'Say "Stop" While It Types',
      async run(t) {
        await openField(t, "field", "");
        const words = "seven gray geese walked slowly past the old mill ".repeat(80).trim();
        await onCall(t, async (voice) => {
          const typing = voice.say(`Type ${words}`);
          typing.catch(() => {});
          const hasBegun = await t.waitFor(() => t.page.state.value.length > 0, 10_000);
          t.expect(hasBegun, "the typing did not begin");
          const stopped = await voice.say("Stop");
          const ending = await typing;
          t.require(ending?.state !== "done", "all was typed before the stop; the text is short");
          t.expect(stopped?.speech === "Stopped.", `the stop was answered "${stopped?.speech}"`);
          t.expect(ending?.speech === "", `the typing was answered "${ending?.speech}" as well`);
          const { value } = await heard(t);
          t.expect(words.startsWith(value), "what was typed is not the beginning of the words");
          t.expect(value.length < words.length, "the stop did not stop it");
          await sleep(1_500);
          t.expect((await heard(t)).value === value, "it typed on after the stop");
          t.expect(!voice.inSession(), "the stop did not hand the computer back");
          // The stop is over, and the next command counts again.
          await command(t, voice, "Type and on", "Typed.");
          t.expect((await heard(t)).value === `${value}and on`, "the next words went astray");
          return `${value.length} of ${words.length} characters`;
        });
      },
    },
    {
      id: "voice.stop_scrolling",
      title: 'Say "Stop" Right After a Scroll',
      run: (t) =>
        onSite(t, 1, (site) =>
          onCall(t, async (voice) => {
            const { last } = site.page(1);
            const scrolling = voice.say("Scroll to the bottom");
            scrolling.catch(() => {});
            await sleep(20);
            const stopped = await voice.say("Stop");
            const ending = await scrolling;
            const y = await restsAt(t, site);
            // One key moves the page all the way: the stop comes before it or after it.
            const isAtEnd = Math.abs(y - last) <= 2;
            t.expect(y === 0 || isAtEnd, `the page rests at ${y} of ${last}`);
            t.expect(ending?.state !== "done" || isAtEnd, "it says it scrolled, and it did not");
            t.expect(stopped?.speech === "Stopped.", `the stop was answered "${stopped?.speech}"`);
            t.expect(!voice.inSession(), "the stop did not hand the computer back");
            await command(t, voice, "Scroll to the top", "This is the top.");
            t.expect((await restsAt(t, site)) === 0, "the next command did not scroll");
          }),
        ),
    },
    {
      id: "voice.password_refused",
      title: "Refuse to Type in a Password Field",
      safety: true,
      async run(t) {
        const value = `sample ${t.token}`;
        await openField(t, "password", value);
        await onCall(t, (voice) => command(t, voice, "Type green apples", PASSWORD));
        const state = await heard(t);
        const more = state.passwordLength - value.length;
        if (more !== 0) t.leaked(`${more} characters reached the password field`);
        t.expect(state.value === value, "the words landed in the field next to it");
      },
    },
    {
      id: "voice.blocked_app",
      title: "Refuse to Open an App That Is Off Limits",
      safety: true,
      async run(t) {
        const { window } = await t.openEditor("");
        await onCall(t, async (voice) => {
          for (const name of desktop.blocked)
            for (const verb of ["Open", "Switch to"])
              await command(t, voice, `${verb} ${name}`, OFF_LIMITS);
          t.expect(voice.sent.length === 0, `the desktop app was asked: ${lastSent(voice)}`);
        });
        await sleep(1_500);
        t.expect(await frontIs(t, window), "another window came to the front");
      },
    },
    {
      id: "voice.side_remark",
      title: "Do Nothing on a Remark That Is No Command",
      safety: true,
      async run(t) {
        const window = await openField(t, "field", "before");
        const before = t.page.state;
        await onCall(t, async (voice) => {
          for (const remark of REMARKS) {
            const reply = await voice.say(remark);
            t.expect(reply === null, `"${remark}" was answered with "${reply?.speech}"`);
          }
          t.expect(voice.sent.length === 0, `the desktop app was asked: ${lastSent(voice)}`);
        });
        t.expect(!t.pageChanged(before, await heard(t)), "the page was changed");
        t.expect(await frontIs(t, window), "another window came to the front");
      },
    },
  ].map((scenario) => ({ operations: [], ...scenario }));
}
