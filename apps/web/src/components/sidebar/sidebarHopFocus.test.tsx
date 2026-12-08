import { expect, it, vi, afterAll } from "vite-plus/test";

import { isSidebarHopFocus, markSidebarHopFocus } from "./sidebarHopFocus";

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body></body></html>");
vi.stubGlobal("document", dom.window.document);
vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
afterAll(() => {
  vi.unstubAllGlobals();
  dom.window.close();
});

it("marks a hopped-to row only until it loses focus", () => {
  const row = document.createElement("button");
  const other = document.createElement("button");
  document.body.append(row, other);
  expect(isSidebarHopFocus(row)).toBe(false);
  markSidebarHopFocus(row);
  row.focus();
  expect(isSidebarHopFocus(document.activeElement)).toBe(true);
  other.focus();
  expect(isSidebarHopFocus(row)).toBe(false);
  expect(isSidebarHopFocus(null)).toBe(false);
  row.remove();
  other.remove();
});
