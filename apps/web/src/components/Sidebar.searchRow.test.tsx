import { act, useState, type ComponentProps } from "react";
import type { Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";

import type { SidebarThreadSummary } from "../types";

const connection = vi.hoisted(() => ({ confirmed: true }));
vi.mock("../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/environments")>()),
  useLiveEnvironmentIds: () => (connection.confirmed ? ["remote-env"] : []),
}));
vi.mock("~/hooks/useSupportsMultiplePullRequests", () => ({
  useSupportsMultiplePullRequests: () => false,
}));
vi.mock("./workbench/WorkbenchActivity", () => ({ SessionPurposePreview: () => null }));
vi.mock("../state/query", () => ({ useEnvironmentQuery: () => ({ data: undefined }) }));
vi.mock("../state/terminalSessions", () => ({ useThreadRunningTerminalIds: () => [] }));
vi.mock("./ThreadHoverCard", () => ({
  ThreadHoverCard: ({ children }: { children: React.ReactNode }) => children,
  ThreadHoverCardPopup: () => null,
}));

// Keep the Node setup (Windows temp-path normalization) outside JSDOM.
vi.hoisted(async () => {
  const { JSDOM } = await import("jsdom");
  const { window } = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost",
  });
  for (const key of [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "Element",
    "Node",
    "MouseEvent",
    "KeyboardEvent",
    "Event",
    "HTMLInputElement",
    "MutationObserver",
    "getComputedStyle",
  ] as const) {
    vi.stubGlobal(key, key === "window" ? window : window[key]);
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.resetModules();
});
const { createRoot } = await import("react-dom/client");
const { SidebarSearchResultRow } = await import("./Sidebar");
let root: Root;
let host: HTMLDivElement;
afterEach(() => {
  if (root) act(() => root.unmount());
  host?.remove();
  connection.confirmed = true;
});
const thread = {
  id: ThreadId.make("same-id"),
  environmentId: EnvironmentId.make("remote-env"),
  title: "Original",
  runtime: { status: "running" },
  modelSelection: { instanceId: "test", model: "test" },
  providerInstanceHistory: [],
  pullRequests: [],
  branch: null,
  worktreePath: null,
  latestRun: null,
  pendingBackgroundTasks: [],
  createdAt: "2026-10-23T00:00:00Z",
  updatedAt: "2026-10-23T00:00:00Z",
} as unknown as SidebarThreadSummary;
function render(overrides: Partial<ComponentProps<typeof SidebarSearchResultRow>> = {}) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const commit = vi.fn();
  function Harness() {
    const [editing, setEditing] = useState(false);
    const [title, setTitle] = useState(thread.title);
    return (
      <SidebarSearchResultRow
        thread={thread}
        project={null}
        projectDisplayName={null}
        environmentLabel={null}
        environmentMachine="server"
        providerEntryByInstanceId={new Map()}
        isHighlighted={false}
        isRouteActive={false}
        resultId="result"
        searchMatch={null}
        searchQuery=""
        onHighlight={() => {}}
        onSelect={() => {}}
        onContextMenu={() => setEditing(true)}
        onMarkRead={() => {}}
        onMarkUnread={() => {}}
        isPinned={false}
        pinningSupported
        onPin={() => {}}
        onUnpin={() => {}}
        settlementSupported
        onSettle={() => {}}
        onUnsettle={() => {}}
        showReviewActions={false}
        onFileDropThreads={() => {}}
        {...{
          isRenaming: editing,
          renamingTitle: title,
          onStartRename: () => setEditing(true),
          onRenameTitleChange: setTitle,
          onCancelRename: () => setEditing(false),
          onCommitRename: (...args: unknown[]) => {
            commit(...args);
            setEditing(false);
          },
        }}
        {...overrides}
      />
    );
  }
  act(() => root.render(<Harness />));
  return commit;
}
it("shows activity on the default flat row", () => {
  render();
  expect(host.querySelector('[role="status"][aria-label="Working"]')).not.toBeNull();
});
it("opens an editor from the existing context-menu rename state", () => {
  render();
  act(() =>
    host.querySelector("li")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })),
  );
  expect(host.querySelector('input[aria-label="Thread title"]')).not.toBeNull();
});
it("double clicks the title to edit, then saves to its environment once", () => {
  const commit = render();
  act(() =>
    host.querySelector("#result")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })),
  );
  const input = host.querySelector("input")!;
  expect(input).not.toBeNull();
  act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(commit).toHaveBeenCalledExactlyOnceWith(
    { environmentId: thread.environmentId, threadId: thread.id },
    "Original",
    "Original",
  );
});

it.each([
  ["foreground", { runtime: { status: "running" } }, "Working"],
  ["queued", { runtime: { status: "queued" } }, null],
  ["queued message", { runtime: { status: "idle" }, hasQueuedMessages: true }, null],
  [
    "delegated",
    {
      runtime: { status: "idle" },
      pendingBackgroundTasks: [{ taskId: "child", kind: "subagent" }],
    },
    "1 agent working",
  ],
  ["completed", { runtime: { status: "idle" } }, null],
  ["archived", { archivedAt: "2026-10-23", runtime: { status: "running" } }, "Working"],
  ["settled", { settledOverride: "settled", runtime: { status: "running" } }, "Working"],
  ["approval", { hasPendingApprovals: true }, null],
])("shows truthful activity for %s", (_name, change, label) => {
  render({ thread: { ...thread, ...change } as SidebarThreadSummary });
  const spinner = host.querySelector('[role="status"]');
  if (label) expect(spinner?.getAttribute("aria-label")).toBe(label);
  else expect(spinner).toBeNull();
});
it("Escape cancels without committing on blur", () => {
  const commit = render();
  act(() =>
    host.querySelector("#result")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })),
  );
  const input = host.querySelector("input")!;
  act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(host.querySelector("input")).toBeNull();
  expect(commit).not.toHaveBeenCalled();
});
it("blur saves while IME Enter leaves the editor open", () => {
  const commit = render();
  act(() =>
    host.querySelector("#result")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })),
  );
  const input = host.querySelector("input")!;
  act(() =>
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
    ),
  );
  expect(host.querySelector("input")).toBe(input);
  expect(commit).not.toHaveBeenCalled();
  act(() => input.blur());
  expect(commit).toHaveBeenCalledTimes(1);
});
it("ordinary clicks navigate and modified double clicks do not rename", () => {
  const onSelect = vi.fn();
  render({ onSelect });
  const row = host.querySelector("#result")!;
  act(() => row.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true })));
  act(() => row.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true })));
  expect(onSelect).toHaveBeenCalledTimes(1);
  act(() => row.dispatchEvent(new MouseEvent("dblclick", { metaKey: true, bubbles: true })));
  expect(host.querySelector("input")).toBeNull();
});

it.each([true, false])("keeps the activity indicator visible when selected=%s", (isRouteActive) => {
  render({ isRouteActive });
  expect(host.querySelector('[role="status"][aria-label="Working"]')).not.toBeNull();
});

it("shows only the title at rest: status and time move to the label, unread to the weight", () => {
  render({
    thread: {
      ...thread,
      runtime: { status: "idle" },
      updatedAt: new Date().toISOString(),
      manualUnreadAt: "2026-10-24T00:00:00Z",
    } as SidebarThreadSummary,
  });
  const row = host.querySelector("#result")!;
  expect(row.textContent).toBe("Original");
  // No envelope on the left: unread is the bold title.
  expect(row.querySelector("svg")).toBeNull();
  expect(row.querySelector(".font-semibold")?.textContent).toBe("Original");
  expect(row.getAttribute("aria-label")).toBe("Original, Idle · now, Unread update");
  expect(host.querySelector(".bg-info")).toBeNull();
});
it("keeps the input request and failure in the row's label", () => {
  render({ thread: { ...thread, hasPendingUserInput: true } });
  // What it waits on is the one line a row adds under its title.
  expect(host.querySelector("#result")?.textContent).toBe("OriginalWaiting for your answer");
  expect(host.querySelector("[data-thread-waiting-on]")?.textContent).toBe(
    "Waiting for your answer",
  );
  expect(host.querySelector("#result")?.getAttribute("aria-label")).toContain("Needs your input");
});
it("draws the working spinner in the brand blue", () => {
  render();
  expect(host.querySelector('[role="status"]')?.getAttribute("class")).toContain("text-primary");
});
it("orders the hover actions envelope, pin, check, then the menu", () => {
  render({ showReviewActions: true });
  const quick = host.querySelector('[data-testid="sidebar-row-quick-actions"]')!;
  // Hidden at rest, shown on hover or keyboard focus, never on touch.
  expect(quick.className).toContain("hidden");
  expect(quick.className).toContain("group-hover/row:flex");
  expect(quick.className).toContain("group-focus-within/row:flex");
  expect(quick.className).toContain("pointer-coarse:hidden!");
  const labels = [...host.querySelectorAll('[role="gridcell"] button')]
    .map((button) => button.getAttribute("aria-label"))
    .filter((label) => label !== null && label !== "Original, Working");
  expect(labels).toEqual(["Mark unread", "Pin thread", "Settle thread", "Actions for Original"]);
  const menu = host.querySelector('[aria-label="Actions for Original"]')!;
  expect(menu.className).toContain("group-hover/row:inline-flex");
  expect(menu.className).toContain("pointer-coarse:inline-flex");
});
it("runs the existing read, pin and settle actions, and reverses them when set", () => {
  const onMarkRead = vi.fn();
  const onMarkUnread = vi.fn();
  const onPin = vi.fn();
  const onUnpin = vi.fn();
  const onSettle = vi.fn();
  const onUnsettle = vi.fn();
  const handlers = { onMarkRead, onMarkUnread, onPin, onUnpin, onSettle, onUnsettle };
  const ref = { environmentId: thread.environmentId, threadId: thread.id };
  const click = (label: string) =>
    act(() =>
      (host.querySelector(`[aria-label="${label}"]`) as HTMLButtonElement).dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      ),
    );
  render({ showReviewActions: true, ...handlers });
  click("Mark unread");
  click("Pin thread");
  click("Settle thread");
  expect(onMarkUnread).toHaveBeenCalledWith(ref);
  expect(onPin).toHaveBeenCalledWith(ref);
  expect(onSettle).toHaveBeenCalledWith(ref);
  act(() => root.unmount());
  host.remove();
  render({
    showReviewActions: true,
    isPinned: true,
    thread: {
      ...thread,
      runtime: { status: "idle" },
      settledOverride: "settled",
      manualUnreadAt: "2026-10-24T00:00:00Z",
    } as SidebarThreadSummary,
    ...handlers,
  });
  expect(host.querySelector('[aria-label="Unpin thread"]')?.getAttribute("aria-pressed")).toBe(
    "true",
  );
  expect(host.querySelector('[aria-label="Unsettle thread"]')?.getAttribute("aria-pressed")).toBe(
    "true",
  );
  // A pinned row keeps its small static pin at rest.
  expect(host.querySelector('[role="img"][aria-label="Pinned"]')).not.toBeNull();
  click("Mark read");
  click("Unpin thread");
  click("Unsettle thread");
  expect(onMarkRead).toHaveBeenCalledWith(ref);
  expect(onUnpin).toHaveBeenCalledWith(ref);
  expect(onUnsettle).toHaveBeenCalledWith(ref);
});
it("hides pin and settle where the server cannot do them", () => {
  render({ showReviewActions: true, pinningSupported: false, settlementSupported: false });
  expect(host.querySelector('[aria-label="Pin thread"]')).toBeNull();
  expect(host.querySelector('[aria-label="Settle thread"]')).toBeNull();
  expect(host.querySelector('[aria-label="Mark unread"]')).not.toBeNull();
});
it("replaces cached activity with reconnecting text", () => {
  connection.confirmed = false;
  render();
  expect(host.querySelector("#result")?.getAttribute("aria-label")).toContain(
    "Reconnecting—status unavailable",
  );
  expect(host.querySelector('[role="status"]')).toBeNull();
});
// Owner, 2026-10-27: "it also no longer indicates which tab is active in the side bar."
it("marks the open thread on the whole row, apart from hover and the keyboard highlight", () => {
  render({
    isRouteActive: true,
    thread: { ...thread, runtime: { status: "running" } } as SidebarThreadSummary,
  });
  const row = host.querySelector("li")!;
  expect(row.dataset.active).toBe("true");
  expect(row.className).toContain("bg-sidebar-row-active");
  expect(row.className).toContain("ring-sidebar-border");
  expect(row.className).toContain("before:bg-primary");
  expect(host.querySelector("#result")!.getAttribute("aria-current")).toBe("page");
  // Working state does not hide it, and the spinner stays.
  expect(host.querySelector('[role="status"][aria-label="Working"]')).not.toBeNull();
  act(() => root.unmount());
  host.remove();

  render({ isHighlighted: true });
  const highlighted = host.querySelector("li")!;
  expect(highlighted.dataset.active).toBeUndefined();
  expect(highlighted.className).not.toContain("bg-sidebar-row-active");
  expect(host.querySelector("#result")!.className).not.toContain("bg-sidebar-row-active");
  expect(host.querySelector("#result")!.getAttribute("aria-current")).toBeNull();
});
// Owner, 2026-10-27: "select multiplle sessions in the side bar at once, by holding shift or control."
it("a selected row is marked apart from the open row, and modifier clicks reach the selection", async () => {
  const { useThreadSelectionStore } = await import("../threadSelectionStore");
  const key = `${thread.environmentId}:${thread.id}`;
  act(() => useThreadSelectionStore.getState().toggleThread(key));
  const onSelect = vi.fn();
  render({ onSelect });
  const row = host.querySelector("li")!;
  expect(row.dataset.selected).toBe("true");
  expect(row.getAttribute("aria-selected")).toBe("true");
  expect(row.className).toContain("bg-primary/10");
  expect(row.className).not.toContain("before:bg-primary");
  expect(host.querySelector("#result")!.getAttribute("aria-label")).toContain("Selected");
  act(() =>
    host
      .querySelector("#result")!
      .dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true, detail: 2 })),
  );
  expect(onSelect).toHaveBeenCalledTimes(1);
  expect(onSelect.mock.calls[0]![0].shiftKey).toBe(true);
  act(() => root.unmount());
  host.remove();

  // Open and selected: the bar stays, the edge turns blue, no selection tint over the fill.
  render({ isRouteActive: true });
  const both = host.querySelector("li")!;
  expect(both.className).toContain("before:bg-primary");
  expect(both.className).toContain("ring-primary/45");
  expect(both.className).not.toContain("bg-primary/10");
  act(() => useThreadSelectionStore.getState().clearSelection());
  expect(host.querySelector("li")!.dataset.selected).toBeUndefined();
});
// 2026-10-27: execution, required input and unread are separate marks on the title-only row.
it("puts the amber attention dot beside the blue spinner while helpers still run", () => {
  render({
    thread: {
      ...thread,
      runtime: { status: "idle" },
      latestRun: { status: "completed" },
      hasPendingUserInput: true,
      pendingBackgroundTasks: [{ taskId: "child", kind: "subagent", childThreadId: "c" }],
    } as unknown as SidebarThreadSummary,
  });
  const row = host.querySelector("#result")!;
  expect(row.querySelector("[data-attention-dot]")).not.toBeNull();
  expect(row.querySelector('[role="status"]')?.getAttribute("class")).toContain("text-primary");
  expect(row.textContent).toBe("OriginalWaiting for your answer");
  expect(row.getAttribute("aria-label")).toContain("Needs your input · 1 agent");
});
it("shows the attention dot without a spinner when nothing runs, and not while reconnecting", () => {
  render({
    thread: {
      ...thread,
      runtime: { status: "idle" },
      hasPendingUserInput: true,
    } as unknown as SidebarThreadSummary,
  });
  expect(host.querySelector("[data-attention-dot]")).not.toBeNull();
  expect(host.querySelector('[role="status"]')).toBeNull();
  act(() => root.unmount());
  host.remove();
  connection.confirmed = false;
  render({ thread: { ...thread, hasPendingApprovals: true } });
  expect(host.querySelector("[data-attention-dot]")).toBeNull();
});
// 2026-10-27: plain arrows hop between sessions; text fields and modifier chords are left alone.
it("hops on plain arrows from the row only, never from its rename field or with modifiers", () => {
  const onHop = vi.fn();
  const onMove = vi.fn();
  render({ onHop, onMove });
  const row = host.querySelector<HTMLButtonElement>("#result")!;
  const press = (target: Element, init: KeyboardEventInit) =>
    act(() => {
      target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
    });
  press(row, { key: "ArrowDown" });
  press(row, { key: "ArrowUp" });
  expect(onHop.mock.calls).toEqual([["down"], ["up"]]);
  press(row, { key: "ArrowDown", altKey: true });
  expect(onMove.mock.calls).toEqual([["down"]]);
  press(row, { key: "ArrowDown", shiftKey: true });
  press(row, { key: "ArrowDown", ctrlKey: true });
  press(row, { key: "ArrowDown", metaKey: true });
  expect(onHop).toHaveBeenCalledTimes(2);
  expect(onMove).toHaveBeenCalledTimes(1);
  // Renaming: the arrows belong to the text field.
  act(() => row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  const input = host.querySelector('input[aria-label="Thread title"]')!;
  press(input, { key: "ArrowDown" });
  press(input, { key: "ArrowUp", altKey: true });
  expect(onHop).toHaveBeenCalledTimes(2);
  expect(onMove).toHaveBeenCalledTimes(1);
});
it("is reached by Tab only when it is the roving tab stop", () => {
  render({ isTabStop: false });
  expect(host.querySelector("#result")?.getAttribute("tabindex")).toBe("-1");
  act(() => root.unmount());
  host.remove();
  render({ isTabStop: true, onHop: () => {} });
  expect(host.querySelector("#result")?.getAttribute("tabindex")).toBe("0");
  expect(host.querySelector("#result")?.getAttribute("aria-keyshortcuts")).toBe(
    "ArrowUp ArrowDown",
  );
});

it("highlights every matched token in multi-word search match snippets", () => {
  render({
    searchQuery: "mobile outbox",
    searchMatch: {
      environmentId: thread.environmentId,
      projectId: thread.projectId,
      threadId: thread.id,
      source: "user",
      snippet: "deliver queued outbox messages on mobile",
      messageCreatedAt: "2026-10-24T00:00:00.000Z",
    },
  });
  const marks = [...host.querySelectorAll("mark")].map((mark) => mark.textContent);
  expect(marks).toEqual(["outbox", "mobile"]);
});
