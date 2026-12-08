// @vitest-environment jsdom
import type { DirectorLane } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeBoard } from "@t3tools/shared/director2Fixtures";
import { buttonNamed, fakeCommand, typeInto } from "./director2.testUtils";
import { BoardSpending } from "./BoardSpending";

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

const lane = (agentId: string, dailyCapUsd: number | null): DirectorLane => ({
  agentId,
  maxConcurrent: 1,
  dailyCapUsd,
  paused: false,
  computerId: null,
  spentTodayUsd: 1,
  updatedAt: "2026-11-17T00:00:00.000Z",
});

const input = () => container.querySelector<HTMLInputElement>("input")!;

it("shows the day's spend against the limit and what the agents' own limits add up to", () => {
  const board = makeBoard({
    spentTodayUsd: 12.5,
    lanes: [lane("a", 7), lane("b", 5), lane("c", null)],
  });
  act(() => root.render(<BoardSpending board={board} command={fakeCommand(board)} />));
  expect(container.querySelector("h3")!.textContent).toBe("Daily Spending");
  expect(container.textContent).toContain("of $20");
  expect(container.textContent).toContain("2 agents have their own limit, $12");
  expect(input().value).toBe("20");
});

it("saves a new limit for all agents as a board update", async () => {
  const board = makeBoard();
  const command = fakeCommand(board);
  act(() => root.render(<BoardSpending board={board} command={command} />));
  typeInto(input(), "40");
  await act(async () => buttonNamed(container, "Save")!.click());
  expect(command.run).toHaveBeenCalledWith(
    { _tag: "board.update", dailyBudgetUsd: 40 },
    expect.objectContaining({ key: "board:budget" }),
  );
});

it("clears the limit when the field is emptied and refuses a negative one", async () => {
  const board = makeBoard();
  const command = fakeCommand(board);
  act(() => root.render(<BoardSpending board={board} command={command} />));
  typeInto(input(), "-3");
  expect(buttonNamed(container, "Save")!.disabled).toBe(true);
  typeInto(input(), "");
  await act(async () => buttonNamed(container, "Save")!.click());
  expect(command.run).toHaveBeenCalledWith(
    { _tag: "board.update", dailyBudgetUsd: null },
    expect.anything(),
  );
});
