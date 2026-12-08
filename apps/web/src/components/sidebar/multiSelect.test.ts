import { beforeEach, describe, expect, it } from "vite-plus/test";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { resolveSidebarActiveThreadKey, resolveSidebarRowClickIntent } from "../Sidebar.logic";
import { filterSidebarThreadsByStatus } from "./threadStatusFilter";

// Owner, 2026-10-27: "id also like to be able to select multiplle sessions in the side bar at
// once, by holding shift or control."
const store = () => useThreadSelectionStore.getState();
const selected = () => [...store().selectedThreadKeys];
beforeEach(() => store().clearSelection());

describe("row click intent", () => {
  it("Cmd toggles on a Mac, Ctrl elsewhere, Shift ranges, a plain click opens", () => {
    const click = (mods: Partial<Record<"metaKey" | "ctrlKey" | "shiftKey", boolean>>) => ({
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      ...mods,
    });
    expect(resolveSidebarRowClickIntent(click({ metaKey: true }), true)).toBe("toggle");
    expect(resolveSidebarRowClickIntent(click({ ctrlKey: true }), false)).toBe("toggle");
    // Ctrl-click on a Mac is the context menu, never a toggle.
    expect(resolveSidebarRowClickIntent(click({ ctrlKey: true }), true)).toBe("open");
    expect(resolveSidebarRowClickIntent(click({ shiftKey: true }), false)).toBe("range");
    expect(resolveSidebarRowClickIntent(click({}), true)).toBe("open");
  });
});

describe("selection over the list as drawn", () => {
  // Keys are environment-scoped: the same thread id on two servers is two rows.
  const threads = [
    { id: "env-a:pin", pinnedAt: "2026-10-26T00:00:00Z" },
    { id: "env-a:quiet" },
    { id: "env-b:review", manualUnreadAt: "2026-10-26T00:00:00Z" },
    { id: "env-a:same" },
    { id: "env-b:same" },
    { id: "env-b:input", hasPendingApprovals: true },
  ];
  const drawn = (filter: "all" | "unread", order: "attention" | "manual") =>
    filterSidebarThreadsByStatus(threads, filter, order).map((t) => t.id);

  it("Shift ranges over My order, pins included, across environments", () => {
    const order = drawn("all", "manual");
    expect(order).toEqual([
      "env-a:pin",
      "env-a:quiet",
      "env-b:review",
      "env-a:same",
      "env-b:same",
      "env-b:input",
    ]);
    store().setAnchor("env-a:pin");
    store().rangeSelectTo("env-a:same", order);
    expect(selected()).toEqual(["env-a:pin", "env-a:quiet", "env-b:review", "env-a:same"]);
    expect(selected()).not.toContain("env-b:same");
  });

  it("Shift ranges over the attention order when that is what is shown", () => {
    const order = drawn("all", "attention");
    expect(order.slice(0, 3)).toEqual(["env-a:pin", "env-b:input", "env-b:review"]);
    store().setAnchor("env-a:pin");
    store().rangeSelectTo("env-b:review", order);
    expect(selected().sort()).toEqual(["env-a:pin", "env-b:input", "env-b:review"]);
  });

  it("toggling adds and removes single rows and moves the anchor", () => {
    store().toggleThread("env-a:same");
    store().toggleThread("env-b:same");
    expect(selected()).toEqual(["env-a:same", "env-b:same"]);
    store().toggleThread("env-a:same");
    expect(selected()).toEqual(["env-b:same"]);
    expect(store().anchorThreadKey).toBe("env-b:same");
  });

  it("a filter drops hidden rows and a vanished anchor; a later range starts fresh", () => {
    const all = drawn("all", "manual");
    store().setAnchor("env-a:quiet");
    store().rangeSelectTo("env-b:review", all);
    const unread = drawn("unread", "manual");
    expect(unread).toEqual(["env-b:review"]);
    store().retainOnly(new Set(unread));
    expect(selected()).toEqual(["env-b:review"]);
    expect(store().anchorThreadKey).toBeNull();
    store().rangeSelectTo("env-b:review", unread);
    expect(store().anchorThreadKey).toBe("env-b:review");
  });

  it("reordering keeps the selected set; the next range follows the new order", () => {
    store().toggleThread("env-a:quiet");
    store().toggleThread("env-b:input");
    const reordered = ["env-a:pin", "env-b:input", "env-a:same", "env-a:quiet", "env-b:review"];
    store().retainOnly(new Set(reordered));
    expect(selected().sort()).toEqual(["env-a:quiet", "env-b:input"]);
    store().setAnchor("env-b:input");
    store().rangeSelectTo("env-a:quiet", reordered);
    expect(selected().sort()).toEqual(["env-a:quiet", "env-a:same", "env-b:input"]);
  });

  it("the open thread follows the focused split pane, whatever is selected", () => {
    store().toggleThread("env-b:same");
    const pane = (environmentId: string, threadId: string) =>
      JSON.stringify([environmentId, threadId]);
    expect(
      resolveSidebarActiveThreadKey({
        routeThreadKey: "env-a:same",
        workspaceIsThreads: true,
        focusedPaneKey: pane("env-a", "same"),
        primaryPaneKey: pane("env-a", "same"),
        paneKeys: [pane("env-b", "same")],
      }),
    ).toBe("env-a:same");
    expect(selected()).toEqual(["env-b:same"]);
  });
});
