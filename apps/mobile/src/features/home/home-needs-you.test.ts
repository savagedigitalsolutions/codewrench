import { describe, expect, it } from "vite-plus/test";

import { needsYouBlockRows, needsYouTargets } from "./home-needs-you";

describe("needsYouTargets", () => {
  const environments = [
    { environmentId: "a", label: "Server", connectionState: "connected" },
    { environmentId: "b", label: "Laptop", connectionState: "connected" },
    { environmentId: "c", label: "Old", connectionState: "disconnected" },
  ];

  it("reads every connected server, or only the one Home is scoped to", () => {
    expect(needsYouTargets(environments, null).map((env) => env.environmentId)).toEqual(["a", "b"]);
    expect(needsYouTargets(environments, "b").map((env) => env.environmentId)).toEqual(["b"]);
    expect(needsYouTargets(environments, "c")).toEqual([]);
  });
});

describe("needsYouBlockRows", () => {
  it("shows the first few and counts the rest", () => {
    const rows = [1, 2, 3, 4, 5].map((n) => ({ n }) as never);
    expect(needsYouBlockRows(rows, 3)).toMatchObject({ more: 2 });
    expect(needsYouBlockRows(rows, 3).shown).toHaveLength(3);
    expect(needsYouBlockRows(rows.slice(0, 2), 3)).toMatchObject({ more: 0 });
  });
});
