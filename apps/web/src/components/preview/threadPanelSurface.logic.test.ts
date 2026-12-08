import type { ComputerListResult, ComputerStatus } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { threadBrowserComputer } from "../computers/computers.logic";
import {
  agentUsesDeviceBrowser,
  computerPanelNotice,
  isDevServerUrl,
  panelComputerState,
  panelRefreshMs,
  panelSurface,
  SHARED_BROWSER_PANEL_LABEL,
  sharedBrowserPanelLabel,
  type PanelSurfaceChoice,
} from "./threadPanelSurface.logic";

const computerCard = (id: string) => ({ id, computerAgentId: "secret-thread:t" });
const tabCard = (id: string) => ({ id, computerAgentId: null });
const base = {
  hasComputer: true,
  deviceBrowserAvailable: true,
  signInCards: [],
  choice: null,
  activeTabUrl: null,
};

describe("panelSurface", () => {
  it("keeps the local browser for a thread with no computer", () => {
    expect(panelSurface({ ...base, hasComputer: false })).toBe("device");
  });

  it("leads with the computer, even over a working local tab", () => {
    expect(panelSurface({ ...base, activeTabUrl: "https://www.instagram.com/" })).toBe("computer");
  });

  it("keeps a dev server local, since the computer cannot reach it", () => {
    expect(panelSurface({ ...base, activeTabUrl: "http://localhost:5173/" })).toBe("device");
  });

  it("honours the owner's own pick", () => {
    const choice = { surface: "device" as const, knownCardIds: [] };
    expect(panelSurface({ ...base, choice })).toBe("device");
  });

  it("moves to the computer when a sign-in the owner has not seen arrives", () => {
    const choice = { surface: "device" as const, knownCardIds: ["old"] };
    expect(panelSurface({ ...base, choice, signInCards: [computerCard("new")] })).toBe("computer");
    // The dev-server rule gives way too: the owner has to see where to sign in.
    expect(
      panelSurface({
        ...base,
        signInCards: [computerCard("new")],
        activeTabUrl: "http://localhost:5173/",
      }),
    ).toBe("computer");
  });

  it("lets the owner stay on the local browser with a card they already saw", () => {
    const choice = { surface: "device" as const, knownCardIds: ["seen"] };
    expect(panelSurface({ ...base, choice, signInCards: [computerCard("seen")] })).toBe("device");
  });

  it("follows a sign-in waiting in a tab on this device", () => {
    expect(panelSurface({ ...base, signInCards: [tabCard("tab")] })).toBe("device");
  });

  it("has only the computer to show where there is no local browser", () => {
    expect(
      panelSurface({
        ...base,
        deviceBrowserAvailable: false,
        choice: { surface: "device", knownCardIds: [] },
      }),
    ).toBe("computer");
  });
});

describe("agentUsesDeviceBrowser", () => {
  it("is true only for a card on a tab, so the warning is not a false one", () => {
    expect(agentUsesDeviceBrowser([tabCard("a")])).toBe(true);
    expect(agentUsesDeviceBrowser([computerCard("a")])).toBe(false);
    expect(agentUsesDeviceBrowser([])).toBe(false);
  });
});

describe("isDevServerUrl", () => {
  it.each([
    ["http://localhost:3000/", true],
    ["http://127.0.0.1:8080/a", true],
    ["http://192.168.1.20:5173/", true],
    ["https://www.instagram.com/", false],
    ["about:blank", false],
    ["not a url", false],
  ])("%s", (url, expected) => {
    expect(isDevServerUrl(url)).toBe(expected);
  });

  it("is false before a tab has an address", () => {
    expect(isDevServerUrl(null)).toBe(false);
  });
});

const status = (agentId: string, state: ComputerStatus["state"]): ComputerStatus => ({
  agentId,
  computerId: agentId,
  state,
  storage: "dataset",
  lastActiveAt: null,
  humanInControl: false,
  viewers: 0,
});
const list = (overrides: Partial<ComputerListResult> = {}): ComputerListResult => ({
  enabled: true,
  setupNeeded: null,
  maxRunning: 4,
  computers: [],
  ...overrides,
});
const stateOf = (input: Partial<Parameters<typeof panelComputerState>[0]>) =>
  panelComputerState({ list: null, listError: null, agentId: "a", starting: false, ...input });

describe("panelComputerState", () => {
  it("is loading until the first read, and says so if that read fails", () => {
    expect(stateOf({})).toEqual({ kind: "loading" });
    expect(stateOf({ listError: "No server" })).toEqual({ kind: "failed", message: "No server" });
  });

  it("reports each state of the thread's own computer", () => {
    for (const state of ["running", "starting", "stopped", "unhealthy"] as const) {
      expect(stateOf({ list: list({ computers: [status("a", state)] }) })).toEqual({ kind: state });
    }
  });

  it("has no computer yet when the list does not name it", () => {
    expect(stateOf({ list: list({ computers: [status("other", "running")] }) })).toEqual({
      kind: "absent",
    });
  });

  it("says computers are off rather than showing a stale one", () => {
    expect(
      stateOf({ list: list({ enabled: false, computers: [status("a", "running")] }) }),
    ).toEqual({ kind: "off" });
  });

  it("passes on what the server needs set up", () => {
    expect(stateOf({ list: list({ setupNeeded: "Build the image." }) })).toEqual({
      kind: "setup",
      message: "Build the image.",
    });
  });

  it("keeps a running computer watchable through setup trouble and a failed refresh", () => {
    const computers = [status("a", "running")];
    expect(stateOf({ list: list({ computers, setupNeeded: "x" }) })).toEqual({ kind: "running" });
    expect(stateOf({ list: list({ computers }), listError: "x" })).toEqual({ kind: "running" });
  });

  it("does not trust an old stopped state after a failed refresh", () => {
    expect(
      stateOf({ list: list({ computers: [status("a", "stopped")] }), listError: "x" }),
    ).toEqual({ kind: "failed", message: "x" });
  });

  it("shows a start in progress before the list catches up", () => {
    expect(stateOf({ list: list(), starting: true })).toEqual({ kind: "starting" });
  });
});

describe("computerPanelNotice", () => {
  it("never leaves the owner without words, and offers a way on from a dead end", () => {
    const states = [
      { kind: "loading" },
      { kind: "starting" },
      { kind: "absent" },
      { kind: "stopped" },
      { kind: "unhealthy" },
      { kind: "off" },
      { kind: "setup", message: "Build the image." },
      { kind: "failed", message: "No server." },
    ] as const;
    for (const state of states) {
      const notice = computerPanelNotice(state);
      expect(notice.title.length).toBeGreaterThan(0);
      expect(notice.detail.length).toBeGreaterThan(0);
      expect(notice.busy || notice.action !== null).toBe(true);
    }
  });

  it("shows the server's own words for setup and failures", () => {
    expect(computerPanelNotice({ kind: "setup", message: "Build it." }).detail).toBe("Build it.");
    expect(computerPanelNotice({ kind: "failed", message: "Gone." }).detail).toBe("Gone.");
  });
});

describe("panelRefreshMs", () => {
  it("reads quickly only while the owner is watching something change", () => {
    expect(panelRefreshMs(false, "starting")).toBeGreaterThan(panelRefreshMs(true, "running"));
    expect(panelRefreshMs(true, "starting")).toBeLessThan(panelRefreshMs(true, "running"));
    expect(panelRefreshMs(true, "unhealthy")).toBe(panelRefreshMs(true, "starting"));
  });
});

/** What a thread's panel shows, the way PreviewPanel and useThreadComputer put it together. */
const threadPanel = (input: {
  readonly sharedBrowser: boolean;
  readonly activeTabUrl: string | null;
  readonly signInCards?: ReadonlyArray<{
    readonly id: string;
    readonly computerAgentId: string | null;
  }>;
  readonly choice?: PanelSurfaceChoice | null;
  readonly ownComputer?: boolean;
}) => {
  const signInCards = input.signInCards ?? [];
  const agentId = threadBrowserComputer({
    threadId: "t",
    ownerAgentId: null,
    signInCards,
    computers: input.ownComputer === true ? [status("secret-thread:t", "running")] : [],
    sharedBrowser: input.sharedBrowser,
    activeTabUrl: input.activeTabUrl,
  });
  const surface = panelSurface({
    hasComputer: agentId !== null,
    deviceBrowserAvailable: true,
    signInCards,
    choice: input.choice ?? null,
    activeTabUrl: input.activeTabUrl,
  });
  return { surface, agentId, label: sharedBrowserPanelLabel({ surface, agentId }) };
};

describe("a thread's panel with the shared browser", () => {
  it("opens on the shared browser for a web page, labelled for what it is", () => {
    expect(
      threadPanel({ sharedBrowser: true, activeTabUrl: "https://www.instagram.com/" }),
    ).toEqual({
      surface: "computer",
      agentId: "shared-browser",
      label: "Shared browser: sign-ins here work for every thread",
    });
    // Even when the thread also has a computer of its own.
    expect(
      threadPanel({
        sharedBrowser: true,
        activeTabUrl: "https://www.instagram.com/",
        ownComputer: true,
      }).agentId,
    ).toBe("shared-browser");
  });

  it("keeps a dev server as before", () => {
    expect(threadPanel({ sharedBrowser: true, activeTabUrl: "http://localhost:5173/" })).toEqual({
      surface: "device",
      agentId: null,
      label: null,
    });
    expect(
      threadPanel({
        sharedBrowser: true,
        activeTabUrl: "http://localhost:5173/",
        ownComputer: true,
      }),
    ).toEqual({ surface: "device", agentId: "secret-thread:t", label: null });
  });

  it("lets a waiting sign-in card win", () => {
    expect(
      threadPanel({
        sharedBrowser: true,
        activeTabUrl: "https://www.instagram.com/",
        signInCards: [computerCard("card")],
      }),
    ).toEqual({ surface: "computer", agentId: "secret-thread:t", label: null });
    expect(
      threadPanel({
        sharedBrowser: true,
        activeTabUrl: "https://www.instagram.com/",
        signInCards: [tabCard("card")],
      }).surface,
    ).toBe("device");
  });

  it("lets the owner's own pick of this device win", () => {
    expect(
      threadPanel({
        sharedBrowser: true,
        activeTabUrl: "https://www.instagram.com/",
        choice: { surface: "device", knownCardIds: [] },
      }),
    ).toEqual({ surface: "device", agentId: "shared-browser", label: null });
  });

  it("changes nothing with the switch off", () => {
    expect(
      threadPanel({ sharedBrowser: false, activeTabUrl: "https://www.instagram.com/" }),
    ).toEqual({ surface: "device", agentId: null, label: null });
    expect(
      threadPanel({
        sharedBrowser: false,
        activeTabUrl: "https://www.instagram.com/",
        ownComputer: true,
      }),
    ).toEqual({ surface: "computer", agentId: "secret-thread:t", label: null });
  });

  it("labels only the shared browser", () => {
    expect(SHARED_BROWSER_PANEL_LABEL).toBe("Shared browser: sign-ins here work for every thread");
    expect(sharedBrowserPanelLabel({ surface: "device", agentId: "shared-browser" })).toBeNull();
    expect(sharedBrowserPanelLabel({ surface: "computer", agentId: "agent-1" })).toBeNull();
  });
});
