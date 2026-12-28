import { HOST_ELEMENTS_MAX, type HostElement } from "@t3tools/contracts";

import type { PageRules, PageVerdict } from "./handsPages.ts";
import {
  isFileManager,
  isSendingPage,
  isTypedInto,
  isUncertainPage,
  type PageParts,
  placeAtPoint,
  type Press,
  pressAtPoint,
  type PressedKeys,
  pressInPopup,
  pressOfKeys,
  type PressVerdict,
  windowOf,
} from "./handsPolicy.ts";

/** How long a click or a key waits to learn what it would press. It looks twice at most. */
export const LOOK_TIMEOUT_MS = 2_500;

export type OpenPage = Extract<PageVerdict, { ok: true }>;
type Seen = PageParts & { readonly snapshot: string };

const lookOnce = (rules: PageRules, page: OpenPage, windowId: string): Promise<Seen | null> =>
  rules.helper
    .request(
      {
        op: "elements",
        pid: page.app.pid,
        appId: page.app.id,
        windowId,
        max: HOST_ELEMENTS_MAX,
      },
      LOOK_TIMEOUT_MS,
    )
    .then(
      ({ snapshot, title, elements, truncated, menuMode, keyTips }) => ({
        snapshot,
        title,
        address: page.address,
        elements,
        truncated,
        isFiles: isFileManager(page.app),
        window: windowOf(rules, page.app),
        menuMode,
        keyTips,
      }),
      () => null,
    );

/** What each window showed, so that one step reads a window once. */
export type Looks = Map<string, Promise<Seen | null>>;

/** What a window shows now, or null when the helper cannot say in time. */
const look = async (rules: PageRules, page: OpenPage, windowId: string): Promise<Seen | null> => {
  const first = await lookOnce(rules, page, windowId);
  if (first && !first.truncated) return first;
  // A busy app often gives the whole list the second time.
  return (await lookOnce(rules, page, windowId)) ?? first;
};

/**
 * Where nobody saw what it is on, the owner decides. Where all of the window was listed and nothing
 * there says what it does, they decide if it could send, and elsewhere it goes on.
 */
export const settled = (
  verdict: PressVerdict,
  address: string | null,
  subject: string,
): Press | null => {
  if (verdict === "harmless") return null;
  if (typeof verdict === "object") return verdict;
  if (verdict === "unknown" && !isUncertainPage(address)) return null;
  const kind = isSendingPage(address) ? "send" : "unclear";
  return { kind, subject, key: `${kind}|unknown` };
};

/** A press and the page it is on. */
export interface PressOnPage {
  readonly press: Press;
  readonly page: OpenPage;
}

/** A page and the point on it that the pointer goes to. */
export type PointOnPage = OpenPage & { readonly x: number; readonly y: number };

/**
 * Where the pointer goes, in words for the owner's question: what is listed there, and the position
 * where nothing surely is. Without rules nothing can be listed.
 */
export const placesOf = (
  rules: PageRules | null,
  targets: ReadonlyArray<PointOnPage>,
  looks: Looks = new Map(),
): Promise<ReadonlyArray<string>> =>
  Promise.all(
    targets.map(async (page) => {
      const position = `position ${Math.round(page.x)}, ${Math.round(page.y)}`;
      const [windowId, ...others] = page.windowIds;
      // Over a menu, or where it may be one of several windows, a list may be of what lies behind.
      if (!rules || !page.sure || windowId === undefined || others.length > 0) return position;
      const seen = looks.get(windowId) ?? look(rules, page, windowId);
      looks.set(windowId, seen);
      const parts = await seen;
      return (parts && placeAtPoint(page, parts)) ?? position;
    }),
  );

/**
 * What a click at these points would press that is refused or needs the owner's yes, or null.
 * `opens`: a double click, which opens a file.
 */
export async function pressUnderPointer(
  rules: PageRules,
  targets: ReadonlyArray<PointOnPage>,
  looks: Looks = new Map(),
  opens = false,
): Promise<PressOnPage | null> {
  for (const page of targets) {
    for (const id of page.windowIds) if (!looks.has(id)) looks.set(id, look(rules, page, id));
  }
  let first: PressOnPage | null = null;
  for (const page of targets) {
    const seen = await Promise.all(page.windowIds.map((id) => looks.get(id)));
    const judge = page.sure ? pressAtPoint : pressInPopup;
    const verdicts = seen.map((parts) => (parts ? judge(page, parts, opens) : "unseen"));
    // A menu or list drawn over the window belongs to one of these, and one that has it is enough.
    const order = page.sure
      ? (["unseen", "unknown", "harmless"] as const)
      : (["harmless", "unseen"] as const);
    const verdict =
      verdicts.find((one) => typeof one === "object" && one.blocked) ??
      verdicts.find((one) => typeof one === "object") ??
      order.find((one) => verdicts.includes(one)) ??
      "unseen";
    const press = settled(verdict, page.address, "A click on this page");
    if (press?.blocked) return { press, page };
    first ??= press && { press, page };
  }
  return first;
}

/** What has the keyboard, for asking later whether it still does. */
export interface Focus {
  readonly page: OpenPage;
  readonly snapshot: string;
  readonly element: HostElement;
}

/** What these keys would press in the window in front that is refused or needs the owner's yes. */
export async function pressOfKeyboard(
  rules: PageRules,
  page: OpenPage,
  keys: PressedKeys,
): Promise<{ readonly press: Press | null; readonly focus: Focus | null }> {
  const [windowId] = page.windowIds;
  const seen = windowId === undefined ? null : await look(rules, page, windowId);
  const element = seen?.elements.findLast(({ focused }) => focused);
  const verdict = seen && page.sure ? pressOfKeys(keys, element, seen) : "unseen";
  return {
    press: settled(verdict, page.address, "Keys on this page"),
    focus: seen && element ? { page, snapshot: seen.snapshot, element } : null,
  };
}

/** Whether a text field has the keyboard. False when nobody can tell. */
export async function isInText(rules: PageRules, page: OpenPage): Promise<boolean> {
  const [windowId] = page.windowIds;
  const seen = windowId === undefined ? null : await look(rules, page, windowId);
  const focused = seen?.elements.findLast((element) => element.focused);
  return focused !== undefined && isTypedInto(focused);
}

/** Whether the keyboard is still where it was, which costs far less than a new list. */
export const isStillFocused = (rules: PageRules, { page, snapshot, element }: Focus) =>
  rules.helper
    .request({
      op: "element",
      pid: page.app.pid,
      appId: page.app.id,
      snapshot,
      ref: element.ref,
    })
    .then(
      (now) => now.focused && now.role === element.role && now.name === element.name,
      () => false,
    );
