import { EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS,
  mobileProjectGroupingModePatch,
  mobileProjectGroupingSeedPatch,
  resolveEffectiveSharedProjectGroupingMode,
  resolveMobileProjectGroupingSettings,
} from "./project-grouping.logic";
import {
  pickConnectedSharedSidebarProjectGroupingConfig,
  pickSharedSidebarConfig,
  pickSharedSidebarProjectGroupingConfig,
  hasExplicitSidebarHideAutomation,
} from "./shared-sidebar-config";

describe("mobile project grouping preferences", () => {
  it("defaults to repository grouping when no preference has been saved", () => {
    expect(resolveMobileProjectGroupingSettings({})).toEqual(
      DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS,
    );
  });

  it("maps the legacy disabled boolean to separate", () => {
    expect(resolveMobileProjectGroupingSettings({ projectGroupingEnabled: false })).toEqual({
      sidebarProjectGroupingMode: "separate",
      sidebarProjectGroupingOverrides: {},
    });
    expect(resolveMobileProjectGroupingSettings({ projectGroupingEnabled: true })).toEqual({
      sidebarProjectGroupingMode: "repository",
      sidebarProjectGroupingOverrides: {},
    });
  });

  it("prefers projectGroupingMode over the legacy boolean", () => {
    expect(
      resolveMobileProjectGroupingSettings({
        projectGroupingMode: "repository_path",
        projectGroupingEnabled: false,
      }),
    ).toEqual({
      sidebarProjectGroupingMode: "repository_path",
      sidebarProjectGroupingOverrides: {},
    });
  });

  it("prefers the shared server grouping mode when one is stored", () => {
    expect(
      resolveMobileProjectGroupingSettings({ projectGroupingMode: "separate" }, "repository_path"),
    ).toEqual({
      sidebarProjectGroupingMode: "repository_path",
      sidebarProjectGroupingOverrides: {},
    });
    expect(
      resolveMobileProjectGroupingSettings({ projectGroupingMode: "separate" }, undefined),
    ).toEqual({
      sidebarProjectGroupingMode: "separate",
      sidebarProjectGroupingOverrides: {},
    });
  });

  it("dual-writes the legacy boolean alongside the mode", () => {
    expect(mobileProjectGroupingModePatch("repository")).toEqual({
      projectGroupingMode: "repository",
      projectGroupingEnabled: true,
    });
    expect(mobileProjectGroupingModePatch("repository_path")).toEqual({
      projectGroupingMode: "repository_path",
      projectGroupingEnabled: true,
    });
    expect(mobileProjectGroupingModePatch("separate")).toEqual({
      projectGroupingMode: "separate",
      projectGroupingEnabled: false,
    });
  });
});

describe("resolveEffectiveSharedProjectGroupingMode", () => {
  it("prefers an optimistic or offline-queued pending mode over a stale server value", () => {
    expect(
      resolveEffectiveSharedProjectGroupingMode({
        pendingMode: "separate",
        connectedSharedMode: "repository",
        cachedSharedMode: "repository",
        hasConnectedServer: true,
        preferences: { projectGroupingMode: "separate" },
      }),
    ).toBe("separate");
  });

  it("uses the connected server mode while online and ignores disconnected cached configs when only older servers are connected", () => {
    expect(
      resolveEffectiveSharedProjectGroupingMode({
        connectedSharedMode: "repository_path",
        cachedSharedMode: "separate",
        hasConnectedServer: true,
        preferences: { projectGroupingMode: "separate" },
      }),
    ).toBe("repository_path");

    expect(
      resolveEffectiveSharedProjectGroupingMode({
        connectedSharedMode: undefined,
        cachedSharedMode: "separate",
        hasConnectedServer: true,
        preferences: { projectGroupingMode: "repository" },
      }),
    ).toBeUndefined();
  });

  it("preserves offline preference edits over cached server configs while still using cached configs on cold start before preferences exist", () => {
    expect(
      resolveEffectiveSharedProjectGroupingMode({
        connectedSharedMode: undefined,
        cachedSharedMode: "repository",
        hasConnectedServer: false,
        preferences: { projectGroupingMode: "separate", projectGroupingEnabled: false },
      }),
    ).toBeUndefined();

    expect(
      resolveEffectiveSharedProjectGroupingMode({
        connectedSharedMode: undefined,
        cachedSharedMode: "separate",
        hasConnectedServer: false,
        preferences: undefined,
      }),
    ).toBe("separate");

    expect(
      resolveEffectiveSharedProjectGroupingMode({
        connectedSharedMode: undefined,
        cachedSharedMode: "separate",
        hasConnectedServer: false,
        preferences: {},
      }),
    ).toBe("separate");
  });
});

describe("mobileProjectGroupingSeedPatch", () => {
  it("seeds a non-default local preference onto an untouched connected capable server", () => {
    expect(
      mobileProjectGroupingSeedPatch({
        hasConnectedCapableServer: true,
        connectedSharedMode: undefined,
        preferences: { projectGroupingMode: "separate" },
      }),
    ).toEqual({ sharedSidebarProjectGroupingMode: "separate" });

    expect(
      mobileProjectGroupingSeedPatch({
        hasConnectedCapableServer: true,
        connectedSharedMode: undefined,
        preferences: { projectGroupingEnabled: false },
      }),
    ).toEqual({ sharedSidebarProjectGroupingMode: "separate" });
  });

  it("does not seed the default mode, overwrite an explicit server value, or seed while offline or pending", () => {
    expect(
      mobileProjectGroupingSeedPatch({
        hasConnectedCapableServer: true,
        connectedSharedMode: undefined,
        preferences: { projectGroupingMode: "repository" },
      }),
    ).toBeNull();

    expect(
      mobileProjectGroupingSeedPatch({
        hasConnectedCapableServer: true,
        connectedSharedMode: "repository",
        preferences: { projectGroupingMode: "separate" },
      }),
    ).toBeNull();

    expect(
      mobileProjectGroupingSeedPatch({
        hasConnectedCapableServer: false,
        connectedSharedMode: undefined,
        preferences: { projectGroupingMode: "separate" },
      }),
    ).toBeNull();

    expect(
      mobileProjectGroupingSeedPatch({
        hasConnectedCapableServer: true,
        pendingMode: "repository_path",
        connectedSharedMode: undefined,
        preferences: { projectGroupingMode: "separate" },
      }),
    ).toBeNull();
  });
});

describe("pickSharedSidebarProjectGroupingConfig with mixed connected and cached servers", () => {
  const olderConnectedId = EnvironmentId.make("env-older-connected");
  const capableCachedId = EnvironmentId.make("env-capable-cached");

  const olderConnected = {
    settings: { sidebarHideAutomation: true },
    environment: { capabilities: {} },
  } as unknown as ServerConfig;
  const capableCached = {
    settings: {
      sidebarHideAutomation: false,
      sharedSidebarProjectGroupingMode: "separate",
    },
    environment: {
      capabilities: { sidebarThreadOrder: true, sidebarProjectGroupingMode: true },
    },
  } as unknown as ServerConfig;

  const configs = new Map<EnvironmentId, ServerConfig>([
    [olderConnectedId, olderConnected],
    [capableCachedId, capableCached],
  ]);

  it("does not leak a disconnected server's cached config when only an older server is connected", () => {
    expect(
      pickConnectedSharedSidebarProjectGroupingConfig(configs, [olderConnectedId]),
    ).toBeUndefined();
    expect(pickSharedSidebarProjectGroupingConfig(configs, [olderConnectedId])).toBeUndefined();
    expect(
      pickSharedSidebarConfig(configs, [olderConnectedId], hasExplicitSidebarHideAutomation),
    ).toBeUndefined();
  });

  it("still uses the cached capable config on cold start when no server is connected yet", () => {
    expect(pickConnectedSharedSidebarProjectGroupingConfig(configs, [])).toBeUndefined();
    expect(pickSharedSidebarProjectGroupingConfig(configs, [])).toBe(capableCached);
  });
});
