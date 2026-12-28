import { expect, it } from "vite-plus/test";

import { computerTrustControl, computerTrustDescription } from "./ComputerTrustSettings.logic";

it("never says control starts without asking unless trust is on", () => {
  const off = { signedIn: true, others: 0 } as const;
  expect(computerTrustDescription({ ...off, state: "on" }, "Home")).toContain(
    "Work you start on Home can control this computer without asking each time.",
  );
  for (const status of [
    { ...off, state: "unavailable" },
    { ...off, state: "suspended", signedIn: false },
    { ...off, state: "off", signedIn: false },
  ] as const) {
    expect(computerTrustDescription(status, "Home")).toMatch(/Agents ask|agents ask/u);
  }
});

it("says what still asks, both before and after trust is turned on", () => {
  for (const state of ["on", "off"] as const) {
    const text = computerTrustDescription({ state, signedIn: true, others: 0 }, "Home");
    expect(text).toContain("It still asks before Send, Pay, Delete or Publish.");
    expect(text).toContain(
      "Scheduled tasks, background agents and terminals still ask every time.",
    );
  }
});

it("says what this computer is missing, also when nobody is signed in", () => {
  for (const [needs, text] of [
    [
      "newer_controls",
      "Trust needs the newer computer controls, which this computer does not have",
    ],
    ["macos_14", "Trust needs macOS 14 or later"],
  ] as const) {
    const status = { state: "unavailable", signedIn: false, others: 1, needs } as const;
    expect(computerTrustDescription(status, "Home")).toContain(text);
    expect(computerTrustDescription(status, "Home")).toContain("keeps asking each time");
  }
});

it("says why nothing happens right after Not Now", () => {
  const status = { state: "off", signedIn: true, others: 0, coolingDown: true } as const;
  expect(computerTrustDescription(status, "Home")).toContain("Not Now");
});

it("blames the computer controls only for what they answered", () => {
  const waiting = { state: "unavailable", signedIn: true, others: 0 } as const;
  for (const [helper, text] of [
    ["checking", "Checking"],
    ["no_answer", "did not answer"],
    ["not_running", "did not start or have stopped"],
  ] as const) {
    const description = computerTrustDescription({ ...waiting, helper }, "Home");
    expect(description).toContain(text);
    expect(description).toMatch(/[Aa]gents ask/u);
    expect(description).not.toContain("newer");
  }
});

it("keeps saved trust that is not in use removable, and never shows it as on", () => {
  for (const reason of [
    { needs: "newer_controls" },
    { needs: "macos_14" },
    { helper: "checking" },
    { helper: "not_running" },
    {},
  ] as const) {
    const status = { state: "unavailable", signedIn: true, others: 1, ...reason } as const;
    const unsaved = computerTrustDescription(status, "Home");
    expect(computerTrustDescription({ ...status, saved: true }, "Home")).toBe(
      `Trust is saved for Home but not in use. ${unsaved}`,
    );
    expect(computerTrustControl({ ...status, saved: true })).toEqual({
      turnOff: true,
      toggle: null,
    });
    expect(computerTrustControl(status)).toEqual({
      turnOff: false,
      toggle: { checked: false, usable: false },
    });
  }
});

it("lets trust saved for another connection be turned off beside a switch that stays off", () => {
  for (const signedIn of [true, false]) {
    const status = { state: "off", signedIn, others: 0 } as const;
    const saved = { ...status, saved: true };
    expect(computerTrustControl(saved)).toEqual({
      turnOff: true,
      toggle: { checked: false, usable: signedIn },
    });
    expect(computerTrustDescription(saved, "Home")).toBe(
      `Trust is saved for another connection to Home, not for this one. ${computerTrustDescription(status, "Home")}`,
    );
  }
});

it("lets the switch ask only where trust can be given, and always turn off", () => {
  const status = { signedIn: true, others: 0 } as const;
  expect(computerTrustControl({ ...status, state: "off" })).toEqual({
    turnOff: false,
    toggle: { checked: false, usable: true },
  });
  expect(computerTrustControl({ ...status, state: "off", signedIn: false })).toEqual({
    turnOff: false,
    toggle: { checked: false, usable: false },
  });
  for (const state of ["on", "suspended"] as const) {
    expect(computerTrustControl({ ...status, state, signedIn: false })).toEqual({
      turnOff: false,
      toggle: { checked: true, usable: true },
    });
  }
});
