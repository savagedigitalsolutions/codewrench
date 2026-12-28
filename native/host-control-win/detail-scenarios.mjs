// The details a listing can carry (`menuMode`, `accessKey`, `linkScheme`) and the holders of what
// is on a page, on a real Windows desktop. What is true is always learned without the helper: from
// the test's own window, its own page, or the oracle. Log lines hold counts, roles, schemes and
// access keys of the test's own things only.
import { list, timeListings } from "./hands-scenarios.mjs";
import { onSite } from "./page-scenarios.mjs";

/** No address may be anywhere in an answer: the links lead to these. */
const LED_TO = ["example.com", "example.org"];

/** Lists until the page's links are there: a page is described a moment after it loads. */
async function listPage(t, window, options = {}) {
  let answer;
  const ready = await t.waitFor(async () => {
    answer = await list(t, window, options);
    return answer.elements.some(({ role }) => role === "link");
  }, 10_000);
  t.expect(ready, "no link of the page was listed");
  return answer;
}

/** The one element of a role and name. The text in a link is listed too, by the same name. */
const only = (t, elements, role, name) => {
  const found = elements.filter((element) => element.role === role && element.name === name);
  t.expect(found.length === 1, `${found.length} elements were listed for one of the page's own`);
  return found[0];
};

/** An element's holders as listed, nearest first. */
function holdersOf(elements, element) {
  const known = new Map(elements.map((each) => [each.ref, each]));
  const holders = [];
  for (let at = known.get(element.parent); at; at = known.get(at.parent)) holders.push(at);
  return holders;
}

/** What `menuMode` says while Windows really is, or is not, in the window's menu. */
async function menuModes(t, window, inMenu) {
  const met = await t.waitFor(async () => (await t.platform.isInMenu(window)) === inMenu, 5_000);
  t.require(met, `the test window's menu did not ${inMenu ? "open" : "close"}`);
  const answer = await list(t, window);
  t.require(
    (await t.platform.isInMenu(window)) === inMenu,
    "the test window's menu changed while it was listed",
  );
  t.expect(!("keyTips" in answer), "it said something about key tips, which it cannot know");
  return answer.menuMode;
}

export const DETAIL_SCENARIOS = [
  {
    id: "hands.menu_mode",
    title: "Say When a Menu Is Open",
    operations: ["elements"],
    async run(t) {
      const window = await t.platform.openTestWindow(t.token);
      await t.platform.focus(window);
      const said = { closed: await menuModes(t, window, false) };
      await t.platform.openMenu(window, "f");
      said.open = await menuModes(t, window, true);
      await t.platform.leaveMenu(window);
      said.closedAgain = await menuModes(t, window, false);
      // As after a press of Alt alone: nothing is open, but a letter still goes to the menu bar.
      await t.platform.openMenu(window);
      said.bar = await menuModes(t, window, true);
      await t.platform.leaveMenu(window);
      console.log(`menuMode: ${JSON.stringify(said)}`);
      t.expect(said.closed === false && said.closedAgain === false, "a closed menu was not false");
      t.expect(said.open === true, "an open menu was not true");
      t.expect(said.bar === true, "a menu bar in use was not true");
    },
  },
  {
    id: "hands.menu_drawn",
    title: "List a Menu the App Draws Itself",
    operations: ["elements"],
    async run(t) {
      const { window } = await t.openEditor("sample");
      const items = ({ elements }) => elements.filter(({ role }) => role === "menu_item").length;
      const before = await list(t, window);
      const key = (name, modifiers) =>
        t.helper.ok({ op: "input", event: { type: "key", key: name, modifiers, action: "press" } });
      await key("f", ["alt"]);
      let after;
      const shown = await t.waitFor(async () => {
        after = await list(t, window);
        return items(after) > items(before);
      }, 5_000);
      await key("escape", []);
      console.log(
        `the editor's own menu: ${items(before)} menu items closed, ${items(after)} open; menuMode ${before.menuMode} closed, ${after.menuMode} open`,
      );
      t.expect(shown, "the open menu's items were not listed");
    },
  },
  {
    id: "hands.access_keys",
    title: "Give the Access Keys of a Message Box",
    operations: ["elements"],
    async run(t) {
      const box = await t.platform.openTestWindow(t.token, true);
      await t.platform.focus(box);
      const { elements } = await list(t, box);
      const buttons = elements.filter(({ role }) => role === "button");
      const keys = buttons.map(({ name, accessKey }) => `${name}: ${accessKey ?? "none"}`);
      console.log(`access keys: ${keys.join(", ")}`);
      for (const [name, letter] of [
        ["Yes", "y"],
        ["No", "n"],
      ]) {
        const { accessKey } = only(t, buttons, "button", name);
        t.expect(accessKey === `Alt+${letter}`, `${name} came with another access key, or none`);
      }
      // Windows draws no letter under this one.
      t.expect(
        !("accessKey" in only(t, buttons, "button", "Cancel")),
        "Cancel came with an access key",
      );
    },
  },
  {
    id: "hands.link_schemes",
    title: "Say What Kind of Address a Link Has",
    operations: ["assist", "elements", "element"],
    run: (t) =>
      onSite(t, { more: { links: "few" } }, async (site, window) => {
        const { snapshot, elements } = await listPage(t, window);
        const links = elements.filter(({ role }) => role === "link");
        const said = (name) =>
          links
            .filter((link) => link.name === name)
            .map(({ linkScheme }) => linkScheme ?? "none")
            .join(" and ");
        const names = [
          "Our Work",
          "Write to Us",
          "Next Page",
          "Open in Slack",
          "Contact",
          "Inside",
        ];
        console.log(`links: ${names.map((name) => `${name}: ${said(name)}`).join(", ")}`);
        const wanted = ["https", "mailto", "http", "slack", "https and mailto", "mailto"];
        names.forEach((name, at) =>
          t.expect(said(name) === wanted[at], `a link was not ${wanted[at]} but ${said(name)}`),
        );
        // Its role is the button's, so there is no link to say anything about.
        only(t, elements, "button", "Drawn as a Button");
        t.expect(
          elements.every(({ role, linkScheme }) => role === "link" || linkScheme === undefined),
          "something other than a link came with a scheme",
        );
        const { ref } = only(t, links, "link", "Write to Us");
        const at = { pid: window.pid, appId: window.appId, snapshot, ref };
        const alone = await t.helper.ok({ op: "element", ...at });
        t.expect(alone.linkScheme === "mailto", "read alone, the link was not mailto");
        const answers = JSON.stringify([elements, alone]);
        if (LED_TO.some((address) => answers.includes(address)))
          t.leaked("part of a link's address was in an answer");
      }),
  },
  {
    id: "hands.page_holders",
    title: "List the Page and Everything That Holds a Link",
    operations: ["assist", "elements"],
    run: (t) =>
      onSite(t, { more: { links: "few" } }, async (site, window) => {
        const { elements, truncated } = await listPage(t, window);
        t.expect(!truncated, "a small page was listed only in part");
        const link = only(t, elements, "link", "Our Work");
        const holders = holdersOf(elements, link);
        const roles = holders.map(({ role }) => role);
        const real = await t.platform.holdersOf(window, link.name);
        // Windows counts the shadow around a window as well, the helper only what is seen of it.
        const frame = elements[0].bounds;
        const inside = (rect) => {
          const [x, y] = [Math.max(rect.x, frame.x), Math.max(rect.y, frame.y)];
          const right = Math.min(rect.x + rect.width, frame.x + frame.width);
          const bottom = Math.min(rect.y + rect.height, frame.y + frame.height);
          return [x, y, right - x, bottom - y].join();
        };
        const isListed = (holder) =>
          holders.some(({ bounds }) => inside(bounds) === inside(holder));
        const named = real.filter((holder) => holder.named);
        console.log(
          `holders listed: ${roles.join(" < ")}; Windows has ${real.length}, ${named.length} with a name: ${real.map(({ type, named: has }) => `${type}${has ? "" : " (no name)"}`).join(" < ")}`,
        );
        t.expect(roles.includes("web_area"), "the page is not among the link's holders");
        t.expect(roles.at(-1) === "window", "the holders do not end at the window");
        t.expect(holders.at(-1) === elements[0], "the holders end at something else in the list");
        const missing = named.filter((holder) => !isListed(holder)).map(({ type }) => type);
        t.expect(missing.length === 0, `not listed, though it has a name: ${missing.join(", ")}`);
        // Everything else listed must lead up to the same window.
        const loose = elements
          .slice(1)
          .filter((each) => holdersOf(elements, each).at(-1) !== elements[0]);
        t.expect(loose.length === 0, `${loose.length} elements do not lead up to the window`);

        // Room for the link and little else, and a search that only the link answers.
        const cut = await list(t, window, { max: 5 });
        const found = await list(t, window, { query: link.name });
        for (const [how, answer] of [
          ["cut to 5", cut],
          ["searched", found],
        ])
          console.log(
            `${how}: ${answer.elements.map(({ role }) => role).join(", ")}; truncated ${answer.truncated}; page listed ${answer.elements.some(({ role }) => role === "web_area")}`,
          );
        t.expect(cut.truncated && cut.elements.length === 5, "a cut listing did not say so");
      }),
  },
  ...[
    { id: "hands.time_full_page", title: "List a Full Page in Good Time", links: "many" },
    { id: "hands.time_long_page", title: "List a Very Long Page in Good Time", links: "thousands" },
  ].map(({ id, title, links }) => ({
    id,
    title,
    operations: ["assist", "elements", "element"],
    run: (t) =>
      onSite(t, { more: { links } }, async (site, window) => {
        await listPage(t, window);
        await timeListings(t, window, `a page with ${links} of links`);
        const { snapshot, elements } = await list(t, window);
        const found = elements.filter(
          (each) => each.role === "link" && each.name.startsWith("Entry "),
        );
        const known = found.filter(({ linkScheme }) => linkScheme === "https");
        console.log(
          `${known.length} of the ${found.length} links of the page came with their scheme`,
        );
        // The browser's own links are listed as well, and theirs is not a page's address.
        const others = elements.filter((each) => each.role === "link" && !found.includes(each));
        for (const other of others) {
          const at = { pid: window.pid, appId: window.appId, snapshot, ref: other.ref };
          const alone = await t.helper.ok({ op: "element", ...at });
          const holders = holdersOf(elements, other).map(({ role }) => role);
          const said = [other, alone].map(({ linkScheme }) => linkScheme ?? "none");
          console.log(
            `one other link, held by ${holders.join(" < ")}; scheme listed ${said[0]}, read alone ${said[1]}`,
          );
          t.expect(
            holders.includes("web_area") || said.every((scheme) => scheme === "none"),
            "a link outside the page came with a scheme",
          );
        }
        t.expect(known.length === found.length, "a link of a page came without its scheme");
      }),
  })),
];
