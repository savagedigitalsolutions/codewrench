// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { DirectorSwitches } from "./DirectorSwitches";

const save = vi.fn(async () => true);
vi.mock("./useDirector2", () => ({
  useDirector2Settings: () => ({
    value: {
      enabled: true,
      shadow: false,
      computers: false,
      sharedBrowser: false,
      hostControlMac: false,
      hostControlWindows: false,
      voiceDirectorCall: false,
      scoutThreads: false,
      scoutLeads: false,
      scoutHealth: false,
      scoutGoals: false,
      scoutDryRun: true,
      sessionSweep: { mode: "dry_run" },
      accountRebalance: true,
      stopSecondRead: true,
    },
    supported: true,
  }),
  useSaveDirector2Settings: () => save,
}));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  save.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const switchFor = (label: string) =>
  [...container.querySelectorAll<HTMLElement>("[role=switch]")].find(
    (el) => document.getElementById(el.getAttribute("aria-labelledby")!)?.textContent === label,
  )!;

it("names every switch with what it costs, and saves a change on the whole group", async () => {
  act(() =>
    root.render(
      <DirectorSwitches environmentId={"env-1" as never} connected onRunSetup={vi.fn()} />,
    ),
  );
  expect(container.querySelectorAll("[role=switch]")).toHaveLength(15);
  expect(container.textContent).toContain("it asks you each time, and Esc stops it");
  expect(switchFor("New Director").getAttribute("aria-checked")).toBe("true");
  expect(switchFor("Move Owners Off Full Accounts").getAttribute("aria-checked")).toBe("true");
  expect(switchFor("Smart Second Read").getAttribute("aria-checked")).toBe("true");

  await act(async () => switchFor("Act on Session Findings").click());
  expect(save).toHaveBeenCalledWith(expect.anything(), { sessionSweep: { mode: "act" } });
  await act(async () => switchFor("Call the Director").click());
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({ enabled: true, voiceDirectorCall: false }),
    { voiceDirectorCall: true },
  );
});

it("asks before letting agents control your Mac, and does nothing if you say no", async () => {
  vi.stubGlobal(
    "confirm",
    vi.fn(() => false),
  );
  act(() =>
    root.render(
      <DirectorSwitches environmentId={"env-1" as never} connected onRunSetup={vi.fn()} />,
    ),
  );
  await act(async () => switchFor("Let agents control your Mac").click());
  expect(window.confirm).toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});
