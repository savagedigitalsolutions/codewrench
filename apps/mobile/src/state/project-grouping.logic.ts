import type { ProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { SidebarProjectGroupingMode } from "@t3tools/contracts";

import type { Preferences } from "../persistence/mobile-preferences";

export const DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS: ProjectGroupingSettings = {
  sidebarProjectGroupingMode: "repository",
  sidebarProjectGroupingOverrides: {},
};

export function hasPersistedMobileProjectGroupingPreference(preferences: Preferences): boolean {
  return (
    preferences.projectGroupingMode !== undefined ||
    preferences.projectGroupingEnabled !== undefined
  );
}

export function resolveLocalMobileProjectGroupingMode(
  preferences: Preferences,
): SidebarProjectGroupingMode {
  return (
    preferences.projectGroupingMode ??
    (preferences.projectGroupingEnabled === false ? "separate" : "repository")
  );
}

export function resolveMobileProjectGroupingSettings(
  preferences: Preferences,
  sharedMode?: SidebarProjectGroupingMode | undefined,
): ProjectGroupingSettings {
  return {
    sidebarProjectGroupingMode: sharedMode ?? resolveLocalMobileProjectGroupingMode(preferences),
    sidebarProjectGroupingOverrides: {},
  };
}

/**
 * Resolves the effective shared grouping override exposed to mobile views:
 * - An optimistic or offline-queued local mode wins until a capable server confirms it.
 * - While any server is connected, only a connected capable server's explicit mode applies.
 * - While offline, hydrated local preferences own the mode (preserving offline edits as well as
 *   previously mirrored server values), falling back to a cached server config only before
 *   local preferences have stored a grouping choice.
 */
export function resolveEffectiveSharedProjectGroupingMode(input: {
  readonly pendingMode?: SidebarProjectGroupingMode | undefined;
  readonly connectedSharedMode?: SidebarProjectGroupingMode | undefined;
  readonly cachedSharedMode?: SidebarProjectGroupingMode | undefined;
  readonly hasConnectedServer: boolean;
  readonly preferences?: Preferences | undefined;
}): SidebarProjectGroupingMode | undefined {
  if (input.pendingMode !== undefined) {
    return input.pendingMode;
  }
  if (input.hasConnectedServer) {
    return input.connectedSharedMode;
  }
  if (
    input.preferences !== undefined &&
    hasPersistedMobileProjectGroupingPreference(input.preferences)
  ) {
    return undefined;
  }
  return input.cachedSharedMode;
}

export function mobileProjectGroupingSeedPatch(input: {
  readonly pendingMode?: SidebarProjectGroupingMode | undefined;
  readonly connectedSharedMode?: SidebarProjectGroupingMode | undefined;
  readonly hasConnectedCapableServer: boolean;
  readonly preferences: Preferences;
}): { readonly sharedSidebarProjectGroupingMode: SidebarProjectGroupingMode } | null {
  if (!input.hasConnectedCapableServer) return null;
  if (input.pendingMode !== undefined) return null;
  if (input.connectedSharedMode !== undefined) return null;
  const localMode = resolveLocalMobileProjectGroupingMode(input.preferences);
  if (localMode === DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS.sidebarProjectGroupingMode) {
    return null;
  }
  return { sharedSidebarProjectGroupingMode: localMode };
}

/**
 * Dual-writes the legacy boolean for one release so an OTA rollback to an
 * older mobile bundle preserves the user's grouping choice.
 */
export function mobileProjectGroupingModePatch(
  mode: SidebarProjectGroupingMode,
): Partial<Preferences> {
  return {
    projectGroupingMode: mode,
    projectGroupingEnabled: mode !== "separate",
  };
}
