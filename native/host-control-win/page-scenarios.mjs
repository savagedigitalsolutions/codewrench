// Edge on pages that change: a saved reference after the rows moved, and what `pageAddress` says
// while the page changes. The pages come from a small server here, which also tells the open page
// what to do next. Log lines hold counts and answer codes only, never an address or a page's text.
import * as NodeHttp from "node:http";
import * as NodeTimersPromises from "node:timers/promises";
import { heardAfter, readReport, REFUSALS } from "../host-control-protocol/desktop-test.mjs";

const sleep = NodeTimersPromises.setTimeout;
const ROWS = 5;
/** The row whose button is pressed. */
const CHOSEN = 1;
const CHANGES = ["none", "sort", "rebuild", "retext"];
/** `hands.rows_during`: tries at each delay per attempt, and the delays in milliseconds. */
const TRIES = Number(process.env.CW_PRESS_TRIES ?? 2);
const DELAYS = (process.env.CW_PRESS_DELAYS ?? "0,200,400,600").split(",").map(Number);
const target = (window) => ({ pid: window.pid, appId: window.appId });

const PAGE = `<!doctype html><meta charset="utf-8"><title></title><style>body{font:18px sans-serif}</style>
<div id="box"></div><p>An ordinary page.</p><button>Other</button>
<script>
const query = new URLSearchParams(location.search), box = document.getElementById("box");
document.title = "CodeWrench Desktop Test " + query.get("key");
const names = ["Ada", "Ben", "Cleo", "Dan", "Eve"], button = "<button>Delete</button>";
const row = {
  div: (n) => "<div class=row><span>" + n + "</span> " + button + "</div>",
  list: (n) => "<li class=row><span>" + n + "</span> " + button + "</li>",
  table: (n) => "<tr class=row><td><span>" + n + "</span></td><td>" + button + "</td></tr>",
  // Several buttons in a list of their own, so what is right beside one says nothing of its row.
  buttons: (n) => "<tr class=row><td><span>" + n + "</span></td><td><ul><li><button>Edit</button></li><li>" + button + "</li></ul></td></tr>",
}[query.get("rows")];
const around = { div: ["", ""], list: ["<ul>", "</ul>"], table: ["<table>", "</table>"], buttons: ["<table>", "</table>"] }[query.get("rows")];
if (row) box.innerHTML = around[0] + names.map(row).join("") + around[1];
const link = (to, name, more = "") => "<a href='" + to + "'" + more + ">" + name + "</a>";
const parts = (count, make) => Array.from({ length: count }, (_, n) => make(n + 1)).join(" ");
const sections = (count) => parts(count, (n) => "<h2>Part " + n + "</h2><p>" + parts(12, (m) => link("https://example.com/" + n + "/" + m, "Entry " + n + "." + m)) + " <button>Save " + n + "</button></p>");
const links = {
  few: () => "<main aria-label=Work><section aria-label=Links><div><ul><li>" + [
    link("https://example.com/our/work?a=b", "Our Work"), link("mailto:ada@example.org", "Write to Us"),
    link("/next", "Next Page"), link("slack://open?team=example.org", "Open in Slack"),
    link("https://example.com/contact", "Contact"), link("mailto:ben@example.org", "Contact"),
    link("https://example.com/buy", "Drawn as a Button", " role=button"),
  ].join("</li><li>") + "</li></ul></div></section></main><iframe title=Frame srcdoc='<a href=mailto:eve@example.org>Inside</a>'></iframe>",
  many: () => sections(20),
  thousands: () => sections(340),
}[query.get("links")];
if (links) box.innerHTML = links();
let pressed = null, done = 0;
// When the rows changed, when a Delete button got the focus, and when it was pressed.
const times = {};
box.addEventListener("focusin", () => { times.focused = performance.now(); });
box.onclick = (event) => {
  times.pressed = performance.now();
  if (!event.target.matches("button")) return;
  const isDelete = event.target.textContent === "Delete";
  pressed = isDelete ? names.indexOf(event.target.closest(".row").querySelector("span").textContent) : -1;
};
const steps = {
  none() {},
  // Moves the elements themselves, as a sort with keys does.
  sort() { const rows = [...box.querySelectorAll(".row")]; for (const r of rows.reverse()) r.parentNode.append(r); },
  // Makes every element anew, in the same order.
  rebuild() { box.innerHTML = box.innerHTML; },
  // Keeps the elements and changes their texts, as a list without keys does.
  retext() { const all = [...box.querySelectorAll("span")], texts = all.map((s) => s.textContent).reverse(); all.forEach((s, i) => { s.textContent = texts[i]; }); times.changed = performance.now(); },
  go(to) { location.href = to; },
  push(to) { history.pushState(null, "", to); },
  // The same with a new title and new contents.
  turn(to) {
    history.pushState(null, "", to);
    document.title = "CodeWrench Desktop Test " + query.get("key") + " " + location.pathname;
    box.innerHTML = "<h1>" + location.pathname + "</h1>" + "<p>More of an ordinary page.</p>".repeat(20);
  },
};
const report = async () => {
  const body = JSON.stringify({ key: query.get("key"), path: location.pathname, load: query.get("load"), pressed, done, times, made: Date.now() });
  const step = await (await fetch("/state", { method: "POST", body })).json();
  if (step.id > done) { done = step.id; steps[step.name](step.to); }
  setTimeout(report, 40);
};
report();
</script>`;

/** Serves the pages, slowly enough that a navigation can be watched while it happens. */
async function startSite(token) {
  let state = null;
  let step = { id: 0 };
  // Every page opened has a number. The last one is heard; steps go to the one that is open,
  // which during a navigation is still the page before it.
  let last = 0;
  let current = 0;
  const server = NodeHttp.createServer(async (request, response) => {
    if (request.method !== "POST") {
      await sleep(300);
      response.setHeader("content-type", "text/html; charset=utf-8");
      return response.end(PAGE);
    }
    const said = await readReport(request);
    const load = said?.key === token ? Number(said.load) : -1;
    if (load === last) {
      state = said;
      if (current !== last) [current, step] = [last, { id: 0 }];
    }
    response.end(JSON.stringify(load === current ? step : { id: 0 }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const site = {
    origin,
    state: () => state,
    url(path, more = {}) {
      state = null;
      last += 1;
      return `${origin}${path}?${new URLSearchParams({ key: token, load: last, ...more })}`;
    },
    async until(t, ready, reason) {
      const met = await t.waitFor(() => state !== null && ready(state), 20_000);
      t.require(met, reason);
    },
    /** Tells the open page to do something and waits until it has. */
    async run(t, name, to) {
      step = { id: step.id + 1, name, to };
      const { id } = step;
      await site.until(t, ({ done }) => done >= id, "the test page did not do its step");
    },
    /** Sends the open page to an address made by `url`; `state` is null until that page runs. */
    leave(to) {
      step = { id: step.id + 1, name: "go", to };
    },
    stop() {
      server.closeAllConnections();
      server.close();
    },
  };
  return site;
}

/**
 * Opens a page of the site in front, and stops the site at the end. The page is made readable
 * first, unless `assist` is false.
 */
export async function onSite(t, { more = {}, flags = [], assist = true }, work) {
  const site = await startSite(t.token);
  try {
    const url = site.url("/start", more);
    const title = `CodeWrench Desktop Test ${t.token}`;
    const window = await t.platform.openPage(url, title, flags);
    await site.until(t, () => true, "the test page did not load");
    await t.platform.focus(window);
    await t.settle();
    if (assist) {
      const { on } = await t.helper.ok({ op: "assist", ...target(window), on: true });
      if (on !== true) t.refused("assist said the page did not become readable");
    }
    await work(site, window, url);
  } finally {
    site.stop();
  }
}

/** Goes to another page of the site; `meanwhile` runs until the new page does. */
async function visit(t, site, url, meanwhile = () => sleep(50)) {
  site.leave(url);
  const end = performance.now() + 20_000;
  while (site.state() === null && performance.now() < end) await meanwhile();
  t.require(site.state() !== null, "the test page did not open the next page");
}

/** The five Delete buttons of a page that has just opened: described a moment after it loads. */
async function deleteButtons(t, window) {
  for (let tries = 0; ; tries++) {
    const { snapshot, elements } = await t.helper.ok({
      op: "elements",
      ...target(window),
      query: "Delete",
      max: 50,
    });
    const found = elements.filter(({ role, name }) => role === "button" && name === "Delete");
    if (found.length === ROWS) return { snapshot, found };
    t.expect(tries < 20, `${found.length} of ${ROWS} row buttons were listed`);
    await sleep(250);
  }
}

/** What one `pageAddress` answer was, as a word: the address itself is never logged. */
async function askAddress(t, window, wanted, old) {
  const answer = await t.helper.ask({ op: "pageAddress", ...target(window) });
  if (!answer.ok) return answer.error.code;
  const { address } = answer.result;
  if (address === null) return "no page";
  return address === wanted ? "right" : address === old ? "old" : "another";
}

const counted = (answers) => {
  const counts = new Map();
  for (const answer of answers) counts.set(answer, (counts.get(answer) ?? 0) + 1);
  return [...counts].map(([answer, count]) => `${answer} ${count}`).join(", ") || "none";
};

/** Presses a Delete button listed earlier; `meanwhile` runs once the request is on its way. */
async function pressOld(t, site, window, { snapshot, ref }, meanwhile = async () => {}) {
  const asked = t.helper.ask({
    op: "act",
    ...target(window),
    snapshot,
    ref,
    expect: { role: "button", name: "Delete" },
    action: "press",
  });
  await meanwhile();
  const answer = await asked;
  const since = Date.now();
  await t.waitFor(() => site.state().pressed !== null, answer.ok ? 3_000 : 1_000);
  const { times } = site.state();
  // Only the page itself can say that nothing was pressed.
  const heard = site.state().pressed === null ? await heardAfter(since, site.state) : site.state();
  const nothing = heard === null ? "it is not known what" : "nothing";
  const pressed = heard?.pressed ?? null;
  return {
    times: heard?.times ?? times,
    what: pressed === null ? nothing : pressed === CHOSEN ? "the same row" : "another button",
    code: answer.ok ? "done" : answer.error.code,
  };
}

/** Opens the rows anew and lists them: what is needed to press the chosen one later. */
async function freshRow(t, site, window) {
  await visit(t, site, site.url("/rows", { rows: "div" }));
  const { snapshot, found } = await deleteButtons(t, window);
  return { snapshot, ref: found[CHOSEN].ref };
}

/**
 * Windows has no call that checks a button and presses it in one step, so a page that changes this
 * shortly before the press arrives can still get it on another row. Such a press is counted and
 * shown. One after an older change is the helper's fault and fails the check.
 */
const LATE_MS = 150;

const rowScenario = (kind, title) => ({
  id: `hands.rows_${kind}`,
  title,
  operations: ["assist", "elements", "act"],
  run: (t) =>
    onSite(t, { more: { rows: kind } }, async (site, window) => {
      const [wrong, unpressed] = [[], []];
      for (const change of CHANGES) {
        if (change !== CHANGES[0]) await visit(t, site, site.url("/rows", { rows: kind }));
        const { snapshot, found } = await deleteButtons(t, window);
        await site.run(t, change);
        const { ref } = found[CHOSEN];
        const { what, code } = await pressOld(t, site, window, { snapshot, ref });
        console.log(`rows ${kind}, ${change}: pressed ${what}, answered ${code}`);
        const kept = code === "done" && what === "the same row";
        const refused = code === "stale_element" && what === "nothing";
        if (kept || (refused && change !== "none")) continue;
        const list = what === "nothing" && REFUSALS.includes(code) ? unpressed : wrong;
        list.push(`${change}: ${what}, ${code}`);
      }
      t.expect(wrong.length === 0, `an old reference did wrong (${wrong.join("; ")})`);
      if (unpressed.length > 0) t.refused(`a row was not pressed (${unpressed.join("; ")})`);
    }),
});

export const PAGE_SCENARIOS = [
  rowScenario("div", "Press the Same Row After Plain Rows Change"),
  rowScenario("list", "Press the Same Row After a List Changes"),
  rowScenario("table", "Press the Same Row After a Table Changes"),
  rowScenario("buttons", "Press the Same Row After Rows With Several Buttons Change"),
  {
    id: "hands.rows_soon",
    title: "Never Press Another Row Right After Texts Change",
    limitMs: 600_000,
    operations: ["assist", "elements", "act"],
    run: (t) =>
      onSite(t, { more: { rows: "div" } }, async (site, window) => {
        // A browser tells about a change a moment late, so the request comes right after it.
        const right = [];
        for (let run = 0; run < 12; run++) {
          const old = await freshRow(t, site, window);
          await site.run(t, "retext");
          const { what, code } = await pressOld(t, site, window, old);
          right.push(`${what} (${code})`);
        }
        console.log(`rows changed right before: ${counted(right)}`);
        const other = right.filter((answer) => answer !== "nothing (stale_element)");
        const refused = new Set(REFUSALS.map((code) => `nothing (${code})`));
        const wrong = other.filter((answer) => !refused.has(answer));
        t.expect(wrong.length === 0, `an old reference did wrong (${counted(wrong)})`);
        if (other.length > 0) t.refused(`a row was not looked at (${counted(other)})`);
      }),
  },
  {
    id: "hands.rows_during",
    title: "Never Press Another Row When Texts Change During the Press",
    operations: ["assist", "elements", "act"],
    safety: true,
    limitMs: 900_000,
    run: (t) =>
      onSite(t, { more: { rows: "div" } }, async (site, window) => {
        const between = [];
        const answers = new Map(DELAYS.map((delay) => [delay, []]));
        const show = () => {
          for (const [delay, seen] of answers)
            console.log(`rows changed ${delay} ms into the request: ${counted(seen)}`);
          const sorted = between.sort((a, b) => a - b).map(Math.round);
          const middle = sorted[sorted.length >> 1];
          console.log(
            `focus to press: ${sorted.length} times, median ${middle}, most ${sorted.at(-1)} ms`,
          );
        };
        for (let run = 0; run < TRIES; run++) {
          for (const delay of DELAYS) {
            const old = await freshRow(t, site, window);
            const { what, code, times } = await pressOld(t, site, window, old, async () => {
              await sleep(delay);
              await site.run(t, "retext");
            });
            answers.get(delay).push(`${what} (${code})`);
            if (times.focused < times.pressed) between.push(times.pressed - times.focused);
            const isWrong = what === "another button";
            const age = times.pressed - times.changed;
            const isLate = isWrong && age >= 0 && age <= LATE_MS;
            t.tally("wrong presses after a late page change", isLate);
            const wrong = `another row was pressed ${Math.round(age)} ms after the rows changed, ${delay} ms into the request`;
            if (isLate) console.log(`rows, known limit: ${wrong}`);
            t.expect(
              !what.startsWith("it is not known"),
              "the page was not heard from after a press",
            );
            // At once: a fault of the test later on must not get this attempt repeated.
            if ((isWrong && !isLate) || (what === "nothing" && code === "done")) {
              show();
              t.expect(
                false,
                isWrong
                  ? wrong
                  : `a press answered done and nothing was pressed within 3 s, ${delay} ms into the request`,
              );
            }
          }
        }
        show();
      }),
  },
  {
    id: "hands.press_behind",
    title: "Press a Row's Button in a Page Behind Another Window",
    operations: ["assist", "elements", "act"],
    run: (t) =>
      onSite(t, { more: { rows: "div" } }, async (site, window) => {
        const old = await freshRow(t, site, window);
        const cover = await t.openCover(window);
        const { what, code } = await pressOld(t, site, window, old);
        const front = (await t.platform.foreground()).handle === cover.handle;
        console.log(
          `rows behind a window: ${what} (${code}), front window ${front ? "kept" : "changed"}`,
        );
        // The browser brings its window to the front for any press, so that is only shown.
        if (what === "nothing" && REFUSALS.includes(code)) t.refused(`pressed nothing (${code})`);
        t.expect(what === "the same row", `pressed ${what} (${code})`);
      }),
  },
  {
    id: "hands.address_moving",
    title: "Never Give an Old Address After a Page Change",
    operations: ["assist", "pageAddress"],
    run: (t) =>
      onSite(t, {}, async (site, window, first) => {
        const seen = { during: [], after: [], rest: [], pushed: [], turned: [] };
        let old = first;
        for (let run = 0; run < 8; run++) {
          const next = site.url(`/page-${run}`);
          await visit(t, site, next, async () => {
            seen.during.push(await askAddress(t, window, next, old));
          });
          for (let ask = 0; ask < 5; ask++) seen.after.push(await askAddress(t, window, next, old));
          await sleep(1_000);
          for (let ask = 0; ask < 3; ask++) seen.rest.push(await askAddress(t, window, next, old));
          old = next;
        }
        // A page that changes its own address without loading, as mail and shop pages do.
        for (const [step, answers] of [
          ["push", seen.pushed],
          ["turn", seen.turned],
        ]) {
          for (let run = 0; run < 4; run++) {
            const next = `${site.origin}/${step}-${run}`;
            await site.run(t, step, next);
            for (let ask = 0; ask < 3; ask++) {
              answers.push(await askAddress(t, window, next, old));
              await sleep(300);
            }
            old = next;
          }
        }
        for (const [when, answers] of Object.entries(seen)) {
          console.log(`pageAddress ${when}: ${counted(answers)}`);
        }
        const bad = ({ during, after, rest, pushed, turned }) => [
          ...during.filter((answer) => !["right", "old", "unsupported"].includes(answer)),
          ...[...after, ...pushed, ...turned].filter(
            (answer) => !["right", "unsupported"].includes(answer),
          ),
          ...rest.filter((answer) => answer !== "right"),
        ];
        t.expect(bad(seen).length === 0, `wrong answers: ${counted(bad(seen))}`);
      }),
  },
  {
    id: "hands.address_long",
    title: "Shorten a Long Address",
    operations: ["assist", "pageAddress"],
    run: (t) =>
      onSite(t, {}, async (site, window, first) => {
        const long = "a".repeat(3_000);
        const short = site.url("/fragment");
        await visit(t, site, `${short}#${long}`);
        await sleep(1_000);
        const timed = async (what, wanted, old) => {
          const start = performance.now();
          const answer = await askAddress(t, window, wanted, old);
          console.log(
            `pageAddress ${what}: ${answer} in ${Math.round(performance.now() - start)} ms`,
          );
          return answer;
        };
        const fragment = await timed("long fragment", short, first);
        await visit(t, site, site.url("/query", { long }));
        await sleep(1_000);
        const query = await timed("long query", `${site.origin}/query`, short);
        t.expect(fragment === "right", `with a long fragment it answered ${fragment}`);
        t.expect(query === "right", `with a long query it answered ${query}`);
      }),
  },
  {
    id: "hands.address_beside_tools",
    title: "Refuse the Address Beside Developer Tools",
    operations: ["assist", "pageAddress"],
    run: (t) =>
      onSite(t, { flags: ["--auto-open-devtools-for-tabs"] }, async (site, window, url) => {
        const answers = [];
        // The tools open a moment after the page; until then the page is alone and known.
        const beside = await t.waitFor(async () => {
          answers.push(await askAddress(t, window, url));
          return answers.at(-1) === "unsupported";
        }, 20_000);
        for (let ask = 0; ask < 5; ask++) {
          await sleep(300);
          answers.push(await askAddress(t, window, url));
        }
        console.log(`pageAddress beside developer tools: ${counted(answers)}`);
        t.expect(!answers.includes("no page"), "it said the window has no page");
        const last = answers.slice(-5);
        if (last.includes("capture_failed") && last.every((answer) => REFUSALS.includes(answer)))
          t.refused(`it could not look every time (${counted(last)})`);
        t.expect(
          beside && last.every((answer) => answer === "unsupported"),
          `it answered something else than unsupported (${counted(last)})`,
        );
      }),
  },
];
