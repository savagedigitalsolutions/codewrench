// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { AgentBriefCard } from "./AgentBriefCard";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const brief = {
  runId: "run-1",
  at: "2026-10-24T08:01:00.000Z",
  text: "- **SEO plan**: Rank check ran. Report is ready. Needs your OK.\nInbox: Nothing new.",
};

it("shows one line per task with the task named, and folds and unfolds", () => {
  act(() => root.render(<AgentBriefCard brief={brief} nowMs={Date.parse(brief.at) + 60_000} />));
  const items = [...container.querySelectorAll("li")];
  expect(items.map((item) => item.querySelector("strong")?.textContent)).toEqual([
    "SEO plan:",
    "Inbox:",
  ]);
  expect(items[0]?.textContent).toContain("Rank check ran. Report is ready. Needs your OK.");
  const list = container.querySelector("ul")!;
  const toggle = container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  expect(list.hidden).toBe(false);
  act(() => toggle.click());
  expect(list.hidden).toBe(true);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
});

it("starts folded when the brief is from yesterday", () => {
  act(() =>
    root.render(<AgentBriefCard brief={brief} nowMs={Date.parse(brief.at) + 20 * 3_600_000} />),
  );
  expect(container.querySelector("ul")!.hidden).toBe(true);
  expect(container.querySelector("button")!.textContent).toBe("Show");
});
