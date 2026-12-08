import { describe, expect, it } from "vite-plus/test";
import {
  moveFlatSidebarRow,
  planFlatSidebarMove,
  planSidebarThreadDrop,
  resolveSidebarActiveThreadKey,
} from "./Sidebar.logic";

// Owner, 2026-10-27: "it also no longer indicates which tab is active in the side bar."
describe("resolveSidebarActiveThreadKey", () => {
  const pane = (environmentId: string, threadId: string) =>
    JSON.stringify([environmentId, threadId]);
  const base = {
    routeThreadKey: "env-a:primary",
    workspaceIsThreads: true,
    focusedPaneKey: pane("env-a", "primary"),
    primaryPaneKey: pane("env-a", "primary"),
    paneKeys: [pane("env-b", "split")],
  };
  it("marks the routed thread when it has focus", () => {
    expect(resolveSidebarActiveThreadKey(base)).toBe("env-a:primary");
  });
  it("follows focus into a split pane, scoped to that pane's environment", () => {
    expect(resolveSidebarActiveThreadKey({ ...base, focusedPaneKey: pane("env-b", "split") })).toBe(
      "env-b:split",
    );
  });
  it("ignores a stale focus that is no longer open, and other workspaces", () => {
    expect(
      resolveSidebarActiveThreadKey({ ...base, focusedPaneKey: pane("env-b", "closed") }),
    ).toBe("env-a:primary");
    expect(
      resolveSidebarActiveThreadKey({
        ...base,
        workspaceIsThreads: false,
        focusedPaneKey: pane("env-b", "split"),
      }),
    ).toBe("env-a:primary");
  });
  it("marks nothing off a thread page, and survives a malformed stored key", () => {
    expect(resolveSidebarActiveThreadKey({ ...base, routeThreadKey: null })).toBeNull();
    expect(resolveSidebarActiveThreadKey({ ...base, focusedPaneKey: "{", paneKeys: ["{"] })).toBe(
      "env-a:primary",
    );
  });
  it("the same thread id on two environments only marks the focused one", () => {
    expect(
      resolveSidebarActiveThreadKey({
        ...base,
        routeThreadKey: "env-a:same",
        primaryPaneKey: pane("env-a", "same"),
        paneKeys: [pane("env-b", "same")],
        focusedPaneKey: pane("env-b", "same"),
      }),
    ).toBe("env-b:same");
  });
});

// Owner, 2026-10-27: "i want to be able to manyally reorder the side bar items too".
describe("planFlatSidebarMove", () => {
  const sections: Record<string, "pinned" | "active" | "settled"> = {
    p1: "pinned",
    p2: "pinned",
    a1: "active",
    a2: "active",
    a3: "active",
    hidden: "active",
  };
  const sectionOf = (key: string) => sections[key];
  const pinnedOrder = ["p1", "p2"];
  const activeOrder = ["a1", "hidden", "a2", "a3"];

  it("moves an unpinned row among its peers, keeping hidden rows in place", () => {
    expect(
      planFlatSidebarMove({
        visibleAfter: ["p1", "p2", "a3", "a1", "a2"],
        movedKey: "a3",
        movedSection: "active",
        sectionOf,
        pinnedOrder,
        activeOrder,
      }),
    ).toEqual({ section: "active", pinnedOrder, activeOrder: ["a3", "a1", "hidden", "a2"] });
    expect(
      planFlatSidebarMove({
        visibleAfter: ["p1", "p2", "a1", "a3", "a2"],
        movedKey: "a3",
        movedSection: "active",
        sectionOf,
        pinnedOrder,
        activeOrder,
      })?.activeOrder,
    ).toEqual(["a1", "a3", "hidden", "a2"]);
  });
  it("dropping between pins pins the row; dropping below the pins unpins it", () => {
    expect(
      planFlatSidebarMove({
        visibleAfter: ["p1", "a2", "p2", "a1", "a3"],
        movedKey: "a2",
        movedSection: "active",
        sectionOf,
        pinnedOrder,
        activeOrder,
      }),
    ).toEqual({ section: "pinned", pinnedOrder: ["p1", "a2", "p2"], activeOrder });
    expect(
      planFlatSidebarMove({
        visibleAfter: ["p2", "a1", "p1", "a2", "a3"],
        movedKey: "p1",
        movedSection: "pinned",
        sectionOf,
        pinnedOrder,
        activeOrder,
      })?.section,
    ).toBe("active");
  });
  it("on the seam between the blocks a row keeps its own block", () => {
    const pinnedAtSeam = planFlatSidebarMove({
      visibleAfter: ["p2", "p1", "a1", "a2", "a3"],
      movedKey: "p1",
      movedSection: "pinned",
      sectionOf,
      pinnedOrder,
      activeOrder,
    });
    expect(pinnedAtSeam).toEqual({ section: "pinned", pinnedOrder: ["p2", "p1"], activeOrder });
    expect(
      planFlatSidebarMove({
        visibleAfter: ["p1", "p2", "a3", "a1", "a2"],
        movedKey: "a3",
        movedSection: "active",
        sectionOf,
        pinnedOrder,
        activeOrder,
      })?.section,
    ).toBe("active");
  });
  it("keyboard and menu moves never cross the seam", () => {
    expect(
      planFlatSidebarMove({
        visibleAfter: ["p1", "a1", "p2", "a2", "a3"],
        movedKey: "a1",
        movedSection: "active",
        sectionOf,
        pinnedOrder,
        activeOrder,
        keepSection: true,
      })?.section,
    ).toBe("active");
  });
  it("feeds the existing drop planner: first arrangement writes all keys, later moves write one", () => {
    const target = planFlatSidebarMove({
      visibleAfter: ["p1", "p2", "a3", "a1", "a2"],
      movedKey: "a3",
      movedSection: "active",
      sectionOf,
      pinnedOrder,
      activeOrder,
    })!;
    const drop = (keys: ReadonlyMap<string, string | null>, order = activeOrder) =>
      planSidebarThreadDrop({
        activeKey: "a3",
        activeSection: "active",
        target,
        pinnedOrder,
        pinnedKeysById: new Map(),
        activeOrder: order,
        activeKeysById: keys,
      });
    // "Needs attention" never stored an order: the shown order becomes My order in one go.
    const first = drop(new Map(activeOrder.map((key) => [key, null])));
    expect(first.kind).toBe("move-active");
    if (first.kind !== "move-active") return;
    expect(first.assignments.map(({ id }) => id)).toEqual(["a3", "a1", "hidden", "a2"]);
    // Once placed, moving one row writes only that row.
    const keyed = new Map(first.assignments.map(({ id, orderKey }) => [id, orderKey] as const));
    const again = planSidebarThreadDrop({
      activeKey: "a2",
      activeSection: "active",
      target: { section: "active", pinnedOrder, activeOrder: ["a2", "a3", "a1", "hidden"] },
      pinnedOrder,
      pinnedKeysById: new Map(),
      activeOrder: ["a3", "a1", "hidden", "a2"],
      activeKeysById: keyed,
    });
    expect(again.kind === "move-active" && again.assignments.map(({ id }) => id)).toEqual(["a2"]);
  });
});

describe("moveFlatSidebarRow", () => {
  const sectionOf = (key: string): "pinned" | "active" =>
    key.startsWith("p") ? "pinned" : "active";
  const visible = ["p1", "p2", "a1", "a2", "a3"];
  it("steps up and down within the block and stops at its edges", () => {
    expect(moveFlatSidebarRow({ visible, key: "a2", direction: "up", sectionOf })).toEqual([
      "p1",
      "p2",
      "a2",
      "a1",
      "a3",
    ]);
    expect(moveFlatSidebarRow({ visible, key: "a2", direction: "down", sectionOf })).toEqual([
      "p1",
      "p2",
      "a1",
      "a3",
      "a2",
    ]);
    expect(moveFlatSidebarRow({ visible, key: "a1", direction: "up", sectionOf })).toBeNull();
    expect(moveFlatSidebarRow({ visible, key: "p2", direction: "down", sectionOf })).toBeNull();
  });
  it("Move to top goes to the top of the row's own block", () => {
    expect(moveFlatSidebarRow({ visible, key: "a3", direction: "top", sectionOf })).toEqual([
      "p1",
      "p2",
      "a3",
      "a1",
      "a2",
    ]);
    expect(moveFlatSidebarRow({ visible, key: "p1", direction: "top", sectionOf })).toBeNull();
  });
});
