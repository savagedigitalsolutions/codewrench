import { isWindowsAbsolutePath } from "./path.ts";

/** The kind of computer an absolute path belongs to, when the path alone tells. */
export type PathHostKind = "mac" | "windows";

/**
 * Names the computer a path must live on when its shape gives it away: `/Users/…` and
 * `/Volumes/…` are a Mac's, `C:\…` is a Windows PC's. Returns null when that computer
 * could be the host itself, so a missing file there is just missing.
 */
export function foreignHostForPath(filePath: string, hostPlatform: string): PathHostKind | null {
  if (hostPlatform !== "darwin" && /^\/(Users|Volumes)\//.test(filePath)) return "mac";
  if (hostPlatform !== "win32" && isWindowsAbsolutePath(filePath) && !filePath.startsWith("\\\\")) {
    return "windows";
  }
  return null;
}

/** Plain words for the computer a foreign path is on. */
export function pathHostLabel(kind: PathHostKind): string {
  return kind === "mac" ? "your Mac" : "your Windows PC";
}
