import type { HostComputerOs } from "@t3tools/contracts";

import type { FileScope } from "./handsPolicy.ts";

const FOLDERS = ["desktop", "documents", "downloads", "pictures", "music", "videos"] as const;

/** The owner's own folders, where an agent may move, open and trash files. */
export function ownerFolders(
  os: HostComputerOs,
  getPath: (name: (typeof FOLDERS)[number] | "home") => string,
): FileScope {
  const roots: string[] = [];
  for (const name of FOLDERS) {
    try {
      roots.push(getPath(name));
    } catch {
      // A folder this computer does not have is not offered.
    }
  }
  if (os === "mac") {
    roots.push(`${getPath("home")}/Library/Mobile Documents/com~apple~CloudDocs`);
  }
  return { platform: os === "mac" ? "darwin" : "win32", roots };
}

/** The web addresses of the saved CodeWrench servers. Reads addresses only, never credentials. */
export function savedOrigins(catalog: string): ReadonlyArray<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(catalog);
  } catch {
    return [];
  }
  const profiles =
    typeof parsed === "object" && parsed !== null && "profiles" in parsed ? parsed.profiles : [];
  if (!Array.isArray(profiles)) return [];
  return profiles.flatMap((profile: unknown) => {
    if (typeof profile !== "object" || profile === null || !("httpBaseUrl" in profile)) return [];
    const url = typeof profile.httpBaseUrl === "string" ? URL.parse(profile.httpBaseUrl) : null;
    return url === null || !/^https?:$/u.test(url.protocol) ? [] : [url.origin];
  });
}
