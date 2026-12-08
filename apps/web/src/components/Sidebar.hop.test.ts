// Owner, 2026-10-27: "Can I also use the up and down arrow keys to hop between sessions on the side bar?"
import { describe, expect, it } from "vite-plus/test";

import { hopSidebarRow, resolveSidebarRovingKey, resolveSidebarRowArrowKey } from "./Sidebar.logic";

const key = (overrides: Partial<Parameters<typeof resolveSidebarRowArrowKey>[0]> = {}) => ({
  key: "ArrowDown",
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  ...overrides,
});

describe("sidebar arrow keys", () => {
  it("plain arrows hop, Alt+arrows place, and any other modifier does nothing", () => {
    expect(resolveSidebarRowArrowKey(key())).toEqual({ action: "hop", direction: "down" });
    expect(resolveSidebarRowArrowKey(key({ key: "ArrowUp" }))).toEqual({
      action: "hop",
      direction: "up",
    });
    expect(resolveSidebarRowArrowKey(key({ altKey: true }))).toEqual({
      action: "move",
      direction: "down",
    });
    for (const modifier of ["ctrlKey", "metaKey", "shiftKey"] as const) {
      expect(resolveSidebarRowArrowKey(key({ [modifier]: true }))).toBeNull();
      expect(resolveSidebarRowArrowKey(key({ [modifier]: true, altKey: true }))).toBeNull();
    }
    expect(resolveSidebarRowArrowKey(key({ key: "ArrowLeft" }))).toBeNull();
    expect(resolveSidebarRowArrowKey(key({ key: "j" }))).toBeNull();
  });

  it("hops one row at a time in the drawn order, scoped by environment, without wrapping", () => {
    // Pins first, then My order; two environments share a thread id.
    const drawn = ["env-a:pin", "env-b:same", "env-a:same", "env-a:last"];
    expect(hopSidebarRow(drawn, "env-a:pin", "down")).toBe("env-b:same");
    expect(hopSidebarRow(drawn, "env-b:same", "down")).toBe("env-a:same");
    expect(hopSidebarRow(drawn, "env-a:same", "up")).toBe("env-b:same");
    // Ends stay put.
    expect(hopSidebarRow(drawn, "env-a:pin", "up")).toBeNull();
    expect(hopSidebarRow(drawn, "env-a:last", "down")).toBeNull();
    // A row the filter hid is not a starting point.
    expect(hopSidebarRow(drawn, "env-a:hidden", "down")).toBeNull();
  });

  it("keeps one tab stop: the row last focused, else the open session, else the first", () => {
    const drawnKeys = ["a", "b", "c"];
    expect(resolveSidebarRovingKey({ drawnKeys, focusedKey: "c", activeKey: "b" })).toBe("c");
    expect(resolveSidebarRovingKey({ drawnKeys, focusedKey: null, activeKey: "b" })).toBe("b");
    // A focused row the filter removed falls back to the open session, then the first row.
    expect(resolveSidebarRovingKey({ drawnKeys, focusedKey: "gone", activeKey: "b" })).toBe("b");
    expect(resolveSidebarRovingKey({ drawnKeys, focusedKey: null, activeKey: "x" })).toBe("a");
    expect(
      resolveSidebarRovingKey({ drawnKeys: [], focusedKey: null, activeKey: null }),
    ).toBeNull();
  });
});
