import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";

export type ServerConfigPredicate = (config: ServerConfig | undefined) => boolean;

export type SharedSidebarConfigCapability = "sidebarThreadOrder" | "sidebarProjectGroupingMode";

export const hasExplicitSidebarThreadOrder: ServerConfigPredicate = (config) =>
  config !== undefined &&
  (config.settings.sidebarThreadOrder === "manual" ||
    config.settings.sidebarThreadSortRecent !== undefined);

export const hasExplicitSidebarHideAutomation: ServerConfigPredicate = (config) =>
  config?.settings.sidebarHideAutomation !== undefined;

export const hasExplicitSidebarProjectSortOrder: ServerConfigPredicate = (config) =>
  config?.settings.sharedSidebarProjectSortOrder !== undefined;

export const hasExplicitSidebarProjectGroupingMode: ServerConfigPredicate = (config) =>
  config?.settings.sharedSidebarProjectGroupingMode !== undefined;

/**
 * Picks a shared sidebar preference config strictly from currently connected servers that
 * advertise `capability`. Returns `undefined` while offline or when only older servers are
 * connected.
 */
export function pickConnectedSharedSidebarConfig(
  configs: ReadonlyMap<EnvironmentId, ServerConfig>,
  connectedIds: ReadonlyArray<EnvironmentId>,
  hasExplicit: ServerConfigPredicate,
  capability: SharedSidebarConfigCapability = "sidebarThreadOrder",
): ServerConfig | undefined {
  const capableConnectedIds = connectedIds.filter(
    (id) => configs.get(id)?.environment.capabilities[capability] === true,
  );
  if (capableConnectedIds.length === 0) {
    return undefined;
  }
  const explicitConnectedId = capableConnectedIds.find((id) => hasExplicit(configs.get(id)));
  return configs.get(explicitConnectedId ?? capableConnectedIds[0]!);
}

/**
 * The server a shared sidebar preference is read from. A connected server that explicitly stores
 * the preference wins over one still on its default, so a second untouched server never hides
 * the user's choice. Before any server is connected (cold start), cached configs stand in.
 */
export function pickSharedSidebarConfig(
  configs: ReadonlyMap<EnvironmentId, ServerConfig>,
  connectedIds: ReadonlyArray<EnvironmentId>,
  hasExplicit: ServerConfigPredicate,
  capability: SharedSidebarConfigCapability = "sidebarThreadOrder",
): ServerConfig | undefined {
  const connected = pickConnectedSharedSidebarConfig(
    configs,
    connectedIds,
    hasExplicit,
    capability,
  );
  if (connected !== undefined) {
    return connected;
  }
  if (connectedIds.length > 0) {
    return undefined;
  }
  const capableConfigs = [...configs.values()].filter(
    (entry) => entry.environment.capabilities[capability] === true,
  );
  return capableConfigs.find(hasExplicit) ?? capableConfigs[0];
}

export function pickConnectedSharedSidebarProjectGroupingConfig(
  configs: ReadonlyMap<EnvironmentId, ServerConfig>,
  connectedIds: ReadonlyArray<EnvironmentId>,
): ServerConfig | undefined {
  return pickConnectedSharedSidebarConfig(
    configs,
    connectedIds,
    hasExplicitSidebarProjectGroupingMode,
    "sidebarProjectGroupingMode",
  );
}

export function pickSharedSidebarProjectGroupingConfig(
  configs: ReadonlyMap<EnvironmentId, ServerConfig>,
  connectedIds: ReadonlyArray<EnvironmentId>,
): ServerConfig | undefined {
  return pickSharedSidebarConfig(
    configs,
    connectedIds,
    hasExplicitSidebarProjectGroupingMode,
    "sidebarProjectGroupingMode",
  );
}
