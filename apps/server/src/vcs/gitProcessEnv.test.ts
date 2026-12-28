import { describe, expect, it } from "@effect/vitest";

import { isGitCommand, withDisabledGitAutoMaintenanceEnv } from "./gitProcessEnv.ts";

describe("gitProcessEnv", () => {
  it("recognizes git executable names across platforms", () => {
    expect(isGitCommand("git")).toBe(true);
    expect(isGitCommand("git.exe")).toBe(true);
    expect(isGitCommand("GIT.EXE")).toBe(true);
    expect(isGitCommand("/usr/bin/git")).toBe(true);
    expect(isGitCommand("C:\\Program Files\\Git\\cmd\\git.exe")).toBe(true);
    expect(isGitCommand("gh")).toBe(false);
    expect(isGitCommand("glab")).toBe(false);
    expect(isGitCommand("node")).toBe(false);
  });

  it("disables gc.auto and maintenance.auto when no GIT_CONFIG_COUNT exists", () => {
    const env = withDisabledGitAutoMaintenanceEnv(undefined, {});
    expect(env).toEqual({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "gc.auto",
      GIT_CONFIG_VALUE_0: "0",
      GIT_CONFIG_KEY_1: "maintenance.auto",
      GIT_CONFIG_VALUE_1: "false",
    });
  });

  it("appends after existing baseEnv GIT_CONFIG_* entries without clobbering them", () => {
    const env = withDisabledGitAutoMaintenanceEnv(
      { GIT_INDEX_FILE: "/tmp/index" },
      {
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "core.autocrlf",
        GIT_CONFIG_VALUE_0: "false",
        GIT_CONFIG_KEY_1: "init.defaultBranch",
        GIT_CONFIG_VALUE_1: "main",
      },
    );
    expect(env).toEqual({
      GIT_INDEX_FILE: "/tmp/index",
      GIT_CONFIG_COUNT: "4",
      GIT_CONFIG_KEY_2: "gc.auto",
      GIT_CONFIG_VALUE_2: "0",
      GIT_CONFIG_KEY_3: "maintenance.auto",
      GIT_CONFIG_VALUE_3: "false",
    });
  });

  it("appends after overrideEnv GIT_CONFIG_* entries when caller provides them", () => {
    const env = withDisabledGitAutoMaintenanceEnv(
      {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "user.name",
        GIT_CONFIG_VALUE_0: "Test",
      },
      {
        GIT_CONFIG_COUNT: "5",
      },
    );
    expect(env).toEqual({
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "user.name",
      GIT_CONFIG_VALUE_0: "Test",
      GIT_CONFIG_KEY_1: "gc.auto",
      GIT_CONFIG_VALUE_1: "0",
      GIT_CONFIG_KEY_2: "maintenance.auto",
      GIT_CONFIG_VALUE_2: "false",
    });
  });

  it("handles malformed GIT_CONFIG_COUNT defensively", () => {
    const env = withDisabledGitAutoMaintenanceEnv(undefined, { GIT_CONFIG_COUNT: "not-a-number" });
    expect(env.GIT_CONFIG_COUNT).toBe("2");
    expect(env.GIT_CONFIG_KEY_0).toBe("gc.auto");
    expect(env.GIT_CONFIG_VALUE_0).toBe("0");
    expect(env.GIT_CONFIG_KEY_1).toBe("maintenance.auto");
    expect(env.GIT_CONFIG_VALUE_1).toBe("false");
  });
});
