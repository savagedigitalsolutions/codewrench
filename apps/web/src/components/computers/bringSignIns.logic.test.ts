import { ComputerImportSignInsInput } from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  filterSignInSites,
  signInImportPayload,
  signInProfileChoices,
  signInReadFailure,
} from "./bringSignIns.logic";

const encodeWire = Schema.encodeSync(Schema.toCodecJson(ComputerImportSignInsInput));

describe("signInProfileChoices", () => {
  it("puts Chrome first, lists its profiles, and leaves out browsers that cannot help", () => {
    const choices = signInProfileChoices([
      { id: "firefox", name: "Firefox", profiles: [{ directory: "a.default", name: "default" }] },
      { id: "edge", name: "Microsoft Edge", profiles: [], unavailable: "notInstalled" },
      { id: "safari", name: "Safari", profiles: [], unavailable: "needsFullDiskAccess" },
      {
        id: "chrome",
        name: "Chrome",
        profiles: [
          { directory: "Default", name: "Owner", cookieCount: 900 },
          { directory: "Profile 1", name: "Work" },
        ],
      },
    ]);
    expect(choices.map((choice) => [choice.label, choice.blocked === null])).toEqual([
      ["Chrome: Owner", true],
      ["Chrome: Work", true],
      ["Firefox", true],
      ["Safari", false],
    ]);
  });
});

describe("signInReadFailure", () => {
  it("turns the desktop app's reason token into words", () => {
    expect(
      signInReadFailure(new Error("Importing cookies from chrome failed: browserRunning.")),
    ).toBe("Quit the browser first so its cookie database can be read.");
    expect(signInReadFailure("boom")).toBe("The browser's cookie database could not be read.");
  });
});

describe("signInImportPayload", () => {
  it("wraps every value before it goes anywhere, and encodes to the plain wire string", () => {
    const payload = signInImportPayload({
      sites: ["fathom.ai"],
      includeGoogleAccount: false,
      cookies: [
        {
          url: "https://fathom.ai/",
          name: "session",
          value: "v-needle",
          domain: ".fathom.ai",
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "lax",
        },
      ],
    });
    expect(Redacted.isRedacted(payload.cookies[0]?.value)).toBe(true);
    expect(String(payload.cookies[0]?.value)).not.toContain("v-needle");
    const wire = encodeWire(payload) as {
      readonly cookies: ReadonlyArray<{ readonly value: unknown }>;
    };
    expect(wire.cookies[0]?.value).toBe("v-needle");
  });
});

describe("filterSignInSites", () => {
  it("searches by site name", () => {
    const sites = [
      { site: "fathom.ai", cookieCount: 3 },
      { site: "github.com", cookieCount: 9 },
    ];
    expect(filterSignInSites(sites, " FATH")).toEqual([{ site: "fathom.ai", cookieCount: 3 }]);
    expect(filterSignInSites(sites, "")).toEqual(sites);
  });
});
