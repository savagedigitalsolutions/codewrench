import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { reactHookHarness as hooks } from "../../test/reactHookHarness";

const state = vi.hoisted(() => ({
  settings: null as UnifiedSettings | null,
  groupingSupport: {
    targetStoresIt: true,
    mixed: false,
    olderEnvironmentLabels: [] as string[],
    hasUntouchedTarget: false,
  },
  update: vi.fn(),
  confirm: vi.fn(),
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return {
    ...actual,
    useCallback: reactHookHarness.useCallback,
    useMemo: reactHookHarness.useMemo,
  };
});

vi.mock("react/compiler-runtime", async () => {
  const { reactHookHarness } = await import("../../test/reactHookHarness");
  return { c: reactHookHarness.useMemoCache };
});

vi.mock("../../hooks/useTheme", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../hooks/useTheme")>()),
  useTheme: () => ({
    theme: "system",
    followSystem: true,
    themeHalves: null,
    setTheme: vi.fn(),
    setFollowSystem: vi.fn(),
    setThemeHalf: vi.fn(),
    clearThemeHalves: vi.fn(),
  }),
  readThemePreference: () => "system",
  readThemeHalves: () => null,
  readAppearanceModePreference: () => "system",
}));

vi.mock("./useScopedSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./useScopedSettings")>()),
  useScopedSettings: () => state.settings,
  useScopedSidebarTextSizeSupport: () => ({
    targetStoresIt: true,
    mixed: false,
    olderEnvironmentLabels: [],
  }),
  useScopedSidebarProjectGroupingModeSupport: () => state.groupingSupport,
  useUpdateScopedSettings: () => state.update,
}));

vi.mock("../../localApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../localApi")>()),
  readLocalApi: () => ({ dialogs: { confirm: state.confirm } }),
}));

import { parseRunsAtOnce, useSettingsRestore } from "./SettingsPanels";

beforeEach(() => {
  hooks.reset();
  vi.clearAllMocks();
  state.settings = { ...DEFAULT_UNIFIED_SETTINGS };
  state.groupingSupport = {
    targetStoresIt: true,
    mixed: false,
    olderEnvironmentLabels: [],
    hasUntouchedTarget: false,
  };
  state.confirm.mockResolvedValue(true);
});

describe("restoring V2 settings", () => {
  it.each([
    ["persistComposerContextStrip", "Composer context"],
    ["autoResumeLimitedThreads", "Auto-resume limited threads"],
    ["snoozeLimitedThreads", "Snooze limited threads"],
  ] as const)("restores %s when it is the only changed setting", async (key, label) => {
    state.settings = { ...DEFAULT_UNIFIED_SETTINGS, [key]: !DEFAULT_UNIFIED_SETTINGS[key] };
    hooks.beginRender();
    const restore = useSettingsRestore();

    expect(restore.changedSettingLabels).toEqual([label]);
    await restore.restoreDefaults();

    expect(state.confirm.mock.calls[0]?.[0]).toContain(label);
    expect(state.update).toHaveBeenCalledOnce();
    expect(state.update.mock.calls[0]?.[0][key]).toBe(DEFAULT_UNIFIED_SETTINGS[key]);
  });

  it("restores the limit on runs at once when it is the only changed setting", async () => {
    const changed = DEFAULT_UNIFIED_SETTINGS.maxConcurrentRuns === 4 ? 5 : 4;
    state.settings = { ...DEFAULT_UNIFIED_SETTINGS, maxConcurrentRuns: changed };
    hooks.beginRender();
    const restore = useSettingsRestore();

    expect(restore.changedSettingLabels).toEqual(["Runs at once"]);
    await restore.restoreDefaults();

    expect(state.update.mock.calls[0]?.[0].maxConcurrentRuns).toBe(
      DEFAULT_UNIFIED_SETTINGS.maxConcurrentRuns,
    );
  });

  it("restores shared project grouping when it is the only changed setting", async () => {
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      sharedSidebarProjectGroupingMode: "separate",
    };
    hooks.beginRender();
    const restore = useSettingsRestore();

    expect(restore.changedSettingLabels).toEqual(["Project Grouping"]);
    await restore.restoreDefaults();

    expect(state.update.mock.calls[0]?.[0]).toMatchObject({
      sharedSidebarProjectGroupingMode: DEFAULT_UNIFIED_SETTINGS.sidebarProjectGroupingMode,
      sidebarProjectGroupingMode: DEFAULT_UNIFIED_SETTINGS.sidebarProjectGroupingMode,
    });
  });

  it("restores local project grouping fallback when an older server in scope uses it", async () => {
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      sharedSidebarProjectGroupingMode: "repository",
      sidebarProjectGroupingMode: "separate",
    };
    state.groupingSupport = {
      targetStoresIt: true,
      mixed: false,
      olderEnvironmentLabels: ["older-server"],
      hasUntouchedTarget: false,
    };
    hooks.beginRender();
    const restore = useSettingsRestore();

    expect(restore.changedSettingLabels).toEqual(["Project Grouping"]);
    await restore.restoreDefaults();

    expect(state.update.mock.calls[0]?.[0]).toMatchObject({
      sharedSidebarProjectGroupingMode: DEFAULT_UNIFIED_SETTINGS.sidebarProjectGroupingMode,
      sidebarProjectGroupingMode: DEFAULT_UNIFIED_SETTINGS.sidebarProjectGroupingMode,
    });
  });

  it("does not reset settings after cancellation", async () => {
    state.settings = { ...DEFAULT_UNIFIED_SETTINGS, autoResumeLimitedThreads: false };
    state.confirm.mockResolvedValue(false);
    hooks.beginRender();

    await useSettingsRestore().restoreDefaults();

    expect(state.confirm).toHaveBeenCalledOnce();
    expect(state.update).not.toHaveBeenCalled();
  });
});

describe("the Runs at once field", () => {
  it("reads a whole number of at least 1 as the limit", () => {
    expect(parseRunsAtOnce("12")).toBe(12);
    expect(parseRunsAtOnce(" 1 ")).toBe(1);
  });

  it("reads an empty field as no limit", () => {
    expect(parseRunsAtOnce("")).toBeNull();
    expect(parseRunsAtOnce("   ")).toBeNull();
  });

  it("saves nothing for zero, a negative, a fraction or text", () => {
    for (const text of ["0", "-3", "2.5", "many", "1e400"])
      expect(parseRunsAtOnce(text)).toBeUndefined();
  });
});
