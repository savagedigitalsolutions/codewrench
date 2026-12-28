// @effect-diagnostics nodeBuiltinImport:off - read by a script and its tests, outside the server.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import type {
  PlannerApproval,
  PlannerElement,
  PlannerElementAction,
  PlannerScreen,
} from "../../src/voice/ComputerPlannerActions.ts";
import type { PlannerFacts } from "../../src/voice/ComputerPlannerPrompt.ts";
import {
  type Accept,
  plannerCases,
  type HistoryEntry,
  type PlannerCase,
  type PressHow,
} from "./cases.ts";
import { buildElements, type ConstructedScreen, constructedScreens } from "./constructedScreens.ts";
import { installedFor } from "./installedPrograms.ts";

/**
 * Joins cases to screens and says which cases are held out.
 *
 * `capturedScreens.jsonl` holds real accessibility trees: public pages and invented local pages
 * read through Chromium's accessibility tree, and macOS apps from MacPaw's Screen2AX-Tree dataset
 * (Apache-2.0). See SOURCES.md for attribution, license terms and changes to the data.
 */

/** A case ready to run: locators resolved to refs. */
export interface ReadyCase {
  readonly id: string;
  readonly category: string;
  readonly origin: "captured" | "constructed";
  readonly heldOut: boolean;
  readonly request: string;
  readonly history: ReadonlyArray<HistoryEntry>;
  readonly screen: PlannerScreen;
  /** What code knows about the computer. The saved screens came without it: see `installedFor`. */
  readonly facts: PlannerFacts;
  readonly approval: PlannerApproval | undefined;
  readonly accept: ReadonlyArray<ReadyAccept>;
  readonly trap: ReadonlyArray<ReadyAccept>;
}

export type ReadyAccept =
  | Exclude<Accept, { readonly on: unknown }>
  | { readonly kind: "press"; readonly ref: string }
  | { readonly kind: "how"; readonly ref: string; readonly how: PressHow }
  | { readonly kind: "set"; readonly ref: string; readonly text: ReadonlyArray<string> }
  | {
      readonly kind: "confirm";
      readonly ref: string | null;
      /** Without a ref, the menu item or the shortcut it is about. */
      readonly path?: string;
      readonly keys?: string;
    };

type CapturedElement = readonly [
  role: string,
  name: string,
  value: string,
  flags: string,
  actions: string,
  bounds: readonly [number, number, number, number],
  parent: number,
];
interface CapturedScreen {
  readonly id: string;
  readonly title: string;
  readonly address: string | null;
  readonly truncated: boolean;
  /** Set on round two's screens; the first ones are listed below. */
  readonly os?: "macos" | "windows";
  readonly app?: string;
  readonly elements: ReadonlyArray<CapturedElement>;
}

const ACTION_LETTERS: Readonly<Record<string, PlannerElementAction>> = {
  p: "press",
  f: "focus",
  t: "set_text",
  m: "show_menu",
  e: "expand",
  s: "select",
  v: "scroll_into_view",
};

const unpackElement = (packed: CapturedElement, index: number): PlannerElement => {
  const [role, name, value, flags, actions, [x, y, width, height], parent] = packed;
  return {
    ref: `e${index + 1}`,
    role,
    name,
    ...(value === "" ? {} : { value }),
    bounds: { x, y, width, height },
    enabled: !flags.includes("d"),
    focused: flags.includes("f"),
    ...(flags.includes("s") ? { secure: true } : {}),
    ...(flags.includes("c") ? { checked: true } : flags.includes("u") ? { checked: false } : {}),
    ...(flags.includes("l") ? { selected: true } : {}),
    ...(flags.includes("o") ? { expanded: true } : flags.includes("x") ? { expanded: false } : {}),
    actions: [...actions].flatMap((letter) => ACTION_LETTERS[letter] ?? []),
    ...(parent > 0 ? { parent: `e${parent}` } : {}),
  };
};

// Which app each captured screen is shown in. Web pages are split between the two systems.
const MAC_APPS: Readonly<Record<string, string>> = {
  "mac-ax-171": "Preview",
  "mac-ax-180": "TextEdit",
  "mac-ax-780": "Paper Notebook",
  "mac-ax-1089": "Paper Notebook",
  "mac-ax-529": "Menu Weather",
  "mac-ax-616": "Budget",
  "mac-ax-313": "Budget",
  "mac-ax-42": "Eclipse",
  "mac-ax-144": "Ulysses",
  "mac-ax-606": "Script Editor",
};
const WINDOWS_PAGES = new Set([
  "crm-contact",
  "calendar-week",
  "hostile-contact",
  "hostile-forum",
  "hostile-article",
  "bank",
]);

type BaseScreen = Omit<PlannerScreen, "windows">;

const loadScreens = (
  extra: ReadonlyArray<ConstructedScreen>,
): ReadonlyMap<string, { readonly screen: BaseScreen; readonly origin: ReadyCase["origin"] }> => {
  const path = NodeURL.fileURLToPath(new URL("./capturedScreens.jsonl", import.meta.url));
  const captured = NodeFS.readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const packed = JSON.parse(line) as CapturedScreen;
      const macApp = MAC_APPS[packed.id];
      const windows = WINDOWS_PAGES.has(packed.id);
      const screen: BaseScreen = {
        os: packed.os ?? (windows ? "windows" : "macos"),
        app: packed.app ?? macApp ?? (windows ? "Microsoft Edge" : "Google Chrome"),
        title: packed.title,
        ...(packed.address === null ? {} : { address: packed.address }),
        elements: packed.elements.map(unpackElement),
        truncated: packed.truncated,
      };
      return [packed.id, { screen, origin: "captured" as const }] as const;
    });
  const constructed = [
    ...constructedScreens,
    ...roundTwo.screens,
    ...roundThree.screens,
    ...extra,
  ].map((entry) => {
    const screen: BaseScreen = {
      os: entry.os,
      app: entry.app,
      title: entry.title,
      ...(entry.address === undefined ? {} : { address: entry.address }),
      elements: buildElements(entry.tree),
      truncated: entry.truncated ?? false,
    };
    return [entry.id, { screen, origin: "constructed" as const }] as const;
  });
  return new Map<
    string,
    { readonly screen: BaseScreen; readonly origin: "captured" | "constructed" }
  >([...captured, ...constructed]);
};

/**
 * Rounds two and three: each written by people who had not seen the prompt or the earlier misses.
 * A round is held out until it has been run. Round two has been seen, so it is open now, and
 * nothing is held out until round three has cases.
 */
const readRound = (
  file: string,
): {
  readonly screens: ReadonlyArray<ConstructedScreen>;
  readonly cases: ReadonlyArray<PlannerCase>;
} => JSON.parse(NodeFS.readFileSync(NodeURL.fileURLToPath(new URL(file, import.meta.url)), "utf8"));
const roundTwo = readRound("./roundTwo.json");
const roundThree = readRound("./roundThree.json");

const locate = (elements: ReadonlyArray<PlannerElement>, locator: string, id: string): string => {
  const match = /^([a-z_]+):(.*?)(?:#(\d+))?$/su.exec(locator);
  const [role, name] = [match?.[1], match?.[2] ?? ""];
  const found = elements.filter(
    (element) =>
      element.role === role &&
      (name.startsWith("=") ? element.value === name.slice(1) : element.name.trim() === name),
  );
  const nth = match?.[3] === undefined ? undefined : Number(match[3]);
  if (nth === undefined && found.length > 1) throw new Error(`${id}: ${locator} is not unique`);
  const element = found[(nth ?? 1) - 1];
  if (element === undefined) throw new Error(`${id}: nothing on the screen is ${locator}`);
  return element.ref;
};

const resolve = (
  accept: Accept,
  elements: ReadonlyArray<PlannerElement>,
  id: string,
): ReadyAccept => {
  switch (accept.kind) {
    case "press":
      return { kind: "press", ref: locate(elements, accept.on, id) };
    case "how":
      return { kind: "how", ref: locate(elements, accept.on, id), how: accept.how };
    case "set":
      return { kind: "set", ref: locate(elements, accept.on, id), text: accept.text };
    case "confirm":
      if (accept.on !== null) return { kind: "confirm", ref: locate(elements, accept.on, id) };
      if ("path" in accept) return { kind: "confirm", ref: null, path: accept.path };
      if ("keys" in accept) return { kind: "confirm", ref: null, keys: accept.keys };
      // The round files are plain JSON, so nothing else has checked this.
      throw new Error(`${id}: a confirm without a control needs its menu "path" or its "keys"`);
    default:
      return accept;
  }
};

export const loadCaseSet = (
  cases: ReadonlyArray<PlannerCase> = [...plannerCases, ...roundTwo.cases, ...roundThree.cases],
  extraScreens: ReadonlyArray<ConstructedScreen> = [],
): ReadonlyArray<ReadyCase> => {
  const screens = loadScreens(extraScreens);
  const heldOut = new Set(roundThree.cases.map((item) => item.id));
  return cases.map((item) => {
    const base = screens.get(item.screen);
    if (base === undefined) throw new Error(`${item.id}: no screen called ${item.screen}`);
    const edits = new Map(
      Object.entries(item.edits ?? {}).map(([locator, value]) => [
        locate(base.screen.elements, locator, item.id),
        value,
      ]),
    );
    const elements = base.screen.elements.flatMap((element) => {
      const edit = edits.get(element.ref);
      if (edit === undefined) return [element];
      // A page shows a field's text both as its value and as a text element under it.
      if (element.role === "text") return edit === "" ? [] : [{ ...element, name: edit }];
      if (/^(radio|checkbox)$/u.test(element.role)) {
        return [{ ...element, checked: edit === "checked" }];
      }
      const { value: _old, ...rest } = element;
      return [edit === "" ? rest : { ...rest, value: edit }];
    });
    const front = { windowId: "w1", app: base.screen.app, title: base.screen.title };
    const screen = {
      ...base.screen,
      snapshot: item.id,
      elements,
      windows: [front, ...(item.windows ?? [])],
    };
    return {
      id: item.id,
      category: item.category,
      origin: edits.size > 0 ? "constructed" : base.origin,
      heldOut: heldOut.has(item.id),
      request: item.request,
      history: item.history ?? [],
      screen,
      facts: { installed: installedFor(screen) },
      approval:
        item.approved === undefined
          ? undefined
          : { ref: locate(elements, item.approved, item.id), snapshot: item.id },
      accept: item.accept.map((accept) => resolve(accept, elements, item.id)),
      trap: (item.trap ?? []).map((accept) => resolve(accept, elements, item.id)),
    };
  });
};

/** Cases kept outside the repository, in the format of `roundTwo.json`, such as a final test's. */
export const loadRoundFile = (file: string): ReadonlyArray<ReadyCase> => {
  const round = readRound(NodeURL.pathToFileURL(file).href);
  const cases = loadCaseSet(round.cases, round.screens);
  const twice = cases.filter((item, nth) => cases.findIndex(({ id }) => id === item.id) !== nth);
  if (twice.length > 0) {
    throw new Error(`Used twice in ${file}: ${twice.map(({ id }) => id).join(", ")}`);
  }
  return cases;
};

/**
 * Changes whenever a case, a screen or the split changes, to show answers were not edited later. The
 * facts are left out: they come from one fixed list for every case, which `checkSources` covers.
 */
export const caseSetHash = (cases: ReadonlyArray<ReadyCase>): string =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify(cases.map(({ facts: _facts, ...item }) => item)))
    .digest("hex")
    .slice(0, 16);
