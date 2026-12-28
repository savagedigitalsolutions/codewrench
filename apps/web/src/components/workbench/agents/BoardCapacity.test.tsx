// @vitest-environment jsdom
import type { DirectorItem, WorkspaceAgent } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeBoard, makeItem } from "@t3tools/shared/director2Fixtures";
import { BoardCapacity } from "./BoardCapacity";
import { buttonNamed, fakeCommand, typeInto } from "./director2.testUtils";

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

const agent = (id: string, instanceId?: string): WorkspaceAgent =>
  ({
    profile: {
      id,
      name: id,
      modelSelection: instanceId ? { instanceId, model: "gemini-4-neon" } : null,
    },
  }) as unknown as WorkspaceAgent;

const running = (id: string): DirectorItem =>
  makeItem({ id: id as DirectorItem["id"], state: "running" });

const queued = (id: string): DirectorItem =>
  makeItem({ id: id as DirectorItem["id"], state: "queued" });

it("shows live slot utilization, RAM gate, and provider spread across active agents", () => {
  const board = makeBoard({
    limits: { globalConcurrency: 10, dailyBudgetUsd: 20, hostMemoryAdmissionPercent: 90 },
    items: [running("item_1"), running("item_2"), queued("item_3")],
  });
  const agents = [
    agent("a1", "antigravity_3"),
    agent("a2", "antigravity_3"),
    agent("a3", "antigravity_2"),
    agent("a4", "local"),
  ];
  act(() =>
    root.render(<BoardCapacity board={board} agents={agents} command={fakeCommand(board)} />),
  );
  expect(container.querySelector("h3")!.textContent).toBe("Fleet Capacity");
  expect(container.textContent).toContain("2 of 10 slots active");
  expect(container.textContent).toContain("1 queued");
  expect(container.textContent).toContain("RAM gate 90%");
  const pills = [...container.querySelectorAll("[data-wb-d2-provider-spread] li")].map(
    (li) => li.textContent,
  );
  expect(pills).toEqual(["antigravity_32", "antigravity_21", "local1"]);
});

it("updates globalConcurrency when the parallel limit select changes", async () => {
  const board = makeBoard({
    limits: { globalConcurrency: 6, dailyBudgetUsd: 20, hostMemoryAdmissionPercent: 90 },
  });
  const command = fakeCommand(board);
  act(() => root.render(<BoardCapacity board={board} agents={[]} command={command} />));
  const select = container.querySelector<HTMLSelectElement>("select")!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    setter.call(select, "10");
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(command.run).toHaveBeenCalledWith(
    { _tag: "board.update", globalConcurrency: 10 },
    expect.objectContaining({ key: "board:capacity" }),
  );
});

it("saves a valid RAM admission threshold and blocks out-of-range values", async () => {
  const board = makeBoard({
    limits: { globalConcurrency: 10, dailyBudgetUsd: 20, hostMemoryAdmissionPercent: 90 },
  });
  const command = fakeCommand(board);
  act(() => root.render(<BoardCapacity board={board} agents={[]} command={command} />));
  const input = container.querySelector<HTMLInputElement>("input")!;
  expect(buttonNamed(container, "Save")!.disabled).toBe(true);
  typeInto(input, "49");
  expect(buttonNamed(container, "Save")!.disabled).toBe(true);
  typeInto(input, "100");
  expect(buttonNamed(container, "Save")!.disabled).toBe(true);
  typeInto(input, "85");
  expect(buttonNamed(container, "Save")!.disabled).toBe(false);
  await act(async () => buttonNamed(container, "Save")!.click());
  expect(command.run).toHaveBeenCalledWith(
    { _tag: "board.update", hostMemoryAdmissionPercent: 85 },
    expect.objectContaining({ key: "board:capacity" }),
  );
});
