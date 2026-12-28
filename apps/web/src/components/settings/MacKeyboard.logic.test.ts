import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { macKeycaps } from "./MacKeyboard.logic";

const chord = DEFAULT_CLIENT_SETTINGS.voiceKeyShortcut;

it("never lights a saved chord for a disabled or single voice key", () => {
  expect(macKeycaps("off", chord)).toEqual([]);
  for (const key of ["fn", "rightOption", "rightCommand"] as const) {
    expect(macKeycaps(key, chord)).toEqual([key]);
  }
});

it("maps a Mac shortcut to physical keys, including space and the Mac mod key", () => {
  expect(
    macKeycaps("shortcut", { ...chord, ctrlKey: true, altKey: true, shiftKey: false, key: " " }),
  ).toEqual(["control", "option", "space"]);
  expect(
    macKeycaps("shortcut", {
      ...chord,
      ctrlKey: false,
      shiftKey: true,
      modKey: true,
      key: "ArrowUp",
    }),
  ).toEqual(["shift", "command", "arrowup"]);
  expect(
    macKeycaps("shortcut", {
      ...chord,
      metaKey: true,
      modKey: true,
      ctrlKey: false,
      shiftKey: false,
      key: "k",
    }),
  ).toEqual(["command", "K"]);
});
