import type { EnvironmentId, ExecutionEnvironmentPlatformOs } from "@t3tools/contracts";
import { foreignHostForPath, pathHostLabel } from "@t3tools/shared/hostFileLocation";

/** An environment this client has saved, as far as file routing needs it. */
export interface RouteCandidateEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly os: ExecutionEnvironmentPlatformOs | null;
  readonly connected: boolean;
}

/** An environment CodeWrench Connect found that this client has not added. */
export interface DiscoveredRouteEnvironment {
  readonly label: string;
  readonly os: ExecutionEnvironmentPlatformOs | null;
  readonly online: boolean;
}

export type FileHostRoute =
  /** The file is read from the thread's own environment. */
  | { readonly _tag: "Thread" }
  /** The file lives on another computer this client is connected to; read and save it there. */
  | {
      readonly _tag: "Routed";
      readonly environmentId: EnvironmentId;
      readonly label: string;
      /** A folder on that computer for the request; never the file's own folder. */
      readonly cwd: string;
    }
  /** The file lives on another computer this client cannot reach right now. */
  | { readonly _tag: "Unreachable"; readonly message: string };

const NODE_PLATFORM_BY_OS: Record<ExecutionEnvironmentPlatformOs, string> = {
  darwin: "darwin",
  linux: "linux",
  windows: "win32",
  unknown: "unknown",
};

/**
 * Where a file the thread names should be read from. A `/Users/…` path in a thread on a Linux
 * server is on the person's Mac: when this client is connected to a Mac environment the file is
 * read and saved there (that environment's server checks the session is the owner's), otherwise
 * the surface says where the file is and how to reach it. Anything else stays on the thread's
 * environment.
 */
export function resolveFileHostRoute(input: {
  readonly filePath: string | null;
  readonly threadEnvironmentId: EnvironmentId;
  readonly threadOs: ExecutionEnvironmentPlatformOs | null;
  readonly environments: readonly RouteCandidateEnvironment[];
  readonly discovered: readonly DiscoveredRouteEnvironment[];
}): FileHostRoute {
  if (input.filePath === null || input.threadOs === null) return { _tag: "Thread" };
  const foreign = foreignHostForPath(input.filePath, NODE_PLATFORM_BY_OS[input.threadOs]);
  if (foreign === null) return { _tag: "Thread" };
  const wantedOs: ExecutionEnvironmentPlatformOs = foreign === "mac" ? "darwin" : "windows";
  const saved = input.environments.filter(
    (environment) =>
      environment.environmentId !== input.threadEnvironmentId && environment.os === wantedOs,
  );
  const connected = saved.find((environment) => environment.connected);
  if (connected) {
    return {
      _tag: "Routed",
      environmentId: connected.environmentId,
      label: connected.label,
      cwd: foreign === "mac" ? "/" : (/^[A-Za-z]:\\/.exec(input.filePath)?.[0] ?? "C:\\"),
    };
  }
  const where = pathHostLabel(foreign);
  const computer = foreign === "mac" ? "the Mac" : "the PC";
  const offline = saved[0];
  if (offline) {
    return {
      _tag: "Unreachable",
      message: `This file is on ${where} (${offline.label}), which is not connected right now. Open CodeWrench on ${computer} to view it.`,
    };
  }
  const notAdded = input.discovered.find((environment) => environment.os === wantedOs);
  return {
    _tag: "Unreachable",
    message: notAdded
      ? `This file is on ${where}. Open CodeWrench on ${computer} (or add ${notAdded.label} in Settings → Connections) to view it.`
      : `This file is on ${where}. Open CodeWrench on ${computer} (or add ${computer} in Settings → Connections) to view it.`,
  };
}
