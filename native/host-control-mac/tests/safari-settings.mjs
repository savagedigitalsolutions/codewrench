// Typing an address into Safari's address field changes two of its settings for good. Every page
// opened after that, even by a new Safari, had the keyboard in the address field and not in the page,
// so the next scenarios could not start. This gives those two their old values, in the guest only.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const SAFARI = "com.apple.Safari";
const HEAD = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
`;
const CHANGED_BY_TYPING = [
  "RecentWebSearches",
  "UniversalSearchFeatureNotificationHasBeenDisplayed",
];

/** Name to value, each value as `defaults export` writes it. `run` is the one of observer.mjs. */
export async function safariSettings(run) {
  const text = await run("/usr/bin/defaults", ["export", SAFARI, "-"]);
  // One tab: a setting of its own. More: part of another one's value.
  const entries = text.matchAll(/^\t<key>(.*?)<\/key>\n([\s\S]*?)(?=^\t<key>|^<\/dict>)/gmu);
  const settings = new Map(Array.from(entries, ([, name, value]) => [name, value.trim()]));
  if (settings.size === 0) throw new Error("Safari's settings could not be read");
  return settings;
}

/**
 * Safari must not be running. Gives the names it put back, never a value, and throws when one did not
 * get its old value or another setting is gone.
 */
export async function putBackAddressField(before, run) {
  if ((await run("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"])).trim() !== "1")
    throw new Error("Safari's settings are only put back in a virtual machine");
  const typed = await safariSettings(run);
  const names = CHANGED_BY_TYPING.filter((name) => typed.get(name) !== before.get(name));
  const kept = names.filter((name) => before.has(name));
  for (const name of names)
    if (!before.has(name)) await run("/usr/bin/defaults", ["delete", SAFARI, name]);
  if (kept.length > 0) {
    const folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "safari-settings-"));
    const file = NodePath.join(folder, "old.plist");
    const lines = kept.map((name) => `\t<key>${name}</key>\n\t${before.get(name)}\n`);
    try {
      await NodeFSP.writeFile(file, `${HEAD}${lines.join("")}</dict>\n</plist>\n`);
      await run("/usr/bin/defaults", ["import", SAFARI, file]);
    } finally {
      await NodeFSP.rm(folder, { recursive: true });
    }
  }
  const now = await safariSettings(run);
  const wrong = names.filter((name) => now.get(name) !== before.get(name));
  if (wrong.length > 0) throw new Error(`Safari's settings stayed changed: ${wrong.join(", ")}`);
  const lost = [...typed.keys()].filter((name) => !now.has(name) && !names.includes(name));
  if (lost.length > 0) throw new Error(`Safari lost ${lost.length} other settings`);
  return names;
}
