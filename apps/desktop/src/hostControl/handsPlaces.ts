// @effect-diagnostics nodeBuiltinImport:off -- Asks the system's own tools about a path, with no shell in between.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { type FileScope, isFolderLitter } from "./handsPolicy.ts";

/**
 * What the text of a path cannot show: that it is on a network drive, that Windows hides it, or
 * that a Mac shows a folder as one document. `into` is a folder something is moved to.
 */
export type PlaceUse = "move" | "trash" | "into" | "open";
/** Why the place is left alone, or null. Give it the real path, with links followed. */
export type PlaceCheck = (path: string, use: PlaceUse) => Promise<string | null>;

type Run = (
  file: string,
  args: ReadonlyArray<string>,
  env?: Readonly<Record<string, string>>,
) => Promise<string>;

const RUN_TIMEOUT_MS = 15_000;
const run: Run = (file, args, env) =>
  new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      file,
      [...args],
      {
        timeout: RUN_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        ...(env ? { env: { ...process.env, ...env } } : {}),
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

const NETWORK = "That is on a network drive. Only files on this computer are used.";
const HIDDEN = "That file or a folder it is in is hidden.";
const HIDDEN_INSIDE = "That folder has hidden files in it.";
const PACKAGE = "That is inside something the Mac shows as one document.";
const UNKNOWN = "That place could not be checked, so it was left alone.";

/** The disk a Mac path is on, from `mount`: "… on /Volumes/Work (smbfs, nodev, …)". */
function isOnMacNetwork(mounts: string, path: string): boolean {
  let best = "";
  let local = true;
  for (const line of mounts.split("\n")) {
    const found = /^.*? on (\/.*) \(([^()]*)\)$/u.exec(line);
    if (!found) continue;
    const [, at, options] = found;
    const inside = at === "/" || path === at || path.startsWith(`${at}/`);
    if (!inside || at!.length < best.length) continue;
    best = at!;
    local = options!.split(", ").includes("local");
  }
  return best === "" || !local;
}

// The path travels in the environment, so no quoting can turn it into a command.
const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$path = $env:CODEWRENCH_PLACE
$root = [IO.Path]::GetPathRoot($path)
$hidden = $false
$at = $path
while ($at -and $at.TrimEnd('\\') -ne $root.TrimEnd('\\')) {
  if ([IO.File]::GetAttributes($at) -band [IO.FileAttributes]::Hidden) { $hidden = $true }
  $at = [IO.Path]::GetDirectoryName($at)
}
$inside = @()
if ($env:CODEWRENCH_PLACE_INSIDE -eq '1' -and [IO.Directory]::Exists($path)) {
  $inside = @(Get-ChildItem -LiteralPath $path -Recurse -Force -Attributes Hidden | ForEach-Object { $_.Name })
}
@{ network = ([IO.DriveInfo]::new($root).DriveType -ne 'Fixed' -and [IO.DriveInfo]::new($root).DriveType -ne 'Removable'); hidden = $hidden; inside = $inside } | ConvertTo-Json -Compress
`;

export function createPlaceCheck(options: {
  readonly scope: () => FileScope;
  /** Replaces the system's tools in tests. */
  readonly run?: Run;
}): PlaceCheck {
  const ask = options.run ?? run;

  const onWindows = async (path: string, use: PlaceUse) => {
    const answer: unknown = JSON.parse(
      await ask("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT], {
        CODEWRENCH_PLACE: path,
        CODEWRENCH_PLACE_INSIDE: use === "move" || use === "trash" ? "1" : "0",
      }),
    );
    if (typeof answer !== "object" || answer === null) return UNKNOWN;
    const { network, hidden, inside } = answer as Record<string, unknown>;
    if (network !== false) return NETWORK;
    if (hidden !== false) return HIDDEN;
    return Array.isArray(inside) &&
      inside.every((name) => typeof name === "string" && isFolderLitter(name))
      ? null
      : HIDDEN_INSIDE;
  };

  const onMac = async (path: string, use: PlaceUse) => {
    if (isOnMacNetwork(await ask("/sbin/mount", []), path)) return NETWORK;
    const { roots } = options.scope();
    const folders: string[] = [];
    const isFolder = (await NodeFSP.stat(path).catch(() => null))?.isDirectory() === true;
    let at = isFolder && (use === "into" || use === "open") ? path : NodePath.posix.dirname(path);
    while (at !== "/" && !roots.some((root) => root === at || root.startsWith(`${at}/`))) {
      folders.push(at);
      at = NodePath.posix.dirname(at);
    }
    // One line of flags for each place, "-" where it has none.
    const places = [path, ...folders];
    const flags = (await ask("/usr/bin/stat", ["-f", "%Sf", ...places])).trim().split("\n");
    if (flags.length !== places.length) return UNKNOWN;
    if (flags.some((flag) => flag.split(",").includes("hidden"))) return HIDDEN;
    if (folders.length === 0) return null;
    const kinds = await ask("/usr/bin/mdls", [
      "-raw",
      "-name",
      "kMDItemContentTypeTree",
      ...folders,
    ]);
    if (kinds.includes('"com.apple.package"')) return PACKAGE;
    // One answer for each folder, or "(null)" for one Spotlight has not looked at.
    const answers = kinds.split("\0").filter((answer) => answer.trim() !== "");
    return answers.length === folders.length && answers.every((answer) => answer.includes('"'))
      ? null
      : UNKNOWN;
  };

  return async (path, use) => {
    try {
      return await (options.scope().platform === "win32" ? onWindows : onMac)(path, use);
    } catch {
      return UNKNOWN;
    }
  };
}
