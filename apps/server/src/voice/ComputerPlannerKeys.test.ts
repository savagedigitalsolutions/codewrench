import { describe, expect, it } from "@effect/vitest";

import { HELPER_KEY_NAMES } from "../../../desktop/src/hostControl/helperProtocol.ts";
import {
  isLauncherChord,
  isReservedChord,
  KEY_ALIASES,
  MODIFIER_ALIASES,
  parseKeyCombo,
} from "../../../desktop/src/hostControl/hostControlActions.ts";
import type { PlannerScreen } from "./ComputerPlannerActions.ts";
import { isKnownKeys, isSystemKeys, KEY_NAMES, MODIFIER_NAMES } from "./ComputerPlannerKeys.ts";
import { isRiskyKeys } from "./ComputerPlannerRisk.ts";

const sorted = (names: Iterable<string>) => [...new Set(names)].toSorted();

describe("the desktop's key names", () => {
  it("are the ones the planner accepts, no more and no fewer", () => {
    const modifiers = Object.keys(MODIFIER_ALIASES);
    const keys = [...Object.keys(KEY_ALIASES), ...HELPER_KEY_NAMES].filter(
      (name) => !modifiers.includes(name),
    );
    expect(sorted(MODIFIER_NAMES)).toEqual(sorted(modifiers));
    expect(sorted(KEY_NAMES)).toEqual(sorted(keys));
  });

  it.each([
    ...[...KEY_NAMES, ...MODIFIER_NAMES].flatMap((name) => [name, name.toUpperCase()]),
    ...[...KEY_NAMES].map((name) => `cmd+shift+${name}`),
    "cmd + Return",
    "ctrl++",
    "ctrl+plus",
    "cmd+,",
    "alt+3",
  ])("are pressed by the desktop as written: %s", (keys) => {
    expect(isKnownKeys(keys)).toBe(true);
    expect(parseKeyCombo(keys)).not.toBeNull();
  });

  it.each(["cmd s", "cmd+shift", "cmd+s+d", "cmd+", "+cmd", "CR", "RET", "cmd++s", ""])(
    "are refused here whenever the desktop cannot read them: %s",
    (keys) => {
      expect(parseKeyCombo(keys)).toBeNull();
      expect(isKnownKeys(keys)).toBe(false);
    },
  );

  it.each([
    ["macos", "mac"],
    ["windows", "windows"],
  ] as const)("are refused as %s's own only where the desktop refuses them", (os, platform) => {
    const modifiers = [...MODIFIER_NAMES];
    const held = [
      "",
      ...modifiers.map((name) => `${name}+`),
      ...modifiers.flatMap((one) => modifiers.map((two) => `${one}+${two}+`)),
    ];
    const combos = [
      ...modifiers,
      ...held.flatMap((prefix) => [...KEY_NAMES, "d", "s"].map((key) => prefix + key)),
    ];
    const refused = combos.filter((keys) => isSystemKeys(keys, os));
    expect(refused).toEqual(
      expect.arrayContaining(["cmd+space", "win", "ctrl+alt+del", "ctrl+esc", "cmd+opt+esc"]),
    );
    const allowedByDesktop = refused.filter((keys) => {
      const chord = parseKeyCombo(keys);
      return chord !== null && !isReservedChord(chord) && !isLauncherChord(chord, platform);
    });
    expect(allowedByDesktop).toEqual([]);
  });

  it.each([
    ["macos", "mac"],
    ["windows", "windows"],
  ] as const)("are refused on %s wherever the desktop would refuse them", (os, platform) => {
    const modifiers = [...MODIFIER_NAMES];
    const held = [
      "",
      ...modifiers.map((name) => `${name}+`),
      ...modifiers.flatMap((one) => modifiers.map((two) => `${one}+${two}+`)),
      "ctrl+alt+shift+",
      "cmd+alt+shift+",
      "cmd+ctrl+shift+",
    ];
    const letters = [..."abcdefghijklmnopqrstuvwxyz0123456789"];
    const combos = [
      ...modifiers,
      ...held.flatMap((prefix) => [...KEY_NAMES, ...letters].map((key) => prefix + key)),
    ];
    const missed = combos.filter((keys) => {
      const chord = parseKeyCombo(keys);
      const isRefused =
        chord !== null && (isReservedChord(chord) || isLauncherChord(chord, platform));
      return isRefused && !isSystemKeys(keys, os);
    });
    expect(missed).toEqual([]);
  });

  it.each([
    "cmd+ctrl+q",
    "cmd+shift+q",
    "cmd+shift+3",
    "ctrl+left",
    "ctrl+right",
    "ctrl+down",
    "f3",
    "f4",
    "f11",
    "cmd+f3",
    "shift+f11",
    "ctrl+f4",
    "alt+esc",
  ])("are refused on a Mac: %s", (keys) => {
    expect(isSystemKeys(keys, "macos")).toBe(true);
  });

  it("are left to the app on Windows, where they are its own", () => {
    for (const keys of ["ctrl+left", "ctrl+right", "f3", "f11"]) {
      expect(isSystemKeys(keys, "windows"), keys).toBe(false);
    }
    for (const keys of ["cmd+q", "cmd+3", "cmd+left", "f5", "shift+f3", "shift+f4", "cmd+f11"]) {
      expect(isSystemKeys(keys, "macos"), keys).toBe(false);
    }
  });

  it("are held on Send under every name for Return, Space, Delete and Backspace", () => {
    const screen: PlannerScreen = {
      os: "macos",
      app: "Notes",
      title: "Notes",
      truncated: false,
      windows: [],
      elements: [
        {
          ref: "e1",
          role: "button",
          name: "Send",
          bounds: { x: 0, y: 0, width: 1, height: 1 },
          enabled: true,
          focused: true,
          actions: ["press"],
        },
      ],
    };
    const presses = new Set(["return", "space", "delete", "backspace"]);
    const names = [...KEY_NAMES].filter((name) => presses.has(parseKeyCombo(name)?.key ?? ""));
    expect(names.length).toBeGreaterThanOrEqual(presses.size);
    expect(names.filter((name) => !isRiskyKeys(name, screen))).toEqual([]);
  });
});
