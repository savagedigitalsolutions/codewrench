// @vitest-environment jsdom
import type { WorkspaceAgent } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeBoard } from "@t3tools/shared/director2Fixtures";
import { buttonNamed, chooseOption, profile, typeInto } from "./director2.testUtils";
import { FirstRun } from "./FirstRun";

vi.mock("../VoiceDictation", () => ({ VoiceDictation: () => null }));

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

const agent = (id: string, name: string) =>
  ({ profile: profile(id, name), archivedAt: null }) as unknown as WorkspaceAgent;
const director = agent("agent-director", "Director");
const desk = agent("agent-desk", "Client Delivery Desk");
const unused = [agent("grok-1", "Lead Finder"), agent("grok-2", "Blog Writer")];

function renderFirstRun(overrides: Partial<Parameters<typeof FirstRun>[0]> = {}) {
  const props: Parameters<typeof FirstRun>[0] = {
    agents: [desk, director, ...unused],
    unusedAgents: unused,
    defaultDirectorId: null,
    suggestions: [
      { title: "Clear the correspondence backlog", source: "From a schedule that is stuck" },
    ],
    board: makeBoard({ directorAgentId: null }),
    onArchiveUnused: vi.fn(async () => 0),
    onTurnOn: vi.fn(async () => null),
    onCancel: vi.fn(),
    ...overrides,
  };
  act(() => root.render(<FirstRun {...props} />));
  return props;
}

const heading = () => container.querySelector("h2")!.textContent;
const next = () => act(() => buttonNamed(container, /^(Continue|Skip for now)$/)!.click());

it("walks the three screens and turns the Director on with what was chosen", async () => {
  const props = renderFirstRun();
  expect(heading()).toBe("Your team");
  // The agent called Director is picked for the job by default.
  expect(container.querySelector<HTMLSelectElement>("select")!.value).toBe("agent-director");
  expect(
    [...container.querySelectorAll("[aria-label='Unused agents'] li")].map((li) => li.textContent),
  ).toEqual(["Lead Finder", "Blog Writer"]);
  await act(async () => buttonNamed(container, "Archive all 2")!.click());
  expect(props.onArchiveUnused).toHaveBeenCalled();
  expect(container.textContent).toContain("Archived.");

  next();
  expect(heading()).toBe("What should the Director own?");
  expect(buttonNamed(container, "Skip for now")).toBeDefined();
  act(() => buttonNamed(container, "Add Clear the correspondence backlog")!.click());
  typeInto(
    container.querySelectorAll<HTMLInputElement>("[data-wb-d2-outcomes] input")[1]!,
    "Weekly SEO report",
  );
  // The suggestion is in, so it is not offered twice.
  expect(buttonNamed(container, "Add Clear the correspondence backlog")!.disabled).toBe(true);

  next();
  expect(heading()).toBe("Guardrails");
  expect(container.textContent).toContain("Messaging a client, by any route");
  typeInto(container.querySelector<HTMLInputElement>("input[type=number]")!, "35");
  chooseOption(container.querySelector<HTMLSelectElement>("select")!, "2");
  await act(async () => buttonNamed(container, "Turn on the Director")!.click());
  expect(props.onTurnOn).toHaveBeenCalledWith({
    directorAgentId: "agent-director",
    outcomes: ["Clear the correspondence backlog", "Weekly SEO report"],
    dailyBudgetUsd: 35,
    globalConcurrency: 2,
    suggestOnly: true,
  });
});

it("will not turn on with a spending limit that is not a number, and shows a save failure", async () => {
  const props = renderFirstRun({
    unusedAgents: [],
    onTurnOn: vi.fn(async () => "The Director's agent and limits were not saved. Try again."),
  });
  expect(container.textContent).toContain("Your team is tidy");
  next();
  next();
  const budget = container.querySelector<HTMLInputElement>("input[type=number]")!;
  typeInto(budget, "");
  expect(buttonNamed(container, "Turn on the Director")!.disabled).toBe(true);
  expect(container.textContent).toContain("Enter an amount of 0 or more.");
  typeInto(budget, "10");
  await act(async () => buttonNamed(container, "Turn on the Director")!.click());
  expect(props.onTurnOn).toHaveBeenCalled();
  expect(container.querySelector("[role=alert]")!.textContent).toBe(
    "The Director's agent and limits were not saved. Try again.",
  );
});
