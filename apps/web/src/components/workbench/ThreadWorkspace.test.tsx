// @vitest-environment jsdom
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { useComposerHandleContext } from "../../composerHandleContext";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag,
} from "../chat/threadContextDrag";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadWorkspace } from "./ThreadWorkspace";
import { useOpenBeside, type OpenBesideValue } from "./openBesideContext";
import { Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import {
  ThreadPaneCloseButton,
  ThreadPaneMenuItems,
  useThreadPaneChrome,
} from "./ThreadPaneChrome";
import { readThreadPanes, threadPaneKey, useWorkbenchStore } from "./workbenchStore";
const data = vi.hoisted(() => ({
  pathname: "/env/one",
  beside: null as OpenBesideValue | null,
  mounted: vi.fn(),
  navigate: vi.fn(),
  drafts: {} as Record<
    string,
    {
      environmentId: string;
      threadId: string;
      promotedTo: { environmentId: string; threadId: string } | null;
    }
  >,
  shells: ["one", "two", "three", "four", "five", "six"].map((id) => ({
    id,
    environmentId: "env",
    title: `Session ${id}`,
    archivedAt: null,
    deletedAt: null,
    lineage: { relationshipToParent: null },
  })),
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => data.navigate,
  useLocation: ({ select }: { select: (v: { pathname: string }) => unknown }) =>
    select({ pathname: data.pathname }),
}));
vi.mock("../../composerDraftStore", () => ({
  useComposerDraftStore: Object.assign(
    (select: (s: { draftThreadsByThreadKey: typeof data.drafts }) => unknown) =>
      select({ draftThreadsByThreadKey: data.drafts }),
    { getState: () => ({ releaseDraftSessionTab: vi.fn() }) },
  ),
}));
vi.mock("../../state/entities", () => ({ useThreadShells: () => data.shells }));
vi.mock("../ChatView", () => ({
  default: ({ threadId }: { threadId: string }) => <Draft id={threadId} />,
}));
function BesideProbe() {
  const beside = useOpenBeside();
  useEffect(() => {
    data.beside = beside;
  });
  return null;
}
function Draft({ id }: { id: string }) {
  const [value, setValue] = useState("");
  const ref = useComposerHandleContext();
  useEffect(() => {
    data.mounted(id, ref);
  }, [id, ref]);
  const pane = useThreadPaneChrome();
  return (
    <>
      {/* Stands in for the session header, which owns a split pane's controls. */}
      {pane ? (
        <Menu>
          <MenuTrigger aria-label={`Arrange ${pane.title}`} />
          <MenuPopup>
            <ThreadPaneMenuItems />
          </MenuPopup>
        </Menu>
      ) : null}
      <ThreadPaneCloseButton />
      <input aria-label={`Draft ${id}`} value={value} onChange={(e) => setValue(e.target.value)} />
    </>
  );
}
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  data.pathname = "/env/one";
  data.beside = null;
  data.mounted.mockClear();
  data.navigate.mockClear();
  data.drafts = {};
  useWorkbenchStore.setState({
    threadPanes: [],
    threadTabs: [],
    activeThreadTab: null,
    primaryThreadTab: null,
    threadPaneFocusRequest: null,
    layouts: {},
    threadGridLayout: null,
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  endThreadContextDrag();
  vi.restoreAllMocks();
  container.remove();
  vi.unstubAllGlobals();
});
const render = (active = true) =>
  act(async () =>
    root.render(
      <ThreadWorkspace active={active}>
        <Draft id="primary" />
        <BesideProbe />
      </ThreadWorkspace>,
    ),
  );
async function click(text: string) {
  if (text === "Return to single session") {
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Session view actions"]')!.click(),
    );
  }
  const b = [...document.querySelectorAll<HTMLElement>("button, [role=menuitem]")].find(
    (b) => b.textContent === text,
  )!;
  await act(async () => b.click());
}
async function add(id: string) {
  const choice = data.beside!.choices.find((session) => session.threadId === id)!;
  await act(async () => data.beside!.open(choice));
}
async function type(id: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="Draft ${id}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
it("keeps independent drafts and handles through resize, mode changes and closing another pane", async () => {
  await render();
  await type("primary", "Main draft");
  await add("two");
  await type("two", "Second draft");
  await add("three");
  const handles = data.mounted.mock.calls.filter(([id]) => id !== "primary").map(([, ref]) => ref);
  expect(handles).toHaveLength(2);
  expect(handles[0]).not.toBe(handles[1]);
  await act(async () => {
    container
      .querySelector('[role="separator"]')!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  await render(false);
  expect(container.querySelector('[aria-label="Session two"]')?.hasAttribute("hidden")).toBe(true);
  await render(true);
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="Close pane for Session three"]')!
      .click(),
  );
  expect(container.querySelector<HTMLInputElement>('[aria-label="Draft primary"]')?.value).toBe(
    "Main draft",
  );
  expect(container.querySelector<HTMLInputElement>('[aria-label="Draft two"]')?.value).toBe(
    "Second draft",
  );
  expect(data.mounted.mock.calls.map(([id]) => id)).toEqual(["primary", "two", "three"]);
  await click("Return to single session");
  expect(container.querySelector('[aria-label="Draft two"]')).toBeNull();
  expect(useWorkbenchStore.getState().threadPanes).toEqual([]);
});
it("restores panes without duplicating the session selected in the sidebar", async () => {
  await render();
  await add("two");
  const storage = useWorkbenchStore.persist.getOptions().storage!;
  const saved = await storage.getItem("workbench:presentation:v1");
  await act(async () => useWorkbenchStore.setState({ threadPanes: [] }));
  await storage.setItem("workbench:presentation:v1", saved!);
  await act(async () => useWorkbenchStore.persist.rehydrate());
  expect(container.querySelector('[aria-label="Draft two"]')).not.toBeNull();
  data.pathname = "/env/two";
  await render();
  expect(container.querySelector('[aria-label="Draft two"]')).toBeNull();
  expect(container.querySelector('[role="separator"]')).not.toBeNull();
  expect(useWorkbenchStore.getState().threadPanes.map((p) => p.threadId)).toEqual(["one"]);
});
it("validates saved panes and removes duplicates without truncating sessions", () => {
  expect(
    readThreadPanes([null, { threadId: "bad" }, { environmentId: "", threadId: "bad" }]),
  ).toEqual([]);
  expect(
    readThreadPanes(
      ["one", "one", "two", "three", "four"].map((threadId) => ({
        environmentId: "env",
        threadId,
      })),
    ).map((p) => p.threadId),
  ).toEqual(["one", "two", "three", "four"]);
});
it("offers no separate-window action and hides the whole toolbar until split", async () => {
  await render();
  expect(container.querySelector('[aria-label="Session view actions"]')).toBeNull();
  expect(container.querySelector("[data-wb-thread-toolbar]")).toBeNull();
  await add("two");
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Session view actions"]')!.click(),
  );
  const menu = [...document.querySelectorAll("[role=menuitem]")].map((b) => b.textContent);
  expect(menu).toEqual([
    "Tile",
    "Columns",
    "Rows",
    "Pairs",
    "Equal sizes",
    "Return to single session",
  ]);
  expect(container.textContent).not.toContain("New window");
});

async function dropSessions(...ids: string[]) {
  const target = container.querySelector<HTMLElement>("[data-wb-thread-grid]")!;
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => target });
  await act(async () => {
    moveThreadContextDrag({ x: 400, y: 100 }, { title: "Session", count: ids.length });
    dropThreadContext(
      { x: 400, y: 100 },
      ids.map((id) => scopeThreadRef("env" as EnvironmentId, id as ThreadId)),
    );
    endThreadContextDrag();
  });
}
it("opens dragged sessions beside without navigating or replacing the current draft", async () => {
  await render();
  await type("primary", "Keep this unsent text");
  await dropSessions("two", "three");
  expect(useWorkbenchStore.getState().threadPanes.map((p) => p.threadId)).toEqual(["two", "three"]);
  expect(container.querySelector<HTMLInputElement>('[aria-label="Draft primary"]')?.value).toBe(
    "Keep this unsent text",
  );
  expect(container.querySelector('[aria-label="Draft two"]')).not.toBeNull();
  expect(data.navigate).not.toHaveBeenCalled();
  expect(data.mounted.mock.calls.map(([id]) => id)).toEqual(["primary", "two", "three"]);
});
it("deduplicates drops and opens six sessions without truncating", async () => {
  await render();
  await dropSessions("one", "two", "two");
  await dropSessions("three", "four", "five", "six");
  expect(useWorkbenchStore.getState().threadPanes.map((p) => p.threadId)).toEqual([
    "two",
    "three",
    "four",
    "five",
    "six",
  ]);
  expect(container.querySelectorAll("section[data-wb-thread-pane]")).toHaveLength(6);
});

it("snaps a sidebar session to the pane edge it is dropped on, and moves one already open", async () => {
  await render();
  await dropSessions("two", "three");
  const rows = () => useWorkbenchStore.getState().threadGridLayout?.rows;
  const key = (threadId: string) => threadPaneKey({ environmentId: "env", threadId });
  // Drops at (x, y) inside a 400x400 pane: the outer fifth of each side is an edge.
  const dropOn = async (pane: string, point: { x: number; y: number }, ...ids: string[]) => {
    const section = container.querySelector<HTMLElement>(`section[aria-label="${pane}"]`)!;
    section.getBoundingClientRect = () => new DOMRect(0, 0, 400, 400);
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => section,
    });
    await act(async () => {
      moveThreadContextDrag(point, { title: "Session", count: ids.length });
    });
    const marked = section.dataset.dropEdge;
    await act(async () => {
      dropThreadContext(
        point,
        ids.map((id) => scopeThreadRef("env" as EnvironmentId, id as ThreadId)),
      );
      endThreadContextDrag();
    });
    expect(section.dataset.dropEdge).toBeUndefined();
    return marked;
  };
  expect(await dropOn("Session two", { x: 10, y: 200 }, "four")).toBe("left");
  expect(rows()).toEqual([["primary", key("four"), key("two"), key("three")]]);
  expect(await dropOn("Session two", { x: 200, y: 390 }, "five", "six")).toBe("bottom");
  expect(rows()).toEqual([
    ["primary", key("four"), key("two"), key("three")],
    [key("five")],
    [key("six")],
  ]);
  // An open session moves instead of opening twice; the first session moves as "primary".
  expect(await dropOn("Session six", { x: 390, y: 200 }, "one", "three")).toBe("right");
  expect(rows()).toEqual([
    [key("four"), key("two")],
    [key("five")],
    [key("six"), "primary", key("three")],
  ]);
  expect(useWorkbenchStore.getState().threadPanes).toHaveLength(5);
  // The middle of a pane is a plain "open beside", with nothing marked.
  await dropOn("Session six", { x: 200, y: 200 }, "four");
  expect(container.querySelector('[role="status"]')?.textContent).toContain("already open");
  expect(data.navigate).not.toHaveBeenCalled();
});

it("ignores missing sessions and drops on an inactive workspace", async () => {
  await render();
  await dropSessions("missing");
  expect(useWorkbenchStore.getState().threadPanes).toEqual([]);
  await render(false);
  await dropSessions("two");
  expect(useWorkbenchStore.getState().threadPanes).toEqual([]);
});
it("keeps composer context drops separate from opening split panes", async () => {
  await render();
  const form = document.createElement("form");
  form.setAttribute("data-thread-context-drop", "true");
  container.querySelector("[data-wb-thread-grid]")!.append(form);
  const receive = vi.fn();
  form.addEventListener("t3-thread-context-drop", receive);
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => form });
  await act(async () => {
    dropThreadContext({ x: 400, y: 100 }, [
      scopeThreadRef("env" as EnvironmentId, "two" as ThreadId),
    ]);
  });
  expect(receive).toHaveBeenCalledOnce();
  expect(useWorkbenchStore.getState().threadPanes).toEqual([]);
  form.remove();
});

it("opening a third and fourth session focuses each pane and keeps the first two drafts", async () => {
  await render();
  await type("primary", "First draft");
  await add("two");
  await type("two", "Second draft");
  await add("three");
  await add("four");
  expect(container.querySelector<HTMLInputElement>('[aria-label="Draft primary"]')?.value).toBe(
    "First draft",
  );
  expect(container.querySelector<HTMLInputElement>('[aria-label="Draft two"]')?.value).toBe(
    "Second draft",
  );
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Session four");
  expect(useWorkbenchStore.getState().activeThreadTab).toBe(
    threadPaneKey({ environmentId: "env", threadId: "four" }),
  );
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="Close pane for Session three"]')!
      .click(),
  );
  expect(container.querySelector('[aria-label="Draft three"]')).toBeNull();
  expect(data.navigate).not.toHaveBeenCalled();
});
it("lists only sessions that are not already open as choices to open beside", async () => {
  await render();
  expect(data.beside!.choices.map((c) => c.threadId)).toEqual([
    "two",
    "three",
    "four",
    "five",
    "six",
  ]);
  await add("two");
  expect(data.beside!.choices.map((c) => c.threadId)).toEqual(["three", "four", "five", "six"]);
  expect(container.querySelector('section[aria-label="Session two"]')).not.toBeNull();
});
it("pane focus selects the matching pane and live titles update it", async () => {
  await render();
  await add("two");
  const input = container.querySelector<HTMLInputElement>('[aria-label="Draft primary"]')!;
  await act(async () => input.focus());
  expect(useWorkbenchStore.getState().activeThreadTab).toBe(
    threadPaneKey({ environmentId: "env", threadId: "one" }),
  );
  const second = data.shells.find((s) => s.id === "two")!;
  second.title = "Renamed pane";
  await render();
  expect(container.querySelector('section[aria-label="Renamed pane"]')).not.toBeNull();
  second.title = "Session two";
});
it("rehydrates three visible sessions with a focused split pane", async () => {
  await render();
  await add("two");
  await add("three");
  const storage = useWorkbenchStore.persist.getOptions().storage!;
  const saved = await storage.getItem("workbench:presentation:v1");
  await act(async () =>
    useWorkbenchStore.setState({ threadTabs: [], threadPanes: [], activeThreadTab: null }),
  );
  await storage.setItem("workbench:presentation:v1", saved!);
  await act(async () => useWorkbenchStore.persist.rehydrate());
  expect(container.querySelectorAll("section[data-wb-thread-pane]:not([hidden])")).toHaveLength(3);
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Session three");
});

it("arranges six sessions into Code-style rows and columns, resizes, moves, and restores without remounting drafts", async () => {
  await render();
  await add("two");
  await add("three");
  await add("four");
  await add("five");
  await add("six");
  await type("two", "Keep during rearrangement");
  const arrange = async (label: string) => {
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Session view actions"]')!.click(),
    );
    await click(label);
  };
  await arrange("Rows");
  expect(useWorkbenchStore.getState().threadGridLayout?.rows).toHaveLength(6);
  const horizontal = container.querySelector('[role="separator"][aria-orientation="horizontal"]')!;
  const oldWeight = useWorkbenchStore.getState().threadGridLayout?.rowWeights?.[0];
  await act(async () =>
    horizontal.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
  );
  expect(useWorkbenchStore.getState().threadGridLayout?.rowWeights?.[0]).not.toBe(oldWeight);
  await arrange("Columns");
  expect(useWorkbenchStore.getState().threadGridLayout?.rows?.[0]).toHaveLength(6);
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[aria-label="Arrange Session two"]')!.click(),
  );
  await click("Split below");
  expect(useWorkbenchStore.getState().threadGridLayout?.rows).toHaveLength(2);
  expect(container.querySelector<HTMLInputElement>('[aria-label="Draft two"]')?.value).toBe(
    "Keep during rearrangement",
  );
  expect(data.mounted.mock.calls.map(([id]) => id)).toEqual([
    "primary",
    "two",
    "three",
    "four",
    "five",
    "six",
  ]);
  const storage = useWorkbenchStore.persist.getOptions().storage!;
  const saved = await storage.getItem("workbench:presentation:v1");
  const expectedLayout = useWorkbenchStore.getState().threadGridLayout;
  await act(async () =>
    useWorkbenchStore.setState({ threadPanes: [], threadGridLayout: null, threadTabs: [] }),
  );
  await storage.setItem("workbench:presentation:v1", saved!);
  await act(async () => useWorkbenchStore.persist.rehydrate());
  expect(useWorkbenchStore.getState().threadGridLayout).toEqual(expectedLayout);
  expect(container.querySelectorAll("section[data-wb-thread-pane]")).toHaveLength(6);
});

it("defers offscreen chats in a large drop and retains them after first exposure", async () => {
  const observations: {
    callback: (entries: { isIntersecting: boolean }[]) => void;
    target: Element | null;
  }[] = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observation: (typeof observations)[number];
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        this.observation = { callback, target: null };
        observations.push(this.observation);
      }
      observe(target: Element) {
        this.observation.target = target;
      }
      disconnect() {}
    },
  );
  await render();
  await dropSessions("two", "three", "four", "five", "six");
  expect(data.mounted.mock.calls.map(([id]) => id)).toEqual(["primary", "six"]);
  const two = observations.find(
    (observation) =>
      observation.target?.closest("section")?.getAttribute("aria-label") === "Session two",
  )!;
  await act(async () => two.callback([{ isIntersecting: true }]));
  expect(container.querySelector('[aria-label="Draft two"]')).not.toBeNull();
  await type("two", "Retain after scrolling away");
  await act(async () => two.callback([{ isIntersecting: false }]));
  expect(container.querySelector<HTMLInputElement>('[aria-label="Draft two"]')?.value).toBe(
    "Retain after scrolling away",
  );
});

it("exposes Equal, 60/40, 70/30, and 40% toolbar presets, 420px floor, and divider double-click", async () => {
  await render();
  await add("two");
  await add("three");
  const presetBar = container.querySelector('[aria-label="Pane size presets"]')!;
  expect([...presetBar.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
    "Equal",
    "60/40",
    "70/30",
    "40%",
  ]);
  const clickPreset = async (label: string) => {
    const button = [...presetBar.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent === label,
    )!;
    await act(async () => button.click());
  };

  const twoKey = threadPaneKey({ environmentId: "env", threadId: "two" });
  const threeKey = threadPaneKey({ environmentId: "env", threadId: "three" });

  // Click 60/40: focuses the active pane (three, just added) at 0.6 and siblings at 0.4.
  await clickPreset("60/40");
  expect(useWorkbenchStore.getState().threadGridLayout?.weights).toMatchObject({
    primary: 0.4,
    [twoKey]: 0.4,
    [threeKey]: 0.6,
  });

  // Click 70/30: updates weights to 0.7 / 0.3.
  await clickPreset("70/30");
  expect(useWorkbenchStore.getState().threadGridLayout?.weights).toMatchObject({
    primary: 0.3,
    [twoKey]: 0.3,
    [threeKey]: 0.7,
  });

  // Click 40%: sets paneWidthPercent to 40 and updates grid minWidth to max(1260px, 120%).
  await clickPreset("40%");
  expect(useWorkbenchStore.getState().threadGridLayout?.paneWidthPercent).toBe(40);
  const sessionGrid = container.querySelector<HTMLElement>("[data-wb-session-grid]")!;
  expect(sessionGrid.style.minWidth).toBe("max(1260px, 120%)");

  // Click Equal: clears paneWidthPercent and restores equal weights with 420px per-pane floor (3 * 420 = 1260px).
  await clickPreset("Equal");
  expect(useWorkbenchStore.getState().threadGridLayout?.paneWidthPercent).toBeUndefined();
  expect(sessionGrid.style.minWidth).toBe("1260px");

  // Double-clicking a vertical divider equalizes its two adjacent panes.
  await clickPreset("70/30");
  const divider = container.querySelectorAll<HTMLElement>(
    '[role="separator"][aria-orientation="vertical"]',
  )[1]!;
  await act(async () => {
    divider.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  });
  expect(useWorkbenchStore.getState().threadGridLayout?.weights?.[twoKey]).toBeCloseTo(0.5);
  expect(useWorkbenchStore.getState().threadGridLayout?.weights?.[threeKey]).toBeCloseTo(0.5);
});
