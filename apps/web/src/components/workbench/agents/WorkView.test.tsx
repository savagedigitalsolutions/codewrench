// @vitest-environment jsdom
import type { DirectorInitiativeId, DirectorItemId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeBoard, makeInitiative, makeItem } from "@t3tools/shared/director2Fixtures";
import { buttonNamed, chooseOption, fakeCommand, profile, typeInto } from "./director2.testUtils";
import { WorkView } from "./WorkView";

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

const desk = profile("agent-desk", "Client Delivery Desk");
const seo = profile("agent-seo", "SEO");
const profiles = new Map([
  [desk.id, desk],
  [seo.id, seo],
]);

const board = makeBoard({
  initiatives: [
    makeInitiative({ id: "inbox" as DirectorInitiativeId, title: "Clear the inbox" }),
    makeInitiative({ id: "rank" as DirectorInitiativeId, title: "Rank for wedding films" }),
  ],
  items: [
    makeItem({
      id: "reply" as DirectorItemId,
      initiativeId: "inbox" as DirectorInitiativeId,
      title: "Reply to Jo",
      state: "failed",
      lastError: "The mailbox did not answer.",
    }),
    makeItem({
      id: "audit" as DirectorItemId,
      initiativeId: "rank" as DirectorInitiativeId,
      title: "Audit the films page",
      laneAgentId: "agent-seo",
      state: "done",
      acceptance: [{ kind: "pr_merged", target: "https://github.com/o/r/pull/7" }],
    }),
  ],
});

function renderWork(overrides: Partial<Parameters<typeof WorkView>[0]> = {}) {
  const props: Parameters<typeof WorkView>[0] = {
    environmentId: "env-1" as never,
    board,
    boardLoading: false,
    boardError: null,
    onRetryBoard: vi.fn(),
    command: fakeCommand(board),
    profiles,
    team: [desk, seo],
    agentFilter: null,
    onAgentFilter: vi.fn(),
    onOpen: vi.fn(),
    threads: new Map(),
    tasks: <p>Other tasks here</p>,
    ...overrides,
  };
  act(() => root.render(<WorkView {...props} />));
  return props;
}

const outcomeTitles = () =>
  [...container.querySelectorAll("[data-wb-d2-outcome] h3")].map((h) => h.textContent);

it("groups work under each outcome, with its proof, and keeps the other tasks below", () => {
  renderWork();
  expect(outcomeTitles()).toEqual(["Clear the inbox", "Rank for wedding films"]);
  const audit = container.querySelector("[aria-label='Audit the films page, Done']")!;
  expect(audit.textContent).toContain("PR merged");
  expect(audit.textContent).toContain("(proved)");
  expect(container.textContent).toContain("The mailbox did not answer.");
  expect(container.textContent).toContain("Other tasks here");
});

it("filters to one agent's work", () => {
  const props = renderWork();
  chooseOption(container.querySelector("select")!, "agent-seo");
  expect(props.onAgentFilter).toHaveBeenCalledWith("agent-seo");

  renderWork({ agentFilter: "agent-seo" });
  expect(outcomeTitles()).toEqual(["Rank for wedding films"]);
  // Adding outcomes is for everyone's view only.
  expect(container.querySelector("[data-wb-d2-new-outcome]")).toBeNull();
});

it("retries failed work and hands work to another agent", async () => {
  const command = fakeCommand(board);
  renderWork({ command });
  const reply = container.querySelector<HTMLElement>("[aria-label='Reply to Jo, Failed']")!;
  await act(async () => buttonNamed(reply, "Retry")!.click());
  expect(command.run).toHaveBeenCalledWith(
    { _tag: "item.retry", itemId: "reply" },
    expect.objectContaining({ failure: "Could not retry it" }),
  );

  const audit = container.querySelector<HTMLElement>("[aria-label='Audit the films page, Done']")!;
  // Finished work cannot be moved.
  expect(buttonNamed(audit, "Reassign")).toBeUndefined();

  const queued = makeItem({ id: "draft" as DirectorItemId, title: "Draft the reply" });
  renderWork({ command, board: makeBoard({ ...board, items: [queued] }) });
  const card = container.querySelector<HTMLElement>("[aria-label='Draft the reply, Up next']")!;
  act(() => buttonNamed(card, "Reassign")!.click());
  await act(async () => chooseOption(card.querySelector("select")!, "agent-seo"));
  expect(command.run).toHaveBeenLastCalledWith(
    { _tag: "item.reassign", itemId: "draft", laneAgentId: "agent-seo" },
    expect.objectContaining({ success: "Handed to SEO" }),
  );
});

it("adds an outcome and clears the box once it is saved", async () => {
  const command = fakeCommand(board);
  renderWork({ command });
  const input = container.querySelector<HTMLInputElement>("[data-wb-d2-new-outcome] input")!;
  typeInto(input, "  Launch the new gallery  ");
  await act(async () => buttonNamed(container, "Add outcome")!.click());
  expect(command.run).toHaveBeenCalledWith(
    { _tag: "initiative.create", title: "Launch the new gallery" },
    expect.objectContaining({ success: "Outcome added" }),
  );
  expect(input.value).toBe("");
});

it("keeps a suggestion put aside visible under its outcome, with a way to bring it back", () => {
  window.localStorage.clear();
  const suggestionBoard = makeBoard({
    mode: "shadow",
    initiatives: [makeInitiative({ id: "inbox" as DirectorInitiativeId })],
    items: [
      makeItem({
        id: "draft" as DirectorItemId,
        initiativeId: "inbox" as DirectorInitiativeId,
        title: "Draft the reply",
      }),
    ],
  });
  renderWork({ board: suggestionBoard, command: fakeCommand(suggestionBoard) });
  const card = () => container.querySelector<HTMLElement>("[aria-label^='Draft the reply']")!;
  act(() => buttonNamed(card(), "Not Now")!.click());
  expect(buttonNamed(card(), "Do It")).toBeUndefined();
  act(() => buttonNamed(card(), "Bring Back")!.click());
  expect(buttonNamed(card(), "Do It")).toBeDefined();
});

it("says under the title what a piece of work is waiting on, once", () => {
  const items = [
    makeItem({
      id: "stuck" as DirectorItemId,
      title: "Write the page",
      state: "running",
      threadId: "thread-stuck" as never,
    }),
    makeItem({
      id: "held" as DirectorItemId,
      title: "Post it",
      state: "queued",
      holdReason: "waiting_for_slot",
    }),
    makeItem({ id: "fine" as DirectorItemId, title: "Check links", state: "running" }),
  ];
  renderWork({
    board: makeBoard({ items }),
    threads: new Map([
      ["thread-stuck", { runtime: { status: "failed", lastErrorClass: "permission_error" } }],
    ]),
  });
  const lines = [...container.querySelectorAll("[data-wb-d2-waiting-on]")].map(
    (line) => line.textContent,
  );
  // The held item already says "Waiting for a free slot" in its own line.
  expect(lines).toEqual(["Stopped: sign-in expired"]);
  expect(container.textContent?.match(/Waiting for a free slot/g)).toHaveLength(1);
});
