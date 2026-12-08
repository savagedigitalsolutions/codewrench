import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useMemo } from "react";

import {
  useEnvironment,
  useEnvironments,
  useRelayEnvironmentDiscovery,
} from "~/state/environments";

import { type FileHostRoute, resolveFileHostRoute } from "./fileHostRoute";

/**
 * Which environment a file the thread names is read from and saved to: the thread's own, or
 * the connected Mac or PC a `/Users/…` or `C:\…` path belongs to. See `resolveFileHostRoute`.
 */
export function useFileHostRoute(
  environmentId: EnvironmentId,
  filePath: string | null,
): FileHostRoute {
  const threadEnvironment = useEnvironment(environmentId);
  const { environments } = useEnvironments();
  const discovery = useRelayEnvironmentDiscovery();
  const threadOs = threadEnvironment?.serverConfig?.environment.platform.os ?? null;
  return useMemo(
    () =>
      resolveFileHostRoute({
        filePath,
        threadEnvironmentId: environmentId,
        threadOs,
        environments: environments.map((environment) => ({
          environmentId: environment.environmentId,
          label: environment.label,
          os: environment.serverConfig?.environment.platform.os ?? null,
          connected: environment.connection.phase === "connected",
        })),
        discovered: [...discovery.environments.values()].map((discovered) => ({
          label: discovered.environment.label,
          os: Option.getOrUndefined(discovered.status)?.descriptor?.platform.os ?? null,
          online: discovered.availability === "online",
        })),
      }),
    [discovery.environments, environmentId, environments, filePath, threadOs],
  );
}
