// @effect-diagnostics nodeBuiltinImport:off - reads the file that the pretend `defaults` is given.
// The desktop test undoes what typing an address leaves in Safari's settings, and nothing else.
// A pretend `defaults`; that Safari then behaves is measured in the macOS guest.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

type Run = (file: string, args: readonly string[]) => Promise<string>;
type Settings = ReadonlyMap<string, string>;
const {
  putBackAddressField,
  safariSettings,
}: {
  putBackAddressField(before: Settings, run: Run): Promise<readonly string[]>;
  safariSettings(run: Run): Promise<Settings>;
} = await import(
  NodePath.join(import.meta.dirname, "../native/host-control-mac/tests/safari-settings.mjs")
);

const SEARCHES = "RecentWebSearches";
const NOTICE = "UniversalSearchFeatureNotificationHasBeenDisplayed";
const NESTED = `<dict>\n\t\t<key>${NOTICE}</key>\n\t\t<true/>\n\t</dict>`;
const LIST = "<array>\n\t\t<string>old &lt;one&gt;</string>\n\t</array>";

/** A Safari with these settings in a virtual machine; `calls` are the changes asked of it. */
function safari(
  settings: Record<string, string>,
  { virtual = "1", deaf = false, drops = "" } = {},
) {
  const stored = new Map(Object.entries(settings));
  const calls: string[] = [];
  const run: Run = async (file, [verb, , name]) => {
    if (file === "/usr/sbin/sysctl") return `${virtual}\n`;
    if (verb === "export") {
      const lines = [...stored].map(([key, value]) => `\t<key>${key}</key>\n\t${value}\n`);
      return `<plist version="1.0">\n<dict>\n${lines.join("")}</dict>\n</plist>\n`;
    }
    const text = verb === "import" ? NodeFS.readFileSync(name!, "utf8") : "";
    calls.push(verb!);
    if (deaf) return "";
    if (verb === "delete") stored.delete(name!);
    if (verb === "import")
      for (const [key, value] of await safariSettings(async () => text)) stored.set(key, value);
    stored.delete(drops);
    return "";
  };
  return { stored, calls, run };
}

describe("what typing an address leaves in Safari", () => {
  it("is taken out again when it was not there before", async () => {
    const guest = safari({ HomePage: "<string>a</string>", Other: NESTED });
    const before = await safariSettings(guest.run);
    guest.stored.set(SEARCHES, LIST).set(NOTICE, "<true/>");
    expect(await putBackAddressField(before, guest.run)).toEqual([SEARCHES, NOTICE]);
    expect(new Map(guest.stored)).toEqual(before);
    expect(guest.calls).toEqual(["delete", "delete"]);
  });

  it("gets its old value back when it had one", async () => {
    const guest = safari({ [SEARCHES]: LIST, [NOTICE]: "<false/>", Other: NESTED });
    const before = await safariSettings(guest.run);
    guest.stored.set(SEARCHES, "<array/>").set(NOTICE, "<true/>");
    expect(await putBackAddressField(before, guest.run)).toEqual([SEARCHES, NOTICE]);
    expect(new Map(guest.stored)).toEqual(before);
    expect(guest.calls).toEqual(["import"]);
  });

  it("is all that is touched", async () => {
    const guest = safari({ HomePage: "<string>a</string>" });
    const before = await safariSettings(guest.run);
    guest.stored.set("HomePage", "<string>b</string>").set("New", "<true/>");
    expect(await putBackAddressField(before, guest.run)).toEqual([]);
    expect(guest.calls).toEqual([]);
    expect(guest.stored.get("HomePage")).toBe("<string>b</string>");
  });

  it("is never touched on a real Mac", async () => {
    const guest = safari({ HomePage: "<true/>", [NOTICE]: "<true/>" }, { virtual: "0" });
    const put = putBackAddressField(new Map([["HomePage", "<true/>"]]), guest.run);
    await expect(put).rejects.toThrow("only put back in a virtual machine");
    expect(guest.calls).toEqual([]);
  });

  it("fails the test when it stays, when another setting goes, and when nothing can be read", async () => {
    const before = new Map([["HomePage", "<true/>"]]);
    const settings = { HomePage: "<true/>", Other: "<true/>", [NOTICE]: "<true/>" };
    await expect(putBackAddressField(before, safari(settings, { deaf: true }).run)).rejects.toThrow(
      `stayed changed: ${NOTICE}`,
    );
    await expect(
      putBackAddressField(before, safari(settings, { drops: "Other" }).run),
    ).rejects.toThrow("lost 1 other settings");
    await expect(safariSettings(safari({}).run)).rejects.toThrow("could not be read");
  });
});
