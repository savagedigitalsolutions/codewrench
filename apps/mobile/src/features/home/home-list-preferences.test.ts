import { describe, expect, it } from "vite-plus/test";

import {
  defaultHomeProjectSortOrder,
  resolveHomeHideAutomation,
  resolveHomeProjectSortOrder,
} from "./home-list-preferences";

describe("resolveHomeHideAutomation", () => {
  it("prefers the synced server value when present", () => {
    expect(resolveHomeHideAutomation(false, true)).toBe(false);
    expect(resolveHomeHideAutomation(true, false)).toBe(true);
    expect(resolveHomeHideAutomation(false, undefined)).toBe(false);
  });

  it("falls back to the device preference and defaults to true when unset", () => {
    expect(resolveHomeHideAutomation(undefined, false)).toBe(false);
    expect(resolveHomeHideAutomation(undefined, true)).toBe(true);
    expect(resolveHomeHideAutomation(undefined, undefined)).toBe(true);
  });
});

describe("resolveHomeProjectSortOrder", () => {
  it("prefers a compatible synced server value", () => {
    expect(resolveHomeProjectSortOrder("created_at", "updated_at")).toBe("created_at");
    expect(resolveHomeProjectSortOrder("updated_at", "created_at")).toBe("updated_at");
  });

  it("falls back to the local choice or default when server value is absent or manual", () => {
    expect(resolveHomeProjectSortOrder(undefined, "created_at")).toBe("created_at");
    expect(resolveHomeProjectSortOrder("manual", "created_at")).toBe("created_at");
    expect(resolveHomeProjectSortOrder("manual", undefined)).toBe(defaultHomeProjectSortOrder());
    expect(resolveHomeProjectSortOrder(undefined, undefined)).toBe(defaultHomeProjectSortOrder());
  });
});
