/**
 * Plain-language reasons a file could not be opened or saved, naming where the file
 * really is (another computer, another folder, this host) instead of the raw operation.
 *
 * @module WorkspaceFileFailureMessage
 */
import { foreignHostForPath, pathHostLabel } from "@t3tools/shared/hostFileLocation";

import type * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import type * as WorkspacePaths from "./WorkspacePaths.ts";

const MISSING_CODES = new Set(["ENOENT", "ENOTDIR"]);
const DENIED_CODES = new Set(["EACCES", "EPERM"]);

function errorCode(cause: unknown): string | undefined {
  if (typeof cause !== "object" || cause === null || !("code" in cause)) return undefined;
  return typeof cause.code === "string" ? cause.code : undefined;
}

function isAbsoluteHostPath(filePath: string): boolean {
  return (
    filePath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(filePath) || filePath.startsWith("\\\\")
  );
}

/** Returns undefined when the generic message is as good as it gets. */
export function describeWorkspaceFileFailure(input: {
  readonly requestedPath: string;
  readonly cwd: string;
  readonly hostName: string;
  readonly hostPlatform: string;
  readonly action: "open" | "save";
  readonly error:
    | WorkspaceFileSystem.WorkspaceFileSystemError
    | WorkspacePaths.WorkspacePathOutsideRootError;
}): string | undefined {
  const { requestedPath, cwd, hostName, error } = input;
  const host = hostName.trim() || "this computer";
  const foreignHost = foreignHostForPath(requestedPath, input.hostPlatform);
  switch (error._tag) {
    case "WorkspaceHostFileForbiddenError":
      return `Only the owner of this CodeWrench can ${input.action} '${requestedPath}': it is outside this thread's folder (${cwd}).`;
    case "WorkspacePathOutsideRootError":
      return isAbsoluteHostPath(requestedPath)
        ? `Only the owner of this CodeWrench can ${input.action} '${requestedPath}': it is outside this thread's folder (${cwd}).`
        : undefined;
    case "WorkspaceFileSystemOperationError": {
      const code = errorCode(error.cause);
      if (code !== undefined && DENIED_CODES.has(code)) {
        return `${host} does not let CodeWrench ${input.action === "open" ? "read" : "write"} '${requestedPath}' (permission denied).`;
      }
      if (
        error.operation !== "realpath-target" ||
        (code !== undefined && !MISSING_CODES.has(code))
      ) {
        return undefined;
      }
      if (foreignHost !== null) {
        const where = pathHostLabel(foreignHost);
        const computer = foreignHost === "mac" ? "the Mac" : "the PC";
        return `'${requestedPath}' is on ${where}, not on ${host}. Open CodeWrench on ${computer} (or add ${computer} in Settings → Connections) to ${input.action === "open" ? "view" : "save"} it.`;
      }
      if (isAbsoluteHostPath(requestedPath)) {
        return input.action === "save"
          ? `The folder for '${requestedPath}' does not exist on ${host}.`
          : `'${requestedPath}' does not exist on ${host}.`;
      }
      if (error.foundAt !== undefined) {
        return `'${requestedPath}' is not in this thread's folder (${cwd}). It is at ${error.foundAt} on ${host}.`;
      }
      return `'${requestedPath}' is not in this thread's folder (${cwd}) on ${host}.`;
    }
    default:
      return undefined;
  }
}
