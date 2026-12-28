import { describe, expect, it } from "@effect/vitest";

import { installedFor } from "./installedPrograms.ts";

const screen = (os: "macos" | "windows", app: string, windows: ReadonlyArray<string> = []) => ({
  os,
  app,
  windows: windows.map((name) => ({ windowId: name, app: name, title: "" })),
});

describe("the programs a saved screen is given", () => {
  it("adds the programs the screen itself shows, once each", () => {
    const plain = installedFor(screen("macos", "Notes"));
    expect(new Set(plain).size).toBe(plain.length);
    expect(plain).toContain("Notes");
    const more = installedFor(screen("macos", "Rush Desk", ["Rush Desk", "Notes", "Tally Board"]));
    expect(more.filter((name) => !plain.includes(name)).toSorted()).toEqual([
      "Rush Desk",
      "Tally Board",
    ]);
    expect(more.length).toBe(plain.length + 2);
  });

  it("keeps the two systems apart", () => {
    expect(installedFor(screen("macos", "Notes"))).not.toContain("Notepad");
    expect(installedFor(screen("windows", "Notepad"))).not.toContain("Finder");
  });
});
